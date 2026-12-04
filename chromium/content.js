/**
 * Google Translate Capsule - Content Script (Chromium MV3)
 * High-speed in-place DOM TreeWalker translator with streaming parallel batching and CSP immunity
 */

(function () {
  if (window.__GT_CAPSULE_CONTENT_INITIALIZED__) {
    return;
  }
  window.__GT_CAPSULE_CONTENT_INITIALIZED__ = true;

  const originalTextsMap = new WeakMap();
  const originalSplitNodesMap = new WeakMap();
  const collapsedSplitElements = new Set();
  let originalDocTitle = document.title;
  let lastTranslatedTitle = '';
  const originalDocDir = document.documentElement.getAttribute('dir') || '';
  const originalDocLang = document.documentElement.getAttribute('lang') || '';

  let isCurrentlyTranslated = false;
  let currentSl = 'auto';
  let currentTl = 'en';
  let mutationObserver = null;
  let mutationDebounceTimer = null;
  let isTranslatingNow = false;

  const RTL_LANGS = new Set(['ar', 'fa', 'ur', 'ckb', 'ps', 'sd', 'ug', 'yi', 'bm-Nkoo']);
  const IGNORE_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'SVG', 'MATH', 'CANVAS'
  ]);
  const IGNORE_SELECTOR = 'SCRIPT,STYLE,NOSCRIPT,TEXTAREA,INPUT,CODE,PRE,KBD,SAMP,VAR,SVG,MATH,CANVAS,[translate="no"],.notranslate';

  function isIgnoredElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (IGNORE_TAGS.has((el.tagName || '').toUpperCase())) return true;
    if (el.getAttribute && el.getAttribute('translate') === 'no') return true;
    if (el.classList && el.classList.contains('notranslate')) return true;
    return typeof el.closest === 'function' && !!el.closest(IGNORE_SELECTOR);
  }

  function disconnectMutationObserver() {
    clearTimeout(mutationDebounceTimer);
    mutationDebounceTimer = null;
    if (mutationObserver) {
      mutationObserver.disconnect();
    }
  }

  const ARABIC_FONT_STYLE_ID = 'gt-capsule-arabic-font';

  function applyArabicFont(enable) {
    const existing = document.getElementById(ARABIC_FONT_STYLE_ID);
    if (!enable) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;

    const fontUrl = chrome.runtime.getURL('fonts/NotoSansArabic.woff2');
    const style = document.createElement('style');
    style.id = ARABIC_FONT_STYLE_ID;
    style.textContent = `
      @font-face {
        font-family: "GT Noto Sans Arabic";
        src: url("${fontUrl}") format("woff2");
        font-weight: 100 900;
        font-display: swap;
      }
      html[lang="ar"] body,
      html[lang="ar"] body *:not(code):not(pre):not(kbd):not(samp):not(var):not(svg):not(svg *):not(i):not(mat-icon):not([class*="icon"]):not([class*="Icon"]):not([class*="fa-"]):not([class*="material-icons"]):not([class*="material-symbols"]):not([class*="glyph"]) {
        font-family: "GT Noto Sans Arabic", "Noto Sans Arabic", sans-serif !important;
        letter-spacing: 0 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // Load saved settings & auto-translate (with 1 retry for MV3 service worker wakeup)
  function initAutoTranslate(attempt = 0) {
    try {
      chrome.runtime.sendMessage({ action: 'GET_SETTINGS' }, (response) => {
        if (chrome.runtime.lastError) {
          if (attempt < 1) {
            setTimeout(() => initAutoTranslate(attempt + 1), 250);
          }
          return;
        }
        if (response?.success && response.settings) {
          const settings = response.settings;
          currentSl = settings.sl || 'auto';
          currentTl = settings.tl || 'en';

          const host = window.location.hostname;
          const siteConfig = settings.siteLanguages && settings.siteLanguages[host];
          if (siteConfig && siteConfig.tl) {
            currentSl = siteConfig.sl || 'auto';
            currentTl = siteConfig.tl;
            startPageTranslation(currentSl, currentTl);
          } else if (Array.isArray(settings.autoTranslateSites) && settings.autoTranslateSites.includes(host)) {
            startPageTranslation(currentSl, currentTl);
          }
        }
      });
    } catch (e) {}
  }
  initAutoTranslate();

  const DISALLOWED_INSIDE_SPLIT = 'h1,h2,h3,h4,h5,h6,p,div,section,article,header,footer,nav,aside,main,ul,ol,li,table,form,button,a,img,video,audio,iframe,canvas,svg';

  function isSplitTextContainer(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (isIgnoredElement(el) || collapsedSplitElements.has(el)) return false;
    if (el.children.length < 4) return false;
    if (el.querySelector(DISALLOWED_INSIDE_SPLIT)) return false;

    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    let totalTextNodes = 0;
    let tinyTextNodes = 0;
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent.trim();
      if (t.length > 0) {
        totalTextNodes++;
        if (t.length <= 2) {
          tinyTextNodes++;
        }
      }
    }

    if (tinyTextNodes < 4 || totalTextNodes === 0 || tinyTextNodes / totalTextNodes < 0.6) {
      return false;
    }

    const joined = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return joined.length >= 5 && !/^[\d\s.,\/#!$%\^&\*;:{}=\-_`~()@+?><\[\]\\|'"’‘“”«»]+$/.test(joined);
  }

  function collapseSplitTextContainers(root = document.body) {
    if (!root) return;
    const candidates = [];
    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT,
      {
        acceptNode: (el) => {
          if (isIgnoredElement(el)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );

    let el;
    while ((el = walker.nextNode())) {
      if (isSplitTextContainer(el)) {
        candidates.push(el);
      }
    }

    // Only collapse outermost split containers (skip if an ancestor is also in candidates)
    const candidateSet = new Set(candidates);
    for (const container of candidates) {
      let hasAncestorCandidate = false;
      let p = container.parentElement;
      while (p) {
        if (candidateSet.has(p)) {
          hasAncestorCandidate = true;
          break;
        }
        p = p.parentElement;
      }
      if (hasAncestorCandidate) continue;

      const rawText = (container.textContent || '').replace(/\s+/g, ' ').trim();
      const ariaLabel = (container.getAttribute('aria-label') || '').trim();
      const fullText = ariaLabel && ariaLabel.length >= rawText.length * 0.7 ? ariaLabel : rawText;

      originalSplitNodesMap.set(container, Array.from(container.childNodes));
      collapsedSplitElements.add(container);

      const textNode = document.createTextNode(fullText);
      originalTextsMap.set(textNode, fullText);
      textNode.__gt_orig_text__ = fullText;
      container.replaceChildren(textNode);
    }
  }

  function collectTextNodes(root = document.body) {
    const textNodes = [];
    if (!root) return textNodes;

    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode: (node) => {
          const parent = node.parentElement;
          if (!parent || isIgnoredElement(parent)) return NodeFilter.FILTER_REJECT;

          const text = node.textContent.trim();
          if (text.length > 0 && !/^[\d\s.,\/#!$%\^&\*;:{}=\-_`~()@+?><\[\]\\|'"’‘“”«»]+$/.test(text)) {
            return NodeFilter.FILTER_ACCEPT;
          }

          return NodeFilter.FILTER_REJECT;
        }
      }
    );

    let currentNode;
    while ((currentNode = walker.nextNode())) {
      textNodes.push(currentNode);
    }
    return textNodes;
  }

  function sendBatchTranslation(texts, sl, tl) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({
        action: 'TRANSLATE_BATCH',
        texts: texts,
        sl: sl,
        tl: tl
      }, (res) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (res && res.success) {
          resolve(res);
        } else {
          reject(new Error(res?.error || 'Batch translation returned failure'));
        }
      });
    });
  }

  function sendSingleTranslation(text, sl, tl) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({
        action: 'TRANSLATE_SINGLE',
        text: text,
        sl: sl,
        tl: tl
      }, (res) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (res && res.success) {
          resolve(res);
        } else {
          reject(new Error(res?.error || 'Single translation returned failure'));
        }
      });
    });
  }

  async function startPageTranslation(sl = 'auto', tl = 'en') {
    if (isTranslatingNow) {
      return;
    }
    isTranslatingNow = true;
    currentSl = sl;
    currentTl = tl;

    try {
      disconnectMutationObserver();

      // Handle RTL alignment
      if (RTL_LANGS.has(tl)) {
        document.documentElement.setAttribute('dir', 'rtl');
      } else {
        if (originalDocDir) {
          document.documentElement.setAttribute('dir', originalDocDir);
        } else {
          document.documentElement.removeAttribute('dir');
        }
      }
      document.documentElement.setAttribute('lang', tl);
      applyArabicFont(tl === 'ar');

      collapseSplitTextContainers(document.body);
      const nodes = collectTextNodes(document.body);
      if (nodes.length === 0) {
        isCurrentlyTranslated = true;
        notifyBackgroundState();
        setupMutationObserver();
        return;
      }

      const nodesToTranslate = [];
      const textsToTranslate = [];

      for (const node of nodes) {
        let orig = node.__gt_orig_text__ || originalTextsMap.get(node);

        // Capture initial original text only once to preserve pristine source language
        if (orig === undefined || orig === null) {
          orig = node.textContent;
          originalTextsMap.set(node, orig);
          node.__gt_orig_text__ = orig;
        }

        const trimmed = orig.trim();
        if (trimmed.length > 0) {
          nodesToTranslate.push(node);
          textsToTranslate.push(trimmed);
        }
      }

      // Split into batches of 30 text nodes
      const BATCH_SIZE = 30;
      const batchPromises = [];
      let successfulBatches = 0;

      for (let i = 0; i < textsToTranslate.length; i += BATCH_SIZE) {
        const batchTexts = textsToTranslate.slice(i, i + BATCH_SIZE);
        const batchNodes = nodesToTranslate.slice(i, i + BATCH_SIZE);

        const p = sendBatchTranslation(batchTexts, sl, tl)
          .then((response) => {
            if (response && response.success && Array.isArray(response.translations)) {
              successfulBatches++;
              for (let j = 0; j < batchNodes.length; j++) {
                const node = batchNodes[j];
                const trans = response.translations[j];
                if (trans && node && node.parentNode) {
                  const orig = node.__gt_orig_text__ || originalTextsMap.get(node) || '';
                  const leadingSpace = orig.match(/^\s*/)?.[0] || '';
                  const trailingSpace = orig.match(/\s*$/)?.[0] || '';
                  node.textContent = leadingSpace + trans + trailingSpace;
                }
              }
            }
          })
          .catch((err) => {
            console.error('Batch translation error:', err);
          });

        batchPromises.push(p);
      }

      // Translate title in parallel
      if (document.title && document.title !== lastTranslatedTitle) {
        originalDocTitle = document.title;
      }
      if (originalDocTitle && originalDocTitle.trim()) {
        sendSingleTranslation(originalDocTitle, sl, tl)
          .then((res) => {
            if (res && res.success && res.translated) {
              lastTranslatedTitle = res.translated;
              document.title = res.translated;
            }
          })
          .catch(() => {});
      }

      await Promise.all(batchPromises);

      if (successfulBatches === 0 && textsToTranslate.length > 0) {
        throw new Error('All translation batches failed to execute.');
      }

      isCurrentlyTranslated = true;
      notifyBackgroundState();
      setupMutationObserver();
    } finally {
      isTranslatingNow = false;
    }
  }

  function restoreOriginalPage() {
    disconnectMutationObserver();

    for (const el of collapsedSplitElements) {
      if (el && el.isConnected && originalSplitNodesMap.has(el)) {
        el.replaceChildren(...originalSplitNodesMap.get(el));
      }
    }
    collapsedSplitElements.clear();

    const nodes = collectTextNodes(document.body);
    for (const node of nodes) {
      const orig = node.__gt_orig_text__ || originalTextsMap.get(node);
      if (orig !== undefined && orig !== null) {
        node.textContent = orig;
      }
    }

    document.title = originalDocTitle;
    if (originalDocDir) {
      document.documentElement.setAttribute('dir', originalDocDir);
    } else {
      document.documentElement.removeAttribute('dir');
    }

    if (originalDocLang) {
      document.documentElement.setAttribute('lang', originalDocLang);
    } else {
      document.documentElement.removeAttribute('lang');
    }

    applyArabicFont(false);
    isCurrentlyTranslated = false;
    notifyBackgroundState();
  }

  function setupMutationObserver() {
    disconnectMutationObserver();
    if (!document.body) return;

    const pendingAddedNodes = [];

    mutationObserver = new MutationObserver((mutations) => {
      if (!isCurrentlyTranslated || isTranslatingNow) return;

      let hasNewText = false;
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          for (const added of mutation.addedNodes) {
            if (added.nodeType === Node.ELEMENT_NODE && !isIgnoredElement(added)) {
              pendingAddedNodes.push(added);
              hasNewText = true;
            } else if (
              added.nodeType === Node.TEXT_NODE &&
              added.parentElement &&
              !isIgnoredElement(added.parentElement)
            ) {
              pendingAddedNodes.push(added);
              hasNewText = true;
            }
          }
        }
      }

      if (hasNewText) {
        clearTimeout(mutationDebounceTimer);
        mutationDebounceTimer = setTimeout(async () => {
          if (!isCurrentlyTranslated || isTranslatingNow || pendingAddedNodes.length === 0) {
            pendingAddedNodes.length = 0;
            return;
          }

          const roots = pendingAddedNodes.splice(0, pendingAddedNodes.length);
          const seenNodes = new Set();
          const batchNodes = [];
          const batchTexts = [];

          const registerNode = (n) => {
            if (seenNodes.has(n)) return;
            seenNodes.add(n);
            if (!n.__gt_orig_text__ && !originalTextsMap.has(n)) {
              const orig = n.textContent;
              const trimmed = orig.trim();
              if (
                trimmed.length > 0 &&
                !/^[\d\s.,\/#!$%\^&\*;:{}=\-_`~()@+?><\[\]\\|'"’‘“”«»]+$/.test(trimmed)
              ) {
                originalTextsMap.set(n, orig);
                n.__gt_orig_text__ = orig;
                batchNodes.push(n);
                batchTexts.push(trimmed);
              }
            }
          };

          for (const root of roots) {
            if (root.nodeType === Node.TEXT_NODE) {
              if (root.parentElement && !isIgnoredElement(root.parentElement)) {
                registerNode(root);
              }
            } else {
              const nodes = collectTextNodes(root);
              for (const n of nodes) {
                registerNode(n);
              }
            }
          }

          if (batchTexts.length === 0) return;

          const BATCH_SIZE = 30;
          const batchPromises = [];
          for (let i = 0; i < batchTexts.length; i += BATCH_SIZE) {
            const chunkTexts = batchTexts.slice(i, i + BATCH_SIZE);
            const chunkNodes = batchNodes.slice(i, i + BATCH_SIZE);
            const p = sendBatchTranslation(chunkTexts, currentSl, currentTl)
              .then((res) => {
                if (!isCurrentlyTranslated) return;
                if (res?.success && Array.isArray(res.translations)) {
                  for (let j = 0; j < chunkNodes.length; j++) {
                    const node = chunkNodes[j];
                    const trans = res.translations[j];
                    if (trans && node && node.parentNode) {
                      const orig = node.__gt_orig_text__ || '';
                      const leadingSpace = orig.match(/^\s*/)?.[0] || '';
                      const trailingSpace = orig.match(/\s*$/)?.[0] || '';
                      node.textContent = leadingSpace + trans + trailingSpace;
                    }
                  }
                }
              })
              .catch(() => {});
            batchPromises.push(p);
          }
          await Promise.all(batchPromises);
        }, 300);
      }
    });

    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true
    });
  }

  function notifyBackgroundState() {
    try {
      chrome.runtime.sendMessage({
        action: 'UPDATE_TAB_STATE',
        isTranslated: isCurrentlyTranslated,
        tl: currentTl,
        sl: currentSl,
        title: document.title
      }, () => {
        void chrome.runtime.lastError;
      });
    } catch (e) {}
  }

  // Message listener from popup & background
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    switch (request.action) {
      case 'START_PAGE_TRANSLATION':
        startPageTranslation(request.sl || 'auto', request.tl || 'en')
          .then(() => {
            sendResponse({ success: true, isTranslated: true, tl: currentTl });
          })
          .catch((err) => {
            console.error('Page translation execution error:', err);
            sendResponse({ success: false, error: err.message || 'Translation execution failed' });
          });
        return true; // Keep async message channel open

      case 'RESTORE_PAGE_ORIGINAL':
        restoreOriginalPage();
        sendResponse({ success: true, isTranslated: false });
        break;

      case 'SPA_URL_CHANGED':
        if (isCurrentlyTranslated) {
          setTimeout(() => {
            if (isCurrentlyTranslated) {
              startPageTranslation(request.sl || currentSl, request.tl || currentTl).catch(() => {});
            }
          }, 300);
        }
        sendResponse({ success: true });
        break;

      case 'GET_PAGE_STATUS':
        sendResponse({
          success: true,
          isTranslated: isCurrentlyTranslated,
          isTranslating: isTranslatingNow,
          tl: currentTl,
          sl: currentSl,
          title: document.title
        });
        break;

      default:
        sendResponse({ success: false, error: 'Unknown action' });
        break;
    }
  });
})();

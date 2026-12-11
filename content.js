// Content script — scrape DOM, inline scripts, and attributes for 3D model URLs.
(function () {
  'use strict';

  const EXTENSIONS = [
    'glb', 'gltf', 'm3f', '3mf', 'fbx', 'obj', 'usdz', 'usdc', 'usd',
    'stl', 'ply', 'dae', '3ds', 'blend', 'x3d', 'vrml'
  ];

  // Build a single regex for fast scanning of inline content.
  const urlPattern = new RegExp(
    `https?:\\/\\/[^\\s"'<>\\)\\]]+?\\.(?:${EXTENSIONS.join('|')})(?:\\?[^\\s"'<>\\)\\]]*)?`,
    'gi'
  );

  // Resolve relative URLs against the current document.
  function absolutize(value) {
    try {
      return new URL(value, document.baseURI).href;
    } catch (e) {
      return null;
    }
  }

  const extPattern = new RegExp(`\\.(?:${EXTENSIONS.join('|')})(?:[?#]|$)`, 'i');
  const ignoreResourceExt = /\.(?:js|mjs|cjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|wasm|mp3|mp4|webm|ogg|wav|vtt|map|json)(?:[?#]|$)/i;

  function looksLikeModel(value) {
    if (!value) return false;
    const raw = String(value).trim();
    if (extPattern.test(raw)) return true;
    try {
      return extPattern.test(decodeURIComponent(raw));
    } catch (e) {
      return false;
    }
  }

  function searchForModels() {
    const found = new Set();
    const resourceCandidates = new Set();

    // 1. Inline <script> blocks.
    document.querySelectorAll('script').forEach((script) => {
      if (!script.textContent) return;
      const matches = script.textContent.match(urlPattern);
      if (matches) matches.forEach((u) => found.add(u));
    });

    // 2. Data-* attributes commonly used by 3D viewers.
    const dataAttrs = ['data-src', 'data-url', 'data-model', 'data-glb', 'data-gltf', 'data-asset', 'data-file', 'data-href'];
    const dataSelector = dataAttrs.map((attr) => `[${attr}]`).join(',');
    document.querySelectorAll(dataSelector).forEach((el) => {
      for (const attr of dataAttrs) {
        const value = el.getAttribute(attr);
        if (looksLikeModel(value)) {
          const abs = absolutize(value);
          if (abs) found.add(abs);
        }
      }
    });

    // 3. Anchor links + iframe sources.
    document.querySelectorAll('a[href], iframe[src], source[src]').forEach((el) => {
      const value = el.getAttribute('href') || el.getAttribute('src');
      if (looksLikeModel(value)) {
        const abs = absolutize(value);
        if (abs) found.add(abs);
      }
    });

    // 4. <model-viewer>, <a-asset-item>, <model-entity>, custom viewers.
    document.querySelectorAll('model-viewer, a-asset-item, [src], [data-model-src]').forEach((el) => {
      const candidates = [
        el.getAttribute && el.getAttribute('src'),
        el.getAttribute && el.getAttribute('data-model-src'),
        el.getAttribute && el.getAttribute('ios-src')
      ];
      candidates.forEach((value) => {
        if (looksLikeModel(value)) {
          const abs = absolutize(value);
          if (abs) found.add(abs);
        }
      });
    });

    // 5. Stylesheets — some sites reference assets in CSS variables / url().
    try {
      for (const sheet of document.styleSheets) {
        let rules;
        try { rules = sheet.cssRules; } catch (e) { continue; } // cross-origin
        if (!rules) continue;
        for (const rule of rules) {
          const text = rule.cssText || '';
          const matches = text.match(urlPattern);
          if (matches) matches.forEach((u) => found.add(u));
        }
      }
    } catch (e) {
      // ignore — best effort
    }

    // 6. Resource Timing — captures requests already made before popup/rescan.
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (const entry of entries) {
        const url = entry.name;
        if (!url || !url.startsWith('http')) continue;
        if (looksLikeModel(url)) {
          found.add(url);
        } else if (
          (entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest') &&
          !ignoreResourceExt.test(url) &&
          (entry.decodedBodySize > 20_000 || entry.transferSize > 20_000)
        ) {
          resourceCandidates.add(url);
        }
      }
    } catch (e) {
      // ignore
    }

    if (found.size > 0 || resourceCandidates.size > 0) {
      chrome.runtime.sendMessage({
        action: 'foundModels',
        models: Array.from(found),
        resourceCandidates: Array.from(resourceCandidates)
      });
    }
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request && request.action === 'rescan') {
      searchForModels();
      sendResponse({ ok: true });
    }
  });

  // Initial sweep + watch for late-loaded content.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', searchForModels);
  } else {
    searchForModels();
  }

  let lastRun = 0;
  const observer = new MutationObserver(() => {
    const now = Date.now();
    if (now - lastRun < 500) return; // throttle
    lastRun = now;
    searchForModels();
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Disconnect after a generous window — we still have the network layer running.
  setTimeout(() => observer.disconnect(), 60_000);
})();

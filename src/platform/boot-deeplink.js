/* Synchronous early deep-link capture script (externalized from index.html for strict script-src 'self' CSP). */
(() => {
  window.__pendingDeepLinks = window.__pendingDeepLinks || [];
  window.__earlyDeepLinkListener = (e) => {
    if (e?.detail) window.__pendingDeepLinks.push(e.detail);
  };
  window.addEventListener('floatingtodo-deep-link', window.__earlyDeepLinkListener);
})();

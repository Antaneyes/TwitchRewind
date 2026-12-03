// Twitch Rewind — Content Script
// Injects hls.js + inject.js into the page after DOM is ready. (vod-unlock.js is not
// injected here: it's a MAIN-world content script in the manifest, so the browser runs
// it before any Twitch script — a <script> tag added from here loads asynchronously and
// can lose the race against Twitch creating its player worker.) The enable/disable
// state lives in chrome.storage, so no background page is required — the page script
// is kept in sync through chrome.storage.onChanged.

(function () {
  'use strict';

  // Inject into the page's MAIN world via <script> tag
  function injectScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = chrome.runtime.getURL(src);
      s.onload = () => {
        s.remove();
        resolve();
      };
      s.onerror = () => {
        s.remove();
        reject(new Error(`Failed to load ${src}`));
      };
      (document.head || document.documentElement).appendChild(s);
    });
  }

  function readEnabled() {
    return new Promise((resolve) => {
      chrome.storage.local.get('enabled', (data) => {
        resolve(data.enabled !== false);
      });
    });
  }

  function postToggle(enabled) {
    document.documentElement.dataset.trEnabled = String(enabled);
    window.postMessage(
      { type: 'TWITCH_REWIND_TOGGLE', enabled },
      window.location.origin,
    );
  }

  // Read initial state before injecting inject.js so it never starts up
  // enabled and fires a GQL lookup when the user has disabled the extension
  async function initRewind() {
    try {
      const enabled = await readEnabled();
      document.documentElement.dataset.trEnabled = String(enabled);
      await injectScript('lib/hls.min.js');
      await injectScript('src/inject.js');
      postToggle(enabled);
    } catch (e) {
      console.error('[TwitchRewind] Script injection failed:', e);
    }
  }

  // Push state changes (e.g. popup toggle) back to the page script
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.enabled) {
      postToggle(changes.enabled.newValue !== false);
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initRewind);
  } else {
    initRewind();
  }
})();

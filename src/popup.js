const toggle = document.getElementById('toggle');

chrome.storage.local.get('enabled', (data) => {
  toggle.checked = data.enabled !== false;
});

toggle.addEventListener('change', () => {
  chrome.storage.local.set({ enabled: toggle.checked });
});

// Firefox MV3 may leave host permissions ungranted; without them the
// content scripts only run after the user clicks the toolbar button.
const TWITCH_ORIGINS = { origins: ['*://*.twitch.tv/*'] };
const perm = document.getElementById('perm');

function refreshPermission() {
  if (!chrome.permissions) return;
  chrome.permissions.contains(TWITCH_ORIGINS, (granted) => {
    perm.classList.toggle('visible', !granted);
  });
}

document.getElementById('grant').addEventListener('click', () => {
  chrome.permissions.request(TWITCH_ORIGINS, (granted) => {
    if (granted) {
      perm.classList.remove('visible');
      chrome.tabs?.reload?.();
    }
  });
});

refreshPermission();

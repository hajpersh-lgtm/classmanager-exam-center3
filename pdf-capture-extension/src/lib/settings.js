/*
 * The one place the extension's configuration lives. The service worker, the
 * options page and the side panel all read it from here so a value can never
 * mean two different things.
 */
export const DEFAULTS = {
  // The local parser. Loopback only: the document never leaves the machine.
  backendUrl: 'http://127.0.0.1:8000',
  // The origin of the app whose PDFs are captured. Empty means "not set up
  // yet": no content script is registered and nothing is captured.
  appOrigin: '',
  // Optional shared secret for the local backend (CMQ_EXT_TOKEN there). Empty
  // means the backend accepts loopback calls without a token.
  token: ''
};

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(settings || {}) };
}

export async function setSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

/** `https://app.example.com/` -> `https://app.example.com`, or '' when invalid. */
export function normalizeOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

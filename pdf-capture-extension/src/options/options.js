import { DEFAULTS, getSettings, normalizeOrigin, setSettings } from '../lib/settings.js';

const el = (id) => document.getElementById(id);
const status = el('status');

function say(text, kind) {
  status.textContent = text;
  status.className = kind || '';
}

async function load() {
  const settings = await getSettings();
  el('backend').value = settings.backendUrl || DEFAULTS.backendUrl;
  el('origin').value = settings.appOrigin || '';
  el('token').value = settings.token || '';
}

el('save').addEventListener('click', async () => {
  const backendUrl = el('backend').value.trim() || DEFAULTS.backendUrl;
  const appOrigin = normalizeOrigin(el('origin').value);
  const token = el('token').value.trim();

  if (!/^https?:\/\//i.test(backendUrl)) {
    say('The parser URL must start with http:// or https://', 'bad');
    return;
  }
  if (el('origin').value.trim() && !appOrigin) {
    say('That app origin is not a valid http(s) address.', 'bad');
    return;
  }

  // Host access is requested from this click, so the prompt is allowed. The
  // capture scripts cannot be registered without it.
  if (appOrigin) {
    const granted = await chrome.permissions.request({ origins: [`${appOrigin}/*`] });
    if (!granted) {
      say(`Access to ${appOrigin} was not granted, so nothing is captured there.`, 'bad');
      return;
    }
  }

  await setSettings({ backendUrl, appOrigin, token });
  const synced = await chrome.runtime.sendMessage({ type: 'SYNC_SCRIPTS' });
  say(
    synced && synced.ok
      ? `Saved. ${appOrigin ? `Watching ${appOrigin}.` : 'No app origin set yet.'}`
      : `Saved, but the capture scripts could not be registered: ${(synced && synced.error) || 'unknown error'}`,
    synced && synced.ok ? 'ok' : 'bad'
  );
});

el('test').addEventListener('click', async () => {
  const backendUrl = el('backend').value.trim() || DEFAULTS.backendUrl;
  say('Contacting the parser…');
  try {
    const response = await fetch(`${backendUrl.replace(/\/+$/, '')}/health`, { cache: 'no-store' });
    const body = await response.json();
    say(
      body.ok
        ? `Parser ready${body.token_required ? ' (token required)' : ''}.`
        : 'The parser answered but reported a problem.',
      body.ok ? 'ok' : 'bad'
    );
  } catch (error) {
    say(`Could not reach the parser: ${error.message}`, 'bad');
  }
});

load();

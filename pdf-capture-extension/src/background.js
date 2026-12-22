/*
 * The service worker is the only place that talks to the local parser.
 *
 * A PDF reaches it in one of two ways:
 *
 *  1. `CAPTURE_BYTES` — a content script cloned a PDF response the page itself
 *     received (fetch/XHR). This is the primary path: the bytes are already
 *     authenticated by the page's own request, so cookie/session rules and
 *     CSRF tokens are not re-litigated here, and `blob:` URLs work too.
 *  2. `CAPTURE_URL` — only a URL is known (link click, a PDF opened directly in
 *     a tab, or a `Content-Type: application/pdf` response seen by webRequest).
 *     The worker re-fetches it with `credentials: 'include'`.
 *
 * Either way the bytes are POSTed to the local backend and the parsed result is
 * kept in `chrome.storage.local` for the side panel.
 */
import { getSettings } from './lib/settings.js';

const MAX_BYTES = 15 * 1024 * 1024; // base64 in a runtime message stays well under the limit
const MAX_RECORDS = 25;
const DEDUPE_MS = 20000;

/** url -> timestamp, so one document is not parsed twice. */
const recent = new Map();

function dedupe(url) {
  const last = recent.get(url) || 0;
  if (Date.now() - last < DEDUPE_MS) return false;
  recent.set(url, Date.now());
  if (recent.size > 200) {
    for (const [key, at] of recent) if (Date.now() - at > DEDUPE_MS) recent.delete(key);
  }
  return true;
}

async function loadRecords() {
  const { records } = await chrome.storage.local.get('records');
  return Array.isArray(records) ? records : [];
}

async function saveRecords(records) {
  const kept = records.slice(0, MAX_RECORDS);
  await chrome.storage.local.set({ records: kept });
  const ok = kept.filter((record) => record.status === 'ok').length;
  await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
  await chrome.action.setBadgeText({ text: ok ? String(ok) : '' });
  // The panel may be closed; a missing receiver is not an error here.
  chrome.runtime.sendMessage({ type: 'RECORDS_UPDATED' }).catch(() => {});
}

async function addRecord(record) {
  const records = await loadRecords();
  records.unshift(record);
  await saveRecords(records);
}

async function finishRecord(id, patch) {
  const records = await loadRecords();
  const index = records.findIndex((record) => record.id === id);
  if (index === -1) return;
  records[index] = { ...records[index], ...patch };
  await saveRecords(records);
}

function guessName(url) {
  try {
    const name = new URL(url).pathname.split('/').pop();
    return name && /\.pdf$/i.test(name) ? name : 'document.pdf';
  } catch {
    return 'document.pdf';
  }
}

function base64ToBlob(base64, contentType) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: contentType || 'application/pdf' });
}

async function parseBlob({ blob, url, fileName }) {
  const settings = await getSettings();
  const form = new FormData();
  form.append('file', blob, fileName || guessName(url));

  const headers = {};
  if (settings.token) headers['X-Ext-Token'] = settings.token;

  const endpoint = settings.backendUrl.replace(/\/+$/, '') + '/parse';
  const response = await fetch(endpoint, { method: 'POST', body: form, headers });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`backend ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  }
  return response.json();
}

/** A PDF the page itself downloaded: the bytes come from the content script. */
async function captureBytes(message) {
  if (!message.base64) return { ok: false, error: 'no bytes received' };
  const size = Math.floor((message.base64.length * 3) / 4);
  if (size > MAX_BYTES) {
    return { ok: false, error: 'PDF too large to hand over; capture it by URL instead' };
  }

  // The same document usually also shows up as a PDF response header; marking
  // the URL here keeps that second, redundant capture out.
  if (message.url) recent.set(message.url, Date.now());

  const record = {
    id: crypto.randomUUID(),
    at: Date.now(),
    url: message.url || '',
    source: 'page-response',
    status: 'parsing'
  };
  await addRecord(record);

  try {
    const result = await parseBlob({
      blob: base64ToBlob(message.base64, message.contentType),
      url: message.url,
      fileName: guessName(message.url)
    });
    await finishRecord(record.id, { status: 'ok', result, fileName: result.file_name });
    return { ok: true, id: record.id };
  } catch (error) {
    const text = String((error && error.message) || error);
    await finishRecord(record.id, { status: 'error', error: text });
    return { ok: false, error: text };
  }
}

/** A PDF we only know the URL of: re-fetch it with the user's cookies. */
async function captureUrl(url, referrer) {
  if (!url || !/^https?:/i.test(url)) {
    return { ok: false, error: 'only http(s) PDFs can be fetched by URL' };
  }
  if (!dedupe(url)) return { ok: false, error: 'already captured a moment ago' };

  const record = {
    id: crypto.randomUUID(),
    at: Date.now(),
    url,
    source: 'fetch',
    status: 'parsing'
  };
  await addRecord(record);

  try {
    const response = await fetch(url, {
      credentials: 'include',
      redirect: 'follow',
      referrer: referrer || undefined
    });
    if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);

    const contentType = response.headers.get('content-type') || '';
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_BYTES) throw new Error('PDF too large to parse');
    const head = new TextDecoder().decode(new Uint8Array(buffer.slice(0, 5)));
    if (!head.startsWith('%PDF')) throw new Error('response is not a PDF');

    const result = await parseBlob({
      blob: new Blob([buffer], { type: contentType || 'application/pdf' }),
      url,
      fileName: guessName(url)
    });
    await finishRecord(record.id, { status: 'ok', result, fileName: result.file_name });
    return { ok: true, id: record.id };
  } catch (error) {
    const text = String((error && error.message) || error);
    await finishRecord(record.id, { status: 'error', error: text });
    return { ok: false, error: text };
  }
}

/**
 * Registers the two content scripts for the configured app origin.
 *
 * The main-world script has to run in the page's own JavaScript world to see the
 * page's `fetch`/XHR; the bridge runs isolated and forwards what it sees to this
 * worker. Both are registered dynamically because the origin is the user's
 * choice, not something the manifest can know.
 */
async function syncContentScripts() {
  const { appOrigin } = await getSettings();
  const registered = await chrome.scripting.getRegisteredContentScripts();
  const ids = registered.filter((script) => script.id.startsWith('cmq-pdf-')).map((script) => script.id);
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  if (!appOrigin) return { ok: true, origin: '' };

  const match = `${appOrigin.replace(/\/+$/, '')}/*`;
  await chrome.scripting.registerContentScripts([
    {
      id: 'cmq-pdf-main',
      matches: [match],
      js: ['src/content/main-world.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true
    },
    {
      id: 'cmq-pdf-bridge',
      matches: [match],
      js: ['src/content/bridge.js'],
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true
    }
  ]);
  return { ok: true, origin: appOrigin };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  syncContentScripts().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  syncContentScripts().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message && message.type) {
        case 'CAPTURE_BYTES':
          sendResponse(await captureBytes(message));
          break;
        case 'CAPTURE_URL':
          sendResponse(await captureUrl(message.url, message.referrer));
          break;
        case 'GET_RECORDS':
          sendResponse({ ok: true, records: await loadRecords(), settings: await getSettings() });
          break;
        case 'DELETE_RECORD': {
          const records = (await loadRecords()).filter((record) => record.id !== message.id);
          await saveRecords(records);
          sendResponse({ ok: true });
          break;
        }
        case 'CLEAR_RECORDS':
          await saveRecords([]);
          sendResponse({ ok: true });
          break;
        case 'SYNC_SCRIPTS':
          sendResponse(await syncContentScripts());
          break;
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (error) {
      sendResponse({ ok: false, error: String((error && error.message) || error) });
    }
  })();
  return true; // the response is asynchronous
});

/*
 * A PDF opened in a tab, in an <embed>/<object>, or fetched by the page is
 * visible here as a response header, even when the page keeps no reference to
 * the URL. Requests started by this worker itself have tabId -1 and are skipped,
 * so a re-fetch cannot trigger another capture.
 */
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const header = (details.responseHeaders || []).find(
      (item) => item.name.toLowerCase() === 'content-type'
    );
    const value = (header && header.value) || '';
    if (!value.toLowerCase().includes('application/pdf')) return;
    captureUrl(details.url, details.initiator || undefined).catch(() => {});
  },
  {
    urls: ['http://*/*', 'https://*/*'],
    types: ['main_frame', 'sub_frame', 'object', 'xmlhttprequest', 'other']
  },
  ['responseHeaders']
);

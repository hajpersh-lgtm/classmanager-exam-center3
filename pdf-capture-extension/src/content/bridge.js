/*
 * The isolated-world half of the capture: it listens for what the main-world
 * script saw and forwards it to the service worker, and it notices PDF links the
 * page itself does not fetch through `fetch`/XHR (a plain link, a new tab).
 */
(() => {
  const TAG = 'cmq-pdf-capture';
  // A runtime message carries the document as base64; past this size the URL
  // path is used instead so the message stays small enough to be delivered.
  const MAX_INLINE_BYTES = 15 * 1024 * 1024;

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunk = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
  }

  function send(payload) {
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch {
      /* the worker may be restarting; the next capture will go through */
    }
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.__cmq !== TAG) return;

    if (data.kind === 'bytes' && data.bytes instanceof ArrayBuffer) {
      if (data.bytes.byteLength > MAX_INLINE_BYTES) {
        send({ type: 'CAPTURE_URL', url: data.url, referrer: location.href });
        return;
      }
      send({
        type: 'CAPTURE_BYTES',
        url: data.url,
        contentType: data.contentType,
        base64: toBase64(data.bytes)
      });
      return;
    }

    if (data.kind === 'url' && data.url) {
      send({ type: 'CAPTURE_URL', url: data.url, referrer: location.href });
    }
  });

  // A link to a PDF: the page will navigate or open a tab, so only the URL is
  // known here. The worker re-fetches it with the user's cookies.
  document.addEventListener(
    'click',
    (event) => {
      const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!anchor) return;
      const href = anchor.href || '';
      if (!/\.pdf(\?|#|$)/i.test(href)) return;
      if (href.startsWith('blob:') || href.startsWith('data:')) return;
      send({ type: 'CAPTURE_URL', url: href, referrer: location.href });
    },
    true
  );

  // A PDF opened directly: the document itself is the PDF.
  if (/\.pdf(\?|#|$)/i.test(location.href)) {
    send({ type: 'CAPTURE_URL', url: location.href, referrer: location.href });
  }
})();

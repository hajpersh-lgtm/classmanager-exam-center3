/*
 * Runs in the page's own JavaScript world (`world: "MAIN"`), because only there
 * can the page's `fetch` and `XMLHttpRequest` be wrapped.
 *
 * It never blocks or changes a response: it clones the PDF and posts the bytes
 * to the isolated bridge, which hands them to the service worker. Cloning means
 * the page keeps its own body, and the capture works for `blob:` URLs and for
 * endpoints that only answer the page's authenticated request.
 */
(() => {
  if (window.__cmqPdfCaptureInstalled) return;
  window.__cmqPdfCaptureInstalled = true;

  const TAG = 'cmq-pdf-capture';
  const isPdfType = (value) => typeof value === 'string' && value.toLowerCase().includes('application/pdf');
  const isPdfUrl = (value) => typeof value === 'string' && /\.pdf(\?|#|$)/i.test(value);

  function post(kind, payload, transfer) {
    try {
      window.postMessage({ __cmq: TAG, kind, ...payload }, '*', transfer || []);
    } catch {
      /* a structured-clone failure must never break the page */
    }
  }

  function publish(url, contentType, buffer) {
    post('bytes', { url: url || '', contentType: contentType || '', size: buffer.byteLength }, [buffer]);
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function patchedFetch(...args) {
      const result = originalFetch.apply(this, args);
      result
        .then((response) => {
          try {
            const contentType = response.headers.get('content-type') || '';
            const url = response.url || (typeof args[0] === 'string' ? args[0] : args[0] && args[0].url) || '';
            if (!isPdfType(contentType) && !isPdfUrl(url)) return;
            response
              .clone()
              .arrayBuffer()
              .then((buffer) => publish(url, contentType, buffer))
              .catch(() => post('url', { url }));
          } catch {
            /* opaque or already-consumed response: fall back to the URL */
            post('url', { url: typeof args[0] === 'string' ? args[0] : '' });
          }
        })
        .catch(() => {});
      return result;
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const originalOpen = XHR.prototype.open;
    const originalSend = XHR.prototype.send;

    XHR.prototype.open = function patchedOpen(method, url, ...rest) {
      this.__cmqUrl = url;
      return originalOpen.call(this, method, url, ...rest);
    };

    XHR.prototype.send = function patchedSend(...args) {
      this.addEventListener('load', () => {
        try {
          const contentType = this.getResponseHeader('content-type') || '';
          const url = this.responseURL || this.__cmqUrl || '';
          if (!isPdfType(contentType) && !isPdfUrl(url)) return;
          const body = this.response;
          if (body instanceof ArrayBuffer) {
            publish(url, contentType, body);
          } else if (body instanceof Blob) {
            body
              .arrayBuffer()
              .then((buffer) => publish(url, contentType, buffer))
              .catch(() => post('url', { url }));
          } else {
            post('url', { url });
          }
        } catch {
          /* ignore a response we cannot read */
        }
      });
      return originalSend.apply(this, args);
    };
  }
})();

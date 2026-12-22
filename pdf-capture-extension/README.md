# PDF capture extension (local parser)

A Chrome (Manifest V3) extension that notices PDFs opened in **your own** web app,
hands the bytes to a parser running on **your machine**, and shows the parsed
result in the extension's side panel. No third-party service is involved and the
document is never uploaded anywhere.

```
your app ──PDF response──▶ extension (capture) ──POST /parse──▶ local FastAPI ──▶ side panel
```

## What is in here

| Path | What it is |
| --- | --- |
| `manifest.json` | MV3 manifest: side panel, options page, service worker, loopback host access |
| `src/background.js` | Service worker: receives PDFs, POSTs them to the local parser, stores results |
| `src/content/main-world.js` | Runs in the page's JS world and clones the page's own `fetch`/XHR PDF responses |
| `src/content/bridge.js` | Isolated-world bridge: forwards captured bytes and `.pdf` link clicks to the worker |
| `src/sidepanel/` | The result UI: page-by-page text, metadata, warnings, copy/JSON export |
| `src/options/` | Backend URL, the app origin to watch, optional backend token |
| `backend/app.py` | FastAPI parser (PyMuPDF, `pypdf` fallback) |

## 1. Start the local parser

```bash
cd backend
python -m venv .venv && . .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn app:app --host 127.0.0.1 --port 8000
```

Check it:

```bash
curl http://127.0.0.1:8000/health
curl -F "file=@/path/to/sample.pdf" http://127.0.0.1:8000/parse
```

`/parse` returns:

```json
{
  "file_name": "sample.pdf",
  "size_bytes": 1834,
  "sha256": "…",
  "page_count": 2,
  "metadata": { "title": "…" },
  "pages": [{ "page": 1, "chars": 34, "text": "…" }],
  "text": "…",
  "word_count": 8,
  "warnings": ["page 2 has almost no text (probably a scan; OCR would be needed)"],
  "parser": "pymupdf"
}
```

Optional hardening: start it with `CMQ_EXT_TOKEN=some-long-value` and put the same
value in the extension's settings. Every `/parse` call then needs the
`X-Ext-Token` header, so a random page in the browser cannot feed documents to
your local parser.

## 2. Load the extension

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → pick this folder (`pdf-capture-extension/`).
3. Click the extension's **Details → Extension options** (or the gear icon).
4. Fill in:
   - **Local parser URL** — `http://127.0.0.1:8000`
   - **App origin to watch** — e.g. `http://localhost:3000` (scheme + host + port, no path)
   - **Backend token** — only if you set `CMQ_EXT_TOKEN`
5. **Save**. Chrome asks for access to that origin — accept it. The capture
   scripts are registered for exactly that origin.
6. Click the toolbar icon: the side panel opens.

The origin is registered dynamically, so the extension asks for the narrowest
permission it needs instead of access to every site. If you change the origin,
save again; the old registration is replaced.

## 3. Use it

- Open a PDF in your app. It appears in the panel with its text, page by page.
- A PDF opened directly in a tab, or served with `Content-Type: application/pdf`,
  is captured even if the page never touches the bytes.
- Clicking a `.pdf` link captures the target as well.
- **Capture this tab** re-captures the active tab when it is a PDF.
- **Copy text**, **Download JSON** and **Delete** act on the selected document.
  The panel keeps the last 25 captures.

## How the two capture paths work

1. **Page response (primary).** `main-world.js` wraps `fetch` and
   `XMLHttpRequest`. When a response is `application/pdf` — or the URL ends in
   `.pdf` — it clones the response and posts the bytes to `bridge.js`, which
   forwards them to the service worker. The page's own request already carried
   its cookies and CSRF headers, so nothing is re-authenticated, and `blob:` URLs
   work because the bytes are read before the page consumes them. Cloning means
   the page still gets its full body.
2. **URL only (fallback).** A link click, a PDF opened in a tab, or a
   `Content-Type: application/pdf` response seen by `webRequest` gives the worker
   only a URL. It re-fetches with `credentials: 'include'`. Requests started by
   the worker itself are ignored (`tabId < 0`), and a 20-second per-URL dedupe
   keeps one document from being parsed twice.

## Security notes

- The parser binds to `127.0.0.1`; it is not reachable from the network. Use
  `--host 127.0.0.1`, never `0.0.0.0`.
- The extension's only network destination besides your app's origin is that
  loopback address (declared in `host_permissions`).
- CORS is permissive in the backend because the listener is loopback-only; the
  bind address and the optional token are the actual controls.
- The content scripts are registered only for the origin you configured.

## Limitations worth knowing

- **Cookie-gated PDFs and the fallback path.** A service-worker fetch is a
  cross-site request, so `SameSite=Lax`/`Strict` session cookies are not sent.
  The page-response path avoids this entirely; the URL path may return a login
  page instead of the PDF in that setup (the panel then shows the error).
- **Endpoints that require POST or custom headers** cannot be re-fetched by URL.
  If the page fetches them with `fetch`/XHR, the page-response path still works.
- **Scanned PDFs** have no text layer. The parser reports the empty pages in
  `warnings`; OCR is out of scope here.
- **PDFs rendered inside Chrome's built-in viewer** are not scriptable, but the
  response-header detector still sees the document and captures it by URL.
- **Downloads** (`Content-Disposition: attachment`) are captured by URL as well;
  if the server requires a one-time token, that capture fails and the page path
  is the one that works.
- Chrome only: the extension uses `chrome.sidePanel`, `world: "MAIN"` content
  scripts and `chrome.scripting.registerContentScripts`.
- No icons are declared; Chrome shows its default puzzle piece.

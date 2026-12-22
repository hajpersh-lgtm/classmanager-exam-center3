"""Local PDF parser for the CMQ PDF Capture extension.

The document is parsed in this process and never sent to a third party: the
service is meant to be started on 127.0.0.1 and reached only from the extension.

    pip install -r requirements.txt
    uvicorn app:app --host 127.0.0.1 --port 8000

Environment:
    MAX_PDF_MB      largest accepted document in megabytes (default 40)
    CMQ_EXT_TOKEN   when set, every /parse call must carry this value in the
                    X-Ext-Token header (the extension's settings has the field)
"""

from __future__ import annotations

import hashlib
import os
from typing import Any

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

MAX_BYTES = int(os.getenv("MAX_PDF_MB", "40")) * 1024 * 1024
TOKEN = os.getenv("CMQ_EXT_TOKEN", "").strip()

app = FastAPI(title="Local PDF parser", version="1.0.0")

# The extension's own pages and its service worker call this service; CORS is
# permissive because the listener is loopback-only and access is controlled by
# the bind address (and the optional token), not by an origin list.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)


@app.get("/health")
def health() -> dict[str, Any]:
    return {"ok": True, "service": "local-pdf-parser", "token_required": bool(TOKEN)}


@app.post("/parse")
async def parse(
    file: UploadFile = File(...),
    x_ext_token: str | None = Header(default=None),
) -> dict[str, Any]:
    if TOKEN and x_ext_token != TOKEN:
        raise HTTPException(status_code=401, detail="invalid token")

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="empty file")
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail=f"file larger than {MAX_BYTES} bytes")
    if not data[:1024].lstrip().startswith(b"%PDF"):
        raise HTTPException(status_code=415, detail="not a PDF")

    return parse_pdf(data, file.filename or "document.pdf")


def parse_pdf(data: bytes, name: str) -> dict[str, Any]:
    """Extracts text per page with PyMuPDF, falling back to pypdf."""
    try:
        import fitz  # PyMuPDF
    except ImportError:
        return parse_with_pypdf(data, name)

    try:
        document = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:  # noqa: BLE001 - reported to the caller as a 422
        raise HTTPException(status_code=422, detail=f"could not open PDF: {exc}") from exc

    try:
        pages: list[dict[str, Any]] = []
        warnings: list[str] = []
        for index, page in enumerate(document, start=1):
            text = (page.get_text("text") or "").strip()
            pages.append({"page": index, "chars": len(text), "text": text})
            if len(text) < 20:
                warnings.append(
                    f"page {index} has almost no text (probably a scan; OCR would be needed)"
                )

        full_text = "\n\n".join(page["text"] for page in pages if page["text"])
        metadata = {key: value for key, value in (document.metadata or {}).items() if value}

        return {
            "file_name": name,
            "size_bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "page_count": document.page_count,
            "metadata": metadata,
            "pages": pages,
            "text": full_text,
            "word_count": len(full_text.split()),
            "warnings": warnings,
            "parser": "pymupdf",
        }
    finally:
        document.close()


def parse_with_pypdf(data: bytes, name: str) -> dict[str, Any]:
    """Fallback for environments without PyMuPDF."""
    from io import BytesIO

    from pypdf import PdfReader

    try:
        reader = PdfReader(BytesIO(data))
        raw_pages = [page.extract_text() or "" for page in reader.pages]
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=422, detail=f"could not open PDF: {exc}") from exc

    pages = [
        {"page": index, "chars": len(text.strip()), "text": text.strip()}
        for index, text in enumerate(raw_pages, start=1)
    ]
    warnings = [
        f"page {page['page']} has almost no text (probably a scan; OCR would be needed)"
        for page in pages
        if page["chars"] < 20
    ]
    full_text = "\n\n".join(page["text"] for page in pages if page["text"])
    info = getattr(reader, "metadata", None) or {}

    return {
        "file_name": name,
        "size_bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "page_count": len(pages),
        "metadata": {str(key).strip("/"): str(value) for key, value in info.items() if value},
        "pages": pages,
        "text": full_text,
        "word_count": len(full_text.split()),
        "warnings": warnings,
        "parser": "pypdf",
    }

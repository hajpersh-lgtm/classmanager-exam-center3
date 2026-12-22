/*
 * The side panel only renders what the service worker stored; it never parses
 * anything itself and never talks to the app's origin.
 */
(() => {
  const el = (id) => document.getElementById(id);
  const listHost = el('list');
  const detailHost = el('detail');
  const healthPill = el('health');
  const hint = el('hint');

  let records = [];
  let settings = null;
  let selectedId = null;

  const send = (payload) => chrome.runtime.sendMessage(payload);

  function node(tag, attrs, children) {
    const element = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([key, value]) => {
      if (value === undefined || value === null) return;
      if (key === 'text') element.textContent = value;
      else if (key === 'class') element.className = value;
      else element.setAttribute(key, value);
    });
    (children || []).forEach((child) => element.append(child));
    return element;
  }

  function when(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function titleOf(record) {
    if (record.fileName) return record.fileName;
    try {
      return decodeURIComponent(new URL(record.url).pathname.split('/').pop()) || record.url;
    } catch {
      return record.url || 'document.pdf';
    }
  }

  function renderList() {
    listHost.textContent = '';
    if (!records.length) {
      listHost.append(node('p', { class: 'empty', text: 'Nothing captured yet.' }));
      return;
    }
    records.forEach((record) => {
      const button = node('button', {
        class: 'item' + (record.status === 'error' ? ' error' : ''),
        type: 'button',
        'aria-current': record.id === selectedId ? 'true' : 'false'
      }, [
        node('strong', { text: titleOf(record) }),
        node('span', {
          text: `${when(record.at)} · ${
            record.status === 'ok'
              ? `${record.result && record.result.page_count ? record.result.page_count : '?'} pages`
              : record.status === 'parsing'
                ? 'parsing…'
                : 'failed'
          } · ${record.source}`
        })
      ]);
      button.addEventListener('click', () => {
        selectedId = record.id;
        render();
      });
      listHost.append(button);
    });
  }

  function renderDetail() {
    detailHost.textContent = '';
    const record = records.find((item) => item.id === selectedId);
    if (!record) {
      detailHost.append(node('p', { class: 'empty', text: 'Open a PDF in your app, or use “Capture this tab”.' }));
      return;
    }

    detailHost.append(node('h2', { text: titleOf(record) }));
    detailHost.append(node('p', { class: 'muted', text: record.url || '(no URL)' }));

    if (record.status === 'error') {
      detailHost.append(node('div', { class: 'error-box', text: record.error || 'Parsing failed.' }));
      const retry = node('button', { class: 'btn', type: 'button', text: 'Retry by URL' });
      retry.addEventListener('click', async () => {
        retry.disabled = true;
        await send({ type: 'CAPTURE_URL', url: record.url });
        await load();
      });
      detailHost.append(node('div', { class: 'row' }, [retry]));
      return;
    }

    if (record.status === 'parsing') {
      detailHost.append(node('p', { class: 'empty', text: 'Waiting for the local parser…' }));
      return;
    }

    const result = record.result || {};
    const meta = result.metadata || {};
    const kv = node('dl', { class: 'kv' });
    [
      ['Pages', result.page_count],
      ['Words', result.word_count],
      ['Size', result.size_bytes ? `${Math.round(result.size_bytes / 1024)} KB` : undefined],
      ['Parser', result.parser],
      ['Title', meta.title],
      ['Author', meta.author],
      ['SHA-256', result.sha256 ? `${result.sha256.slice(0, 16)}…` : undefined]
    ].forEach(([label, value]) => {
      if (value === undefined || value === null || value === '') return;
      kv.append(node('dt', { text: label }), node('dd', { text: String(value) }));
    });
    detailHost.append(kv);

    if (Array.isArray(result.warnings) && result.warnings.length) {
      detailHost.append(node('div', { class: 'warn', text: result.warnings.join(' · ') }));
    }

    const row = node('div', { class: 'row' });
    const copy = node('button', { class: 'btn', type: 'button', text: 'Copy text' });
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(result.text || '');
      copy.textContent = 'Copied';
      setTimeout(() => {
        copy.textContent = 'Copy text';
      }, 1200);
    });
    const download = node('button', { class: 'btn', type: 'button', text: 'Download JSON' });
    download.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = node('a', { href: url, download: `${titleOf(record).replace(/\.pdf$/i, '')}.json` });
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
    const remove = node('button', { class: 'btn danger', type: 'button', text: 'Delete' });
    remove.addEventListener('click', async () => {
      await send({ type: 'DELETE_RECORD', id: record.id });
      selectedId = null;
      await load();
    });
    row.append(copy, download, remove);
    detailHost.append(row);

    (result.pages || []).forEach((page) => {
      const details = node('details', { class: 'page' });
      details.append(
        node('summary', { text: `Page ${page.page} · ${page.chars} chars` }),
        node('pre', { text: page.text || '(no text on this page)' })
      );
      detailHost.append(details);
    });
  }

  function render() {
    renderList();
    renderDetail();
    const record = records.find((item) => item.id === selectedId);
    el('subtitle').textContent = record ? `Captured ${when(record.at)}` : 'Parsed locally';
  }

  async function checkHealth() {
    if (!settings) return;
    try {
      const response = await fetch(`${settings.backendUrl.replace(/\/+$/, '')}/health`, {
        cache: 'no-store'
      });
      const body = await response.json();
      healthPill.textContent = body.ok ? 'backend ready' : 'backend error';
      healthPill.className = body.ok ? 'pill ok' : 'pill bad';
    } catch {
      healthPill.textContent = 'backend offline';
      healthPill.className = 'pill bad';
      hint.textContent = `Start the local parser: uvicorn app:app --port 8000 (looked at ${settings.backendUrl}).`;
    }
  }

  async function load() {
    const response = await send({ type: 'GET_RECORDS' });
    records = (response && response.records) || [];
    settings = (response && response.settings) || settings;
    if (!selectedId && records.length) selectedId = records[0].id;
    render();
    checkHealth();
  }

  el('capture-tab').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return;
    if (!/\.pdf(\?|#|$)/i.test(tab.url)) {
      hint.textContent = 'The active tab is not a PDF. Open one in your app and it is captured automatically.';
      return;
    }
    hint.textContent = '';
    await send({ type: 'CAPTURE_URL', url: tab.url });
    await load();
  });

  el('refresh').addEventListener('click', load);

  el('clear').addEventListener('click', async () => {
    await send({ type: 'CLEAR_RECORDS' });
    selectedId = null;
    await load();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'RECORDS_UPDATED') load();
  });

  load();
})();

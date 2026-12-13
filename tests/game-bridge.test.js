'use strict';
/*
 * Student HTML5 player — postMessage bridge.
 *
 * The game runs in a sandboxed iframe without `allow-same-origin`, so the bridge
 * is the only channel it has. A message must come from that exact frame, carry
 * this attempt's nonce and belong to the documented type list; `game_ready`
 * updates the status badge and `game_completed` posts the result. R11 changed
 * the game document's CSP (configured origin instead of the request Host), so
 * this test pins the bridge behaviour it must not disturb.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');
const NONCE = 'nonce-bridge-1';
const ATTEMPT_ID = 'attempt-bridge-1';

function createHarness() {
  const created = [];
  const frames = [];
  const listeners = {};

  function fakeNode(tag, props) {
    const node = {
      tag: tag || 'div',
      props: props || {},
      children: [],
      textContent: props && props.text != null ? props.text : '',
      style: {},
      className: (props && props.class) || '',
      attrs: {},
      appendChild(child) {
        if (child) this.children.push(child);
        return child;
      },
      setAttribute(name, value) {
        this.attrs[name] = value;
      },
      getAttribute(name) {
        return this.attrs[name];
      }
    };
    if (tag === 'iframe') {
      node.contentWindow = { frame: frames.length + 1 };
      frames.push(node);
    }
    created.push(node);
    return node;
  }

  globalThis.CM = {
    dom: {
      h: (tag, props, ...children) => {
        const node = fakeNode(tag, props);
        children.flat().forEach((child) => node.appendChild(child));
        return node;
      },
      notice: (text, tone) => fakeNode('div', { text: text, tone: tone }),
      button: (text) => fakeNode('button', { text: text }),
      logo: () => fakeNode('img'),
      badge: (text, tone) => fakeNode('span', { text: text, class: 'badge badge-' + tone }),
      emptyState: () => fakeNode('div'),
      toast: () => {}
    },
    util: { faNum: (value) => String(value) },
    gameEngine: { resultModeLabel: (mode) => mode || 'server_verified' }
  };
  globalThis.window = globalThis;
  globalThis.addEventListener = (type, handler) => {
    (listeners[type] = listeners[type] || []).push(handler);
  };
  globalThis.removeEventListener = (type, handler) => {
    listeners[type] = (listeners[type] || []).filter((entry) => entry !== handler);
  };

  return { created, frames, listeners };
}

/** The player is an IIFE that registers on `CM`; each test needs a fresh copy. */
function loadPlayer() {
  const entry = require.resolve(path.join(root, 'src', 'ui', 'game-player.js'));
  delete require.cache[entry];
  require(entry);
}

function mountPlayer(harness) {
  const posts = [];
  const host = {
    tag: 'div',
    children: [],
    textContent: '',
    style: {},
    appendChild(child) {
      if (child) this.children.push(child);
      return child;
    },
    setAttribute() {}
  };
  const attempt = {
    id: ATTEMPT_ID,
    attemptNumber: 1,
    remainingSeconds: null,
    startedAt: '2026-12-13T10:00:00.000Z',
    game: { title: 'بازی آزمایشی', format: 'html5' },
    html5: { contentUrl: '/api/v1/game-content/token/index.html', nonce: NONCE, resultMode: 'self_reported' }
  };
  const client = {
    post: async (url, body) => {
      posts.push({ url, body });
      return { result: { ok: true, score: body && body.score, maxScore: body && body.maxScore } };
    }
  };
  globalThis.CM.gamePlayer.mount({ host, attempt, client, onExit() {}, onFinished() {} });
  return { host, posts };
}

function deliver(harness, frame, data, overrides) {
  const handler = (harness.listeners.message || [])[0];
  assert.ok(handler, 'the player must listen for postMessage');
  handler(Object.assign({ source: frame.contentWindow, data: data }, overrides || {}));
}

function badgeWithText(harness, text) {
  return harness.created.find((node) => node.props && node.props.text === text);
}

test('the sandboxed frame keeps its isolation attributes', () => {
  const harness = createHarness();
  loadPlayer();
  mountPlayer(harness);

  assert.equal(harness.frames.length, 1, 'exactly one game frame');
  const frame = harness.frames[0];
  const sandbox = frame.props.sandbox || '';
  assert.match(sandbox, /allow-scripts/, 'the game needs scripts');
  assert.equal(/allow-same-origin/.test(sandbox), false, 'the game must never share the app origin');
  assert.equal(/allow-top-navigation/.test(sandbox), false, 'the game must not navigate the page');
  assert.match(frame.props.src, /^\/api\/v1\/game-content\/token\/index\.html\?nonce=/, 'the frame loads the content URL');
});

test('game_ready from the frame updates the status, and foreign messages are ignored', () => {
  const harness = createHarness();
  loadPlayer();
  mountPlayer(harness);
  const frame = harness.frames[0];
  const badge = badgeWithText(harness, 'در حال بارگذاری…');
  assert.ok(badge, 'the status badge starts in its loading state');

  // A message from another window is dropped even with a correct payload.
  deliver(harness, frame, { channel: 'xdars-game', version: 1, type: 'game_ready', nonce: NONCE }, {
    source: { frame: 'someone-else' }
  });
  assert.equal(badge.textContent, 'در حال بارگذاری…');

  // A wrong nonce is dropped.
  deliver(harness, frame, { channel: 'xdars-game', version: 1, type: 'game_ready', nonce: 'other' });
  assert.equal(badge.textContent, 'در حال بارگذاری…');

  // The real thing is accepted.
  deliver(harness, frame, { channel: 'xdars-game', version: 1, type: 'game_ready', nonce: NONCE });
  assert.equal(badge.textContent, 'بازی آماده است');
  assert.equal(badge.className, 'badge badge-green');
});

test('game_completed posts the result to the server and closes the frame', async () => {
  const harness = createHarness();
  loadPlayer();
  const { posts } = mountPlayer(harness);
  const frame = harness.frames[0];

  // A forged nonce must not submit anything.
  deliver(harness, frame, {
    channel: 'xdars-game', version: 1, type: 'game_completed', nonce: 'forged', payload: { score: 100 }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.length, 0, 'a message without this attempt nonce must be ignored');

  deliver(harness, frame, {
    channel: 'xdars-game',
    version: 1,
    type: 'game_completed',
    nonce: NONCE,
    attemptId: ATTEMPT_ID,
    payload: { score: 7, maxScore: 10, summary: 'پایان' }
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(posts.length, 1, 'the completion is submitted once');
  assert.equal(posts[0].url, '/student/game-attempts/' + ATTEMPT_ID + '/result');
  assert.equal(posts[0].body.type, 'game_completed');
  assert.equal(posts[0].body.nonce, NONCE);
  assert.equal(posts[0].body.score, 7);
  assert.equal(posts[0].body.maxScore, 10);
  assert.equal(frame.style.display, 'none', 'the finished frame is hidden and only blanked when the student leaves');
});

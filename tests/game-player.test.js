'use strict';
/*
 * Student HTML5 player regression: the player must render for an uploaded
 * HTML5 attempt. It previously referenced the game engine as a bare `G`
 * without ever defining it, so `mount()` threw a ReferenceError and the
 * student saw an empty screen after "Continue game".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');

function fakeNode(tag, props) {
  return {
    tag: tag || 'div',
    props: props || {},
    children: [],
    textContent: '',
    style: {},
    appendChild(child) {
      if (child) this.children.push(child);
      return child;
    },
    setAttribute() {}
  };
}

test('an html5 attempt renders the player instead of throwing', () => {
  globalThis.CM = {
    dom: {
      h: (tag, props, ...children) => {
        const node = fakeNode(tag, props);
        children.flat().forEach((child) => node.appendChild(child));
        return node;
      },
      notice: (text) => fakeNode('div', { text }),
      button: (text) => fakeNode('button', { text }),
      logo: () => fakeNode('img')
    },
    util: { faNum: (value) => String(value) },
    gameEngine: { resultModeLabel: (mode) => mode || 'server_verified' }
  };
  globalThis.addEventListener = () => {};
  globalThis.window = globalThis;

  require(path.join(root, 'src', 'ui', 'game-player.js'));

  const host = fakeNode('div');
  const attempt = {
    id: 'attempt-1',
    attemptNumber: 1,
    remainingSeconds: null,
    game: { title: 'بازی آزمایشی', format: 'html5' },
    html5: { contentUrl: '/api/v1/game-content/token/index.html', nonce: 'nonce-1', resultMode: 'none' }
  };

  assert.doesNotThrow(() => {
    globalThis.CM.gamePlayer.mount({ host, attempt, client: {}, onExit() {}, onFinished() {} });
  });
  assert.ok(host.children.length > 0, 'the player must append its shell to the host');
});

/**
 * The load harness' HTTP client: one cookie jar, JSON bodies, CSRF from the
 * readable `cmec_csrf` cookie.
 *
 * Two entry points, because two callers need different things:
 *   - `call` throws on any non-2xx, so no seeder route can silently answer
 *     nothing (the seeder's fail-closed reads depend on that);
 *   - `request` returns the raw answer, for the two places that have to read a
 *     status rather than fail on it: teacher sign-in and account bootstrap.
 *
 * ## Destination pinning
 *
 * A local target is a loopback *address literal* (`guard.isLocalHost`), so a
 * plain request already names this machine and no resolver is consulted: there
 * is no name whose answer could change after approval, and no pin is needed.
 *
 * A remote target is only reachable through an approved staging entry, and the
 * proof of that entry (`staging-proof.mjs`) yields one address. `pin` carries it
 * here, and then **every** request of the run resolves the host to that address
 * and nothing else: the resolver is replaced, so no DNS answer, no search domain
 * and no cache can move the traffic after the proof. TLS is untouched — the
 * request is still made for the URL's hostname, so SNI and certificate/hostname
 * verification apply to the name the entry authorizes, and the pinned address
 * only decides where the socket connects.
 *
 * Redirects are never followed, in either mode: `fetch` runs with
 * `redirect: 'error'`, and the pinned transport refuses a 3xx instead of reading
 * its `Location`. A redirect would otherwise move the run to a destination the
 * guard never authorized.
 *
 * Node-only (global fetch, node:http, node:https): imported by seed.mjs and
 * bootstrap-teacher.mjs.
 */
import http from 'node:http';
import https from 'node:https';
import { TargetRefused } from './guard.js';

export const REQUEST_TIMEOUT_MS = 30000;

/**
 * A resolver that answers with exactly one address.
 *
 * Node calls a `lookup` implementation as `(hostname, options, callback)`, and
 * with `all: true` it expects an array. Both shapes are answered, and the
 * hostname is ignored on purpose: the address was proven before this transport
 * was built, so re-reading DNS here would be exactly the gap this closes.
 */
export function pinnedLookup(address) {
  const pin = String(address == null ? '' : address);
  const family = pin.indexOf(':') === -1 ? 4 : 6;
  return function lookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : options || {};
    const done = typeof options === 'function' ? options : callback;
    if (opts.all) done(null, [{ address: pin, family: family }]);
    else done(null, pin, family);
  };
}

/** One request over a pinned resolver, refusing a redirect instead of following it. */
function pinnedRequest(url, options) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      settle(value);
    };

    let request;
    try {
      request = transport.request(
        url,
        {
          method: options.method,
          headers: options.headers,
          // The only effect of the pin: the name is resolved to the address the
          // proof accepted. SNI and certificate verification still use
          // `url.hostname`, because nothing here overrides `servername` or
          // `rejectUnauthorized`.
          lookup: pinnedLookup(options.pin),
          timeout: options.timeoutMs
        },
        (response) => {
          const status = Number(response.statusCode);
          if (status >= 300 && status < 400) {
            response.resume();
            finish(
              reject,
              new TargetRefused(
                `refusing ${url.host}: it answered ${status} to ${options.method} ${url.pathname}, and a redirect could ` +
                  'carry the run to a destination the guard never authorized. Redirects are never followed.'
              )
            );
            return;
          }
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            finish(resolve, {
              status: status,
              setCookies: Array.isArray(response.headers['set-cookie']) ? response.headers['set-cookie'] : [],
              text: Buffer.concat(chunks).toString('utf8')
            })
          );
        }
      );
    } catch (error) {
      finish(reject, error);
      return;
    }
    request.on('timeout', () => request.destroy(new Error(`no answer within ${options.timeoutMs} ms`)));
    request.on('error', (error) => finish(reject, error));
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

/** A client bound to one API root, one session cookie jar and one destination pin. */
export function createClient(base, options) {
  const settings = options || {};
  const pin = settings.pin == null ? '' : String(settings.pin);
  const useJar = settings.jar !== false;
  const timeoutMs = settings.timeoutMs || REQUEST_TIMEOUT_MS;
  const jar = new Map();

  async function send(method, route, body) {
    const headers = { 'content-type': 'application/json' };
    if (useJar) {
      const cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
      const csrf = jar.get('cmec_csrf') || '';
      if (cookie) headers.cookie = cookie;
      if (csrf) headers['x-csrf-token'] = csrf;
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);

    if (pin) {
      return pinnedRequest(new URL(base + route), { method: method, headers: headers, body: payload, pin: pin, timeoutMs: timeoutMs });
    }

    const res = await fetch(base + route, {
      method: method,
      headers: headers,
      body: payload,
      // Never follow a redirect: the destination was authorized, not whatever a
      // response points at.
      redirect: 'error'
    });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    return { status: res.status, setCookies: setCookies, text: await res.text() };
  }

  async function request(method, route, body) {
    const answer = await send(method, route, body);
    if (useJar) {
      for (const entry of answer.setCookies) {
        const [pair] = entry.split(';');
        const at = pair.indexOf('=');
        if (at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
    }
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, text: answer.text };
  }

  /**
   * The parsed body of a 2xx answer; any other status throws with the route.
   * A 2xx whose body is not JSON also throws: a body the client can not read is
   * never read as `null` (an empty list, an absent workspace).
   */
  async function call(method, route, body) {
    const res = await request(method, route, body);
    if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${res.text.slice(0, 300)}`);
    return res.text ? JSON.parse(res.text) : null;
  }

  return { request, call, pinned: Boolean(pin) };
}

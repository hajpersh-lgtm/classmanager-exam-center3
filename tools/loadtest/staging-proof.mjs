/**
 * Node-side identity proof for an approved remote (staging) target.
 *
 * `guard.resolveTarget` proves what the operator typed: an exact host, scheme and
 * port from the committed `STAGING_TARGETS` list. This module proves what the run
 * actually reached: one request is sent to the target's API root and the socket's
 * peer address has to be the one address the entry commits
 * (`guard.verifyStagingIdentity`). No address, a different address, a redirect or
 * no answer at all stops the run before any load is generated.
 *
 * Fail-closed by construction:
 *   - a local target needs no proof and sends no probe request;
 *   - a redirect is refused instead of followed, because the load would otherwise
 *     land somewhere the guard never checked;
 *   - a network failure is a refusal, never a reason to carry on;
 *   - the address that answered becomes the run's pin, so every later request is
 *     addressed to it instead of being resolved again — a DNS answer that changes
 *     between the proof and the load moves nothing.
 *
 * Node-only (node:http / node:https): imported by seed.mjs and
 * bootstrap-teacher.mjs. k6 cannot import it, so the k6 script performs the same
 * proof with its own transport and the same shared decision.
 */
import http from 'node:http';
import https from 'node:https';
import { TargetRefused, committedAddress, connectionPin } from './guard.js';

export const PROBE_TIMEOUT_MS = 5000;

/**
 * The peer address of one request to `base`, or a fail-closed refusal.
 *
 * @param {string} base  the API root (`http(s)://host[:port]/path`)
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<string>} the address the connection reached
 */
export function probePeerAddress(base, options) {
  const timeoutMs = (options && options.timeoutMs) || PROBE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(base);
    } catch (error) {
      reject(new TargetRefused(`could not prove the identity of "${base}": not a parsable URL`));
      return;
    }
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      settle(value);
    };

    let request;
    try {
      request = transport.get(url, { timeout: timeoutMs }, (response) => {
        const address = response.socket && response.socket.remoteAddress;
        response.resume();
        if (response.statusCode >= 300 && response.statusCode < 400) {
          finish(
            reject,
            new TargetRefused(
              `refusing ${url.host}: it answered ${response.statusCode} instead of answering its API root, so a redirect ` +
                'could carry the load to a host the guard never checked. The run stops before any load.'
            )
          );
          return;
        }
        finish(resolve, address);
      });
    } catch (error) {
      finish(reject, new TargetRefused(`could not prove the identity of ${url.host}: ${error.message}. The run stops before any load.`));
      return;
    }
    request.on('timeout', () => request.destroy(new Error(`no answer within ${timeoutMs} ms`)));
    request.on('error', (error) =>
      finish(reject, new TargetRefused(`could not prove the identity of ${url.host}: ${error.message}. The run stops before any load.`))
    );
  });
}

/**
 * Proves that `target` is the environment its committed entry describes, and
 * returns the address every later request has to connect to.
 *
 * A local target passes without a request and returns `null` (loopback needs no
 * pin). A remote one must answer from the entry's single committed address, and
 * that address becomes the run's pin, so the proof is not a one-off check that
 * later requests can walk away from — see `client.js`, which resolves the host to
 * that address for every request, and k6, which pins it with `hosts`.
 *
 * @param {object} target  a target returned by `guard.resolveTarget`
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<string|null>} the pinned address, or null for a local target
 */
export async function proveStagingIdentity(target, options) {
  if (!target || target.remote !== true) return connectionPin(target, null);
  // Refuse an entry k6 could not honour before spending the probe: the pin k6
  // fixes in its init context has to be the only address this proof accepts, so a
  // multi-address entry is refused without sending anything.
  committedAddress(target.staging);
  const address = await probePeerAddress(target.base, options);
  return connectionPin(target, address);
}

/**
 * Node-side identity proof for an approved remote (staging) target.
 *
 * `guard.resolveTarget` proves what the operator typed: an exact host, scheme and
 * port from the committed `STAGING_TARGETS` list. This module proves what the run
 * actually reached: one request is sent to the target's API root and the socket's
 * peer address has to be one of the addresses the entry commits
 * (`guard.verifyStagingIdentity`). No address, a different address, a redirect or
 * no answer at all stops the run before any load is generated.
 *
 * Fail-closed by construction:
 *   - a local target needs no proof and sends no probe request;
 *   - a redirect is refused instead of followed, because the load would otherwise
 *     land somewhere the guard never checked;
 *   - a network failure is a refusal, never a reason to carry on.
 *
 * Node-only (node:http / node:https): imported by seed.mjs and
 * bootstrap-teacher.mjs. k6 cannot import it, so the k6 script performs the same
 * proof with its own transport and the same shared decision.
 */
import http from 'node:http';
import https from 'node:https';
import { TargetRefused, verifyStagingIdentity } from './guard.js';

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
 * Proves that `target` is the environment its committed entry describes. A local
 * target passes without a request; a remote one must answer from a committed
 * address or this throws.
 *
 * @param {object} target  a target returned by `guard.resolveTarget`
 * @param {{timeoutMs?: number}} [options]
 */
export async function proveStagingIdentity(target, options) {
  if (!target || target.remote !== true) return verifyStagingIdentity(target, null);
  const address = await probePeerAddress(target.base, options);
  return verifyStagingIdentity(target, address);
}

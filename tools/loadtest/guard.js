/**
 * Target guard for the Xdars load harness and seeder.
 *
 * One rule set, imported by both runtimes: k6 (goja) at the init context and
 * Node for the seeder and the unit tests. It therefore uses no Node API and no
 * k6 API — only plain ECMAScript — and it never performs I/O itself.
 *
 * The guard is the reason a mistaken environment variable can never turn into
 * traffic against the production site:
 *
 *   - the production zone (`xdars.ir` and every subdomain, including
 *     `exam.xdars.ir`) is refused unconditionally, before any confirmation flag
 *     is even read, so no variable can open it;
 *   - a remote host needs three independent, explicit confirmations at once:
 *     `LOADTEST_ENV=staging`, `ALLOW_REMOTE=1` and
 *     `CONFIRM_REMOTE_TARGET=<exact hostname>`;
 *   - `LOADTEST_ENV` may only be `local` or `staging` — `production` is refused;
 *   - "local" is a closed list: the loopback addresses plus the documented
 *     compose service names. An unknown single-label name is remote;
 *   - a missing or unparsable `BASE` never falls back to "carry on"; the guard
 *     throws and the caller stops before its first request.
 */

/** The production zone: blocked with every subdomain, unconditionally. */
export const PRODUCTION_ZONE = 'xdars.ir';

/** Named production hosts, listed so the refusal message is explicit. */
export const PRODUCTION_HOSTS = Object.freeze(['exam.xdars.ir', 'xdars.ir', 'www.xdars.ir']);

export const DEFAULT_BASE = 'http://localhost:4100/api/v1';
export const LOCAL_ENV = 'local';
export const STAGING_ENV = 'staging';

/**
 * The only loopback literals treated as local. `0.0.0.0` is included because a
 * dev server binds it and a client on the same host can connect to it.
 */
export const LOOPBACK_HOSTS = Object.freeze(['localhost', '::1', '0.0.0.0']);

/**
 * The only single-label names treated as local: the compose service names the
 * harness is documented to run against. Every other single-label name — a
 * container on another network, a hostname someone typed — is remote and needs
 * the three staging confirmations. A name being short is not evidence that it
 * points at this machine.
 */
export const LOCAL_SERVICE_HOSTS = Object.freeze(['api', 'api-r12']);

export class TargetRefused extends Error {
  constructor(message) {
    super(message);
    this.name = 'TargetRefused';
  }
}

/** Lower-case, no brackets, no trailing dot: `EXAM.Xdars.IR.` -> `exam.xdars.ir`. */
export function normalizeHost(raw) {
  let host = String(raw == null ? '' : raw).trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

/**
 * The whole production zone is refused, not just the hostnames we know today:
 * a subdomain created later (an app, an admin panel, a staging site parked in
 * the production zone) is still production traffic.
 */
export function isProductionHost(host) {
  const name = normalizeHost(host);
  if (!name) return false;
  return name === PRODUCTION_ZONE || name.endsWith('.' + PRODUCTION_ZONE);
}

/** A syntactically valid IPv4 loopback: `127.` and four real octets. */
function isLoopbackIPv4(name) {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (!match) return false;
  return match.slice(1).every((octet) => Number(octet) <= 255);
}

/**
 * A local target is a loopback address or one of the explicitly allowed local
 * service names (`api`, `api-r12`). It is a closed list on purpose: treating
 * every single-label name as local meant an unknown short hostname skipped the
 * staging confirmations entirely, so a typo or a hostile DNS search domain could
 * turn a "local" run into traffic against a remote machine.
 */
export function isLocalHost(host) {
  const name = normalizeHost(host);
  if (!name) return false;
  if (LOOPBACK_HOSTS.indexOf(name) !== -1) return true;
  if (isLoopbackIPv4(name)) return true;
  return LOCAL_SERVICE_HOSTS.indexOf(name) !== -1;
}

/**
 * Minimal absolute-URL parser: scheme, authority and path only. It exists so the
 * guard behaves identically in k6 and Node without depending on a `URL` global,
 * and so a URL that is not a plain http(s) address is refused instead of being
 * passed to the HTTP client as-is.
 */
export function parseTarget(raw) {
  const text = String(raw == null ? '' : raw).trim();
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(text);
  if (!match) throw new TargetRefused(`BASE is not an absolute URL: "${text}"`);
  const scheme = match[1].toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new TargetRefused(`BASE must be http or https, got "${scheme}"`);
  }
  const authority = match[2];
  if (!authority) throw new TargetRefused(`BASE has no host: "${text}"`);
  if (authority.indexOf('@') !== -1) {
    throw new TargetRefused('BASE must not carry credentials; pass them through the API, not the URL');
  }
  let host = authority;
  let port = '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end === -1) throw new TargetRefused(`BASE has a malformed IPv6 host: "${text}"`);
    host = authority.slice(0, end + 1);
    const rest = authority.slice(end + 1);
    if (rest.startsWith(':')) port = rest.slice(1);
  } else if (authority.indexOf(':') !== -1) {
    const at = authority.lastIndexOf(':');
    host = authority.slice(0, at);
    port = authority.slice(at + 1);
  }
  if (port) {
    if (!/^\d{1,5}$/.test(port)) throw new TargetRefused(`BASE has a malformed port: "${text}"`);
    const portNumber = Number(port);
    if (portNumber < 1 || portNumber > 65535) {
      throw new TargetRefused(`BASE port must be between 1 and 65535, got "${port}": "${text}"`);
    }
  }
  const normalized = normalizeHost(host);
  if (!normalized) throw new TargetRefused(`BASE has no host: "${text}"`);
  // A host that is not a hostname, an IPv4 literal or an IPv6 literal in
  // brackets is malformed. Refusing it here keeps a stray character from
  // reaching the HTTP client, where the platform's own resolution rules decide
  // what it means.
  if (host.startsWith('[')) {
    if (!/^\[[0-9a-f:.]+\]$/i.test(host)) throw new TargetRefused(`BASE has a malformed IPv6 host: "${text}"`);
  } else if (!/^[a-z0-9._-]+$/i.test(normalized)) {
    throw new TargetRefused(`BASE has a malformed host: "${text}"`);
  }
  return { scheme: scheme, host: normalized, port: port, path: match[3] || '' };
}

/**
 * Resolves and authorizes `BASE`. Throws `TargetRefused` for anything that is
 * not a local target or a fully confirmed staging target — the caller must let
 * the throw stop it before its first HTTP request.
 */
export function resolveTarget(env) {
  const source = env || {};
  const raw = String(source.BASE == null ? '' : source.BASE).trim() || DEFAULT_BASE;
  const parsed = parseTarget(raw);

  const environment = String(source.LOADTEST_ENV == null ? '' : source.LOADTEST_ENV).trim().toLowerCase() || LOCAL_ENV;
  if (environment !== LOCAL_ENV && environment !== STAGING_ENV) {
    throw new TargetRefused(
      `LOADTEST_ENV must be "${LOCAL_ENV}" or "${STAGING_ENV}", got "${environment}" — production is never a load-test target`
    );
  }

  // Checked before any confirmation flag: this refusal has no opt-out.
  if (isProductionHost(parsed.host)) {
    throw new TargetRefused(
      `refusing ${parsed.host}: the production zone ${PRODUCTION_ZONE} (including ${PRODUCTION_HOSTS.join(', ')}) is blocked for load testing and no environment variable can allow it`
    );
  }

  if (isLocalHost(parsed.host)) {
    return { base: raw, host: parsed.host, port: parsed.port, environment: environment, remote: false };
  }

  const missing = [];
  if (environment !== STAGING_ENV) missing.push('LOADTEST_ENV=staging');
  if (String(source.ALLOW_REMOTE == null ? '' : source.ALLOW_REMOTE).trim() !== '1') missing.push('ALLOW_REMOTE=1');
  const confirm = String(source.CONFIRM_REMOTE_TARGET == null ? '' : source.CONFIRM_REMOTE_TARGET).trim().toLowerCase();
  if (confirm !== parsed.host) missing.push(`CONFIRM_REMOTE_TARGET=${parsed.host}`);
  if (missing.length) {
    throw new TargetRefused(
      `refusing remote target ${parsed.host}: needs ${missing.join(', ')} — a remote load test runs only against a disposable staging environment`
    );
  }
  return { base: raw, host: parsed.host, port: parsed.port, environment: environment, remote: true };
}

/** One log line describing the authorized target, with no secret in it. */
export function describeTarget(target) {
  return `${target.base} (${target.environment}, ${target.remote ? 'remote' : 'local'})`;
}

/**
 * Reset/cleanup gate. Deletion is allowed only when the operator states the
 * intent twice — `RESET=1` asks for it and `CONFIRM_RESET=1` confirms it — and
 * the target itself already passed `resolveTarget`, so production is out of
 * reach before this is asked.
 */
export function assertDestructiveAllowed(target, env) {
  const source = env || {};
  if (!target || typeof target.remote !== 'boolean') {
    throw new TargetRefused('reset/cleanup needs a target that passed resolveTarget');
  }
  if (isProductionHost(target.host)) {
    throw new TargetRefused(`refusing reset/cleanup on ${target.host}: the production zone is never writable`);
  }
  if (String(source.CONFIRM_RESET == null ? '' : source.CONFIRM_RESET).trim() !== '1') {
    throw new TargetRefused(
      `refusing reset/cleanup on ${target.host}: set CONFIRM_RESET=1 together with RESET=1 — only a disposable test database may be cleared`
    );
  }
}

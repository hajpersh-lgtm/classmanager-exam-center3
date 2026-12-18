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
 *     `exam.xdars.ir`) is refused unconditionally, before any policy or flag is
 *     even read, so nothing can open it;
 *   - a remote host is authorized **only** by an entry in `STAGING_TARGETS`, the
 *     committed list below. An entry names the exact host, scheme, port and the
 *     addresses that environment answers from. No environment variable can add,
 *     widen or confirm one: `LOADTEST_ENV`, `ALLOW_REMOTE` and
 *     `CONFIRM_REMOTE_TARGET` authorize nothing, and a direct IP or an alias of
 *     a staging name is not the environment the entry describes;
 *   - the identity of an authorized remote target is proven at runtime, not
 *     assumed: an entry commits exactly one address, and `verifyStagingIdentity`
 *     requires the connection to have answered from it. No peer address, or a
 *     different one, stops the run before any load. One address rather than a
 *     list of acceptable ones, because k6 fixes its connection pin in the init
 *     context, before `setup` can observe the probe's peer — see
 *     `committedAddress`;
 *   - `LOADTEST_ENV` may only be `local` or `staging` — `production` is refused;
 *   - "local" means a loopback *address literal* and nothing else: `127.0.0.0/8`
 *     or `::1`. A *name* is never local — not `localhost`, not a compose service
 *     name, not a name that used to be on an allowlist — because a name's answer
 *     comes from a resolver the guard does not control. `localhost`, `0.0.0.0`
 *     and `::` are refused with an explicit message naming the loopback literal
 *     to use, and `api`/`api-r12` likewise;
 *   - a local run resolves nothing: the guard hands both runtimes one loopback
 *     literal, so no DNS answer can move a local request after approval;
 *   - a missing or unparsable `BASE` never falls back to "carry on"; the guard
 *     throws and the caller stops before its first request.
 */

/** The production zone: blocked with every subdomain, unconditionally. */
export const PRODUCTION_ZONE = 'xdars.ir';

/** Named production hosts, listed so the refusal message is explicit. */
export const PRODUCTION_HOSTS = Object.freeze(['exam.xdars.ir', 'xdars.ir', 'www.xdars.ir']);

export const DEFAULT_BASE = 'http://127.0.0.1:4100/api/v1';
export const LOCAL_ENV = 'local';
export const STAGING_ENV = 'staging';

/**
 * Things that look local and are not a destination the guard can approve.
 *
 *   - `0.0.0.0` (and IPv6 `::`) is the *unspecified* address: a bind address for
 *     a listener, not an address a client can prove it reached. A connection to
 *     it lands on the local stack on Linux and is refused on other stacks, and
 *     either way it names no interface.
 *   - `localhost` is a *name*. Its answer comes from `/etc/hosts`, the resolver
 *     and the stack's address preference (`127.0.0.1` or `::1`), so accepting it
 *     would reintroduce exactly the assumption the local-alias finding removed.
 *
 * Both are refused with a message naming the loopback literal to use instead.
 * The only local targets are the loopback literals themselves.
 */
export const NON_LOCAL_DESTINATIONS = Object.freeze(['localhost', '0.0.0.0', '::']);

/**
 * Names that were once treated as local because they are compose service names.
 *
 * They are **not** local and never will be again: a service name says nothing
 * about the address the connection really reaches — a container on another
 * network, a same-named service in another compose project, or a DNS search
 * domain can all answer to `api`. The list is kept only so the refusal names the
 * problem and the fix instead of reporting a generic remote refusal.
 */
export const RETIRED_LOCAL_ALIASES = Object.freeze(['api', 'api-r12']);

/**
 * The approved staging targets: the only remote destinations a load test may
 * ever use. This list is committed, reviewed and the whole policy — there is no
 * environment variable, flag or header that can add an entry at run time.
 *
 * An entry is the complete identity of one disposable environment:
 *
 *   {
 *     host: 'staging.example.net',   // exactly BASE's host, no wildcard
 *     scheme: 'https',               // http or https, exactly
 *     port: '443',                   // the effective port, explicitly
 *     addresses: ['203.0.113.10'],   // exactly one: the only address it may answer from
 *     note: 'R12 disposable staging VPS, owner-approved'
 *   }
 *
 * `addresses` is what makes the entry a proof rather than a name: it holds
 * exactly one address, at run time the connection must answer from it
 * (`verifyStagingIdentity`), and every later request is pinned to it
 * (`connectionPin` in Node, `hosts` in k6), so a DNS alias, a proxy, a renamed
 * host or a DNS answer that changes after the proof is refused. An entry whose
 * host is inside the production zone is rejected outright, so a mistaken commit
 * cannot authorize production either.
 *
 * **The list is empty on purpose.** No staging environment exists (see
 * docs/R12-LOAD-TESTING-PLAN.md, blocker 6), so no remote target is authorized
 * today: every non-local BASE is refused before the first request. Adding a real
 * staging environment is an owner decision that lands as a reviewed commit here.
 */
export const STAGING_TARGETS = Object.freeze([]);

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
 * A local target is a loopback *address literal*, never a name and never the
 * unspecified address. There is no allowlist of hostnames: `api` and `api-r12`
 * were on one, and a name on an allowlist is a claim about the operator's
 * intent, not about the address the socket reaches. `localhost` is a name too,
 * and `0.0.0.0`/`::` are bind addresses — see `NON_LOCAL_DESTINATIONS`.
 *
 * Because the approved local target is an address literal, no runtime resolves
 * anything for it: Node's client connects to the literal, and k6 receives the
 * same literal as `BASE`. There is no name whose answer could change after
 * approval.
 */
export function isLocalHost(host) {
  return isLoopbackAddress(host);
}

/** True only for an address that really is loopback: `127.0.0.0/8` or `::1`. */
export function isLoopbackAddress(raw) {
  const address = normalizeAddress(raw);
  if (!address) return false;
  if (address === '::1') return true;
  return isLoopbackIPv4(address);
}

function isIPv4(name) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(name) && name.split('.').every((octet) => Number(octet) <= 255);
}

function isIPv6(name) {
  return name.indexOf(':') !== -1 && /^[0-9a-f:]+$/i.test(name);
}

/**
 * A comparable IP literal: lower case, no brackets, no zone id, and an
 * IPv4-mapped IPv6 address (`::ffff:1.2.3.4`, what a dual-stack socket reports)
 * reduced to its IPv4 form. Anything that is not an IP literal returns '' so the
 * caller refuses instead of comparing two strings that only look alike.
 */
export function normalizeAddress(raw) {
  let value = String(raw == null ? '' : raw).trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);
  if (value.startsWith('::ffff:') && isIPv4(value.slice(7))) return value.slice(7);
  if (isIPv4(value) || isIPv6(value)) return value;
  return '';
}

/**
 * The single address an approved entry commits, or a refusal.
 *
 * One address, not a list of acceptable ones, because of how k6 works: it reads
 * `options.hosts` in the init context, before `setup` runs and therefore before
 * any probe can report which address it reached. A k6 run can only be pinned to a
 * value chosen before the proof. If an entry committed several addresses, the
 * probe could answer from one of them, pass the identity check, and the VUs would
 * then be pinned to another — a proof about a server the load never contacts.
 *
 * Requiring exactly one address makes the set of acceptable probe answers and the
 * pinned address the same value by construction, in both runtimes. Node could pin
 * the proven address of a multi-address entry, but the policy is shared, committed
 * and reviewed once: a policy k6 cannot honour is refused for both runtimes
 * instead of letting them drift apart.
 *
 * @param {object} entry  one entry of the approved staging policy
 * @returns {string} the committed address, normalized
 */
export function committedAddress(entry) {
  const host = entry && entry.host ? normalizeHost(entry.host) : 'unknown';
  if (!entry || !Array.isArray(entry.addresses) || entry.addresses.length === 0) {
    throw new TargetRefused(`the approved staging entry ${host} commits no address, so its identity could never be proven`);
  }
  if (entry.addresses.length > 1) {
    throw new TargetRefused(
      `the approved staging entry ${host} commits ${entry.addresses.length} addresses (${entry.addresses.join(', ')}). ` +
        'k6 fixes its connection pin before it can observe which address its identity probe reached, so a multi-address ' +
        'entry could be proven against one address and then send the load to another. Exactly one address per entry is ' +
        'accepted, so this entry is refused'
    );
  }
  const address = normalizeAddress(entry.addresses[0]);
  if (!address) {
    throw new TargetRefused(
      `the approved staging entry ${host} lists "${entry.addresses[0]}", which is not an IP literal, so this entry is refused`
    );
  }
  return address;
}

/**
 * Rejects a policy that could authorize something it must not: an entry in the
 * production zone, an entry that does not commit exactly one address (a name
 * alone is not a proof, and a list cannot be reconciled with k6's pin), a
 * malformed scheme/port, or two entries for one host and port (an ambiguous
 * answer is not an auditable one).
 */
export function validateStagingPolicy(policy) {
  if (!Array.isArray(policy)) {
    throw new TargetRefused('the approved staging policy is not a list; no remote target can be authorized from it');
  }
  const seen = new Set();
  for (const entry of policy) {
    if (!entry || typeof entry !== 'object') {
      throw new TargetRefused('an approved staging entry is not an object; the policy is refused');
    }
    const host = normalizeHost(entry.host);
    if (!host) throw new TargetRefused('an approved staging entry has no host; the policy is refused');
    // Exact, literal host only: a wildcard or a pattern would authorize a name
    // the reviewer never read.
    if (!isIPv4(host) && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) {
      throw new TargetRefused(`the approved staging entry host "${host}" is not an exact hostname; the policy is refused`);
    }
    if (isProductionHost(host)) {
      throw new TargetRefused(
        `the approved staging list names ${host}, which is inside the production zone ${PRODUCTION_ZONE}. ` +
          'Production is never a load-test target, so the policy is refused rather than trusted.'
      );
    }
    if (entry.scheme !== 'http' && entry.scheme !== 'https') {
      throw new TargetRefused(`the approved staging entry ${host} has no valid scheme; the policy is refused`);
    }
    const port = String(entry.port == null ? '' : entry.port).trim();
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      throw new TargetRefused(`the approved staging entry ${host} has no explicit valid port; the policy is refused`);
    }
    // Exactly one address, and it has to be an IP literal. A multi-address entry
    // is refused here, before any target can be authorized from it, so neither
    // runtime can start a run whose pin is chosen independently of its proof.
    committedAddress(entry);
    const key = `${host}:${port}`;
    if (seen.has(key)) {
      throw new TargetRefused(`the approved staging list has two entries for ${key}; an ambiguous policy is refused`);
    }
    seen.add(key);
  }
  return policy;
}

/** The effective port of a parsed BASE: an absent one is the scheme default. */
export function effectivePort(parsed) {
  return parsed.port || (parsed.scheme === 'https' ? '443' : '80');
}

/** The approved entry for a parsed BASE, or null. Exact host, scheme and port. */
export function findStagingTarget(parsed, policy) {
  const list = Array.isArray(policy) ? policy : STAGING_TARGETS;
  const port = effectivePort(parsed);
  for (const entry of list) {
    if (normalizeHost(entry.host) !== parsed.host) continue;
    if (entry.scheme !== parsed.scheme) continue;
    if (String(entry.port).trim() !== port) continue;
    return entry;
  }
  return null;
}

/**
 * Fail-closed identity proof for an authorized remote target.
 *
 * The entry's host, scheme and port were checked against BASE already; that only
 * proves what the operator typed. This proves what the run actually reached: the
 * connection must have answered from the single address the entry commits. No
 * observed address, or a different one, stops the run — there is no "assume it
 * is staging" path, and a local target needs no proof because there is no remote
 * environment to identify.
 *
 * @param {object} target  a target returned by `resolveTarget`
 * @param {string} peerAddress  the address the connection really reached
 */
export function verifyStagingIdentity(target, peerAddress) {
  if (!target || typeof target.remote !== 'boolean') {
    throw new TargetRefused('identity verification needs a target that passed resolveTarget');
  }
  if (!target.remote) return target;
  // The one address the entry commits. A missing, malformed or multi-address
  // entry throws here: there is no "first address will do" fallback, because the
  // pin k6 already fixed has to be the only answer this check accepts.
  const allowed = committedAddress(target.staging);
  const peer = normalizeAddress(peerAddress);
  if (!peer) {
    throw new TargetRefused(
      `could not prove the identity of ${target.host}: no peer address was observed. The run stops before any load — ` +
        `the environment has to answer from ${allowed}.`
    );
  }
  if (peer !== allowed) {
    throw new TargetRefused(
      `refusing ${target.host}: it answered from ${peer}, but its approved staging address is ${allowed}. ` +
        'An alias, a proxy or a DNS change that points a staging name at another server is not that environment, so the ' +
        'run stops before any load.'
    );
  }
  return target;
}

/**
 * The single address every later request of an authorized remote run must
 * connect to, or `null` for a local target.
 *
 * A local target needs no pin because it is a loopback *address literal*: there
 * is no name, so neither runtime resolves anything and no DNS answer can move
 * it. A hand-built "local" target that carries a name is refused here, so the
 * local path can never be approved for something that would be resolved.
 *
 * This is what closes the gap between "the target proved its identity once" and
 * "the run kept talking to it": the proof is only meaningful if the connection
 * cannot be re-resolved afterwards. Both runtimes use the value — Node as a
 * fixed resolver for every request (`client.js`), k6 as its `hosts` pin — so a
 * DNS answer that changes after the proof moves nothing.
 */
export function connectionPin(target, peerAddress) {
  const verified = verifyStagingIdentity(target, peerAddress);
  if (!verified.remote) {
    if (!isLoopbackAddress(verified.host)) {
      throw new TargetRefused(`could not approve ${verified.host}: a local target must be a loopback address literal`);
    }
    return null;
  }
  // The proof above accepted the committed address and nothing else, so the pin
  // is read from the entry rather than from the probe: one value, and it is the
  // same value k6 fixed in its init context (`stagingHostsPin`).
  return committedAddress(verified.staging);
}

/**
 * The k6 `hosts` pin for an authorized remote target: k6 connects to the
 * committed address instead of resolving the name, so no DNS answer can move the
 * traffic after the proof. Local targets are not pinned.
 *
 * The pin is the entry's single committed address, never "the first of several":
 * an entry that commits more than one is refused by `committedAddress`, so this
 * value can not differ from the only address `verifyStagingIdentity` accepts.
 */
export function stagingHostsPin(target) {
  if (!target || target.remote !== true) return {};
  const hosts = {};
  hosts[target.host] = committedAddress(target.staging);
  return hosts;
}

/**
 * The pin a k6 run may use, checked against the address its identity probe
 * actually reached.
 *
 * k6 chooses `options.hosts` in the init context, before `setup` can send the
 * probe, so the pin is fixed before the proof exists. This function is the bridge
 * the other way: it takes the peer address the probe observed, proves the target
 * against it, and refuses the run unless the init-context pin is that same
 * address. With a single-address policy the two are the same value by
 * construction — this check makes a future change that separates them fail
 * closed instead of silently sending the load somewhere the proof never covered.
 *
 * @param {object} target  a target returned by `resolveTarget`
 * @param {string} peerAddress  the address the probe's connection reached
 * @returns {object} the `hosts` pin to use, empty for a local target
 */
export function k6HostsPin(target, peerAddress) {
  const proven = connectionPin(target, peerAddress);
  if (proven === null) return {};
  const hosts = stagingHostsPin(target);
  const declared = hosts[target.host];
  if (declared !== proven) {
    throw new TargetRefused(
      `refusing ${target.host}: the connection pin is ${declared}, but the identity probe reached ${proven}. A k6 run ` +
        'must be pinned to the address its probe proved, so the run stops before any load.'
    );
  }
  return hosts;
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
 * not a local target or an approved staging target — the caller must let the
 * throw stop it before its first HTTP request.
 *
 * `options.policy` exists for the tests and for nothing else: every caller in
 * this repository passes no options, so the committed `STAGING_TARGETS` is the
 * only policy a real run can use. It is a function argument, never an
 * environment variable.
 */
export function resolveTarget(env, options) {
  const source = env || {};
  const policy = options && options.policy ? options.policy : STAGING_TARGETS;
  const raw = String(source.BASE == null ? '' : source.BASE).trim() || DEFAULT_BASE;
  const parsed = parseTarget(raw);

  const environment = String(source.LOADTEST_ENV == null ? '' : source.LOADTEST_ENV).trim().toLowerCase() || LOCAL_ENV;
  if (environment !== LOCAL_ENV && environment !== STAGING_ENV) {
    throw new TargetRefused(
      `LOADTEST_ENV must be "${LOCAL_ENV}" or "${STAGING_ENV}", got "${environment}" — production is never a load-test target`
    );
  }

  // Checked before the staging policy is even read: this refusal has no opt-out.
  if (isProductionHost(parsed.host)) {
    throw new TargetRefused(
      `refusing ${parsed.host}: the production zone ${PRODUCTION_ZONE} (including ${PRODUCTION_HOSTS.join(', ')}) is blocked for load testing and no environment variable can allow it`
    );
  }

  // Two look-alikes are refused before anything else, with the fix in the
  // message: the unspecified address is not a destination, and `localhost` is a
  // name the guard does not resolve.
  if (NON_LOCAL_DESTINATIONS.indexOf(parsed.host) !== -1) {
    const replacement = parsed.host === '::' ? '[::1]' : '127.0.0.1';
    const port = parsed.port ? ':' + parsed.port : '';
    throw new TargetRefused(
      `refusing ${parsed.host}: it is not a loopback destination. ` +
        (parsed.host === 'localhost'
          ? '`localhost` is a name, so its answer depends on the resolver and the hosts file, and a local run resolves no names. '
          : 'the unspecified address is a bind address for a listener, not an address a client can prove it reached. ') +
        `Use the loopback address literal instead: ${parsed.scheme}://${replacement}${port}${parsed.path}`
    );
  }

  if (isLocalHost(parsed.host)) {
    return { base: raw, host: parsed.host, port: parsed.port, environment: environment, remote: false };
  }

  // A name that used to be local by name. Refused here, before the staging
  // policy, so no entry and no flag can quietly make a service name "local"
  // again: the operator is told to address loopback instead.
  if (RETIRED_LOCAL_ALIASES.indexOf(parsed.host) !== -1) {
    throw new TargetRefused(
      `refusing ${parsed.host}: a compose service name is not a destination the guard can prove. It says nothing about ` +
        'the address the connection reaches — a container on another network or a DNS search domain can answer to the ' +
        `same name. Use the loopback address the API publishes on this machine instead (for example ` +
        `${parsed.scheme}://127.0.0.1:${parsed.port || (parsed.scheme === 'https' ? '443' : '80')}${parsed.path}). ` +
        'A remote target is authorized only by an entry in STAGING_TARGETS. No environment variable changes this.'
    );
  }

  // A remote target is authorized by an audited entry, never by an environment
  // variable: `LOADTEST_ENV`, `ALLOW_REMOTE` and `CONFIRM_REMOTE_TARGET` are not
  // read here, so setting all of them (or any future flag) authorizes nothing.
  validateStagingPolicy(policy);
  const entry = findStagingTarget(parsed, policy);
  if (!entry) {
    throw new TargetRefused(
      `refusing remote target ${parsed.host}: it is not an approved staging target. A remote load test is authorized ` +
        'only by an entry in STAGING_TARGETS (tools/loadtest/guard.js) that names the exact host, scheme, port and the ' +
        'addresses the environment answers from. No environment variable can add or confirm one, and a direct IP or an ' +
        'alias of a staging name is not the environment the entry describes. Run against a local or disposable API instead.'
    );
  }
  return {
    base: raw,
    host: parsed.host,
    port: parsed.port,
    scheme: parsed.scheme,
    environment: STAGING_ENV,
    remote: true,
    staging: entry
  };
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

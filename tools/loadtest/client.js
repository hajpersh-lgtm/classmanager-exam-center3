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
 * Node-only (global fetch): imported by seed.mjs and bootstrap-teacher.mjs.
 */

/** A client bound to one API root and one session cookie jar. */
export function createClient(base) {
  const jar = new Map();

  async function request(method, route, body) {
    const cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
    const csrf = jar.get('cmec_csrf') || '';
    const res = await fetch(base + route, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
        ...(csrf ? { 'x-csrf-token': csrf } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const entry of setCookies) {
      const [pair] = entry.split(';');
      const at = pair.indexOf('=');
      if (at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await res.text();
    return { ok: res.ok, status: res.status, text: text };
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

  return { request, call };
}

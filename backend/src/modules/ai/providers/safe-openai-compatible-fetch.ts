import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

export interface SafeProviderResponse {
  ok: boolean;
  status: number;
  json(): Promise<any>;
}

function blockedIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99) || (b === 51 && c === 100))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
}

/**
 * Accept only globally-routable unicast addresses. IPv6's special-purpose
 * ranges are broader than ULA/link-local: in particular, deprecated
 * IPv4-compatible, mapped, Teredo/ORCHID and documentation ranges must not
 * pass an SSRF boundary merely because they are not in fc00::/7.
 */
export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedIpv4(address);
  if (family !== 6) return false;

  const value = address.toLowerCase().split('%')[0];
  // Mapped IPv4 addresses are unnecessary for DNS results here; reject them
  // outright so alternate textual forms cannot bypass the IPv4 policy.
  if (value.startsWith('::ffff:')) return false;

  const first = Number.parseInt(value.split(':')[0] || '0', 16);
  // Global unicast is 2000::/3. This also rejects unspecified, loopback,
  // IPv4-compatible, ULA, link-local, multicast and other non-global ranges.
  if (!Number.isInteger(first) || (first & 0xe000) !== 0x2000) return false;

  const parts = value.split(':');
  const second = Number.parseInt(parts[1] || '0', 16);
  // IANA special-purpose allocations inside 2000::/3:
  // 2001::/23 (protocol assignments, Teredo, benchmarking, ORCHID, etc.),
  // 2001:db8::/32 (documentation), 2002::/16 (6to4), and 3fff::/20 (docs).
  if (first === 0x2001 && (second <= 0x01ff || second === 0x0db8)) return false;
  if (first === 0x2002 || (first === 0x3fff && (second & 0xfff0) === 0)) return false;
  return true;
}

async function resolvePublicEndpoint(value: string): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid provider endpoint URL');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      (url.port && url.port !== '443') || !host.includes('.') ||
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      isIP(host) !== 0 || host.endsWith('.')) {
    throw new Error('Provider endpoint must be a public HTTPS hostname on port 443');
  }
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((entry) => !isPublicIpAddress(entry.address))) {
    throw new Error('Provider endpoint resolves to a non-public network address');
  }
  return { url, address: addresses[0].address, family: addresses[0].family };
}

/** Validate an endpoint at configuration time; DNS is checked again for every request. */
export async function validateSafeProviderEndpoint(value: string): Promise<string> {
  const resolved = await resolvePublicEndpoint(String(value || '').trim());
  return resolved.url.toString();
}

/**
 * OpenAI-compatible transport for administrator-configured providers.
 * DNS results are pinned to the validated public address for each request,
 * redirects are not followed, and TLS hostname verification remains enabled.
 */
export async function safeOpenAiCompatibleFetch(
  value: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }
): Promise<SafeProviderResponse> {
  const resolved = await resolvePublicEndpoint(value);
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      protocol: 'https:',
      hostname: resolved.url.hostname,
      port: 443,
      path: resolved.url.pathname,
      method: init.method,
      headers: init.headers,
      signal: init.signal,
      servername: resolved.url.hostname,
      // Node 20+ may call custom lookup with { all: true } when automatic
      // address-family selection is enabled. Return only the already-validated
      // pinned address in the shape requested by Node, preserving SSRF checks.
      lookup: ((_hostname: string, options: any, callback: any) => {
        if (options && typeof options === 'object' && options.all === true) {
          callback(null, [{ address: resolved.address, family: resolved.family }]);
          return;
        }
        callback(null, resolved.address, resolved.family);
      }) as any
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > 2 * 1024 * 1024) {
          req.destroy(new Error('Provider response exceeded the size limit'));
          return;
        }
        chunks.push(buffer);
      });
      response.on('error', reject);
      response.on('end', () => {
        const status = Number(response.statusCode || 0);
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: status >= 200 && status < 300,
          status,
          json: async () => JSON.parse(body)
        });
      });
    });
    req.on('error', reject);
    req.end(init.body);
  });
}

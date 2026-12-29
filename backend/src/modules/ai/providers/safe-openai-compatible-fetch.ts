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

function blockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blockedIpv4(address);
  if (family !== 6) return true;
  const value = address.toLowerCase().split('%')[0];
  if (value.startsWith('::ffff:')) return blockedIpv4(value.slice(7));
  return value === '::' || value === '::1' ||
    value.startsWith('fc') || value.startsWith('fd') ||
    /^fe[89ab]/.test(value) || value.startsWith('ff') ||
    value.startsWith('2001:db8:') || value.startsWith('2002:') || value.startsWith('64:ff9b:');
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
  if (!addresses.length || addresses.some((entry) => blockedAddress(entry.address))) {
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
      lookup: ((_hostname: string, _options: any, callback: any) => {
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

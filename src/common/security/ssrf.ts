// ai_generated_code: Centralized SSRF protection utility blocking loopback, RFC1918, link-local/cloud metadata, and unsafe protocols
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import zlib from 'zlib';
import { env } from '../../config/env';

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
// Everything else (tokens, cookies, custom auth headers) is dropped when a redirect changes origin
const CROSS_ORIGIN_SAFE_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);

const restrictedAddresses = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // Link-local & cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3], // Multicast / reserved
] as Array<[string, number]>) {
  restrictedAddresses.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 96], // Unspecified, loopback and IPv4-compatible
  ['64:ff9b::', 96], // NAT64
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as Array<[string, number]>) {
  restrictedAddresses.addSubnet(address, prefix, 'ipv6');
}

export interface SafeUrlOptions {
  /** Skips the private address check. Callers must only set this from deployment configuration. */
  allowPrivate?: boolean;
}

export interface SafeFetchOptions extends SafeUrlOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

// ai_generated_code: Determine if an IP address is private, loopback, or link-local (IPv4-mapped IPv6 included)
export function isPrivateIpAddress(ip: string): boolean {
  const address = ip.replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(address)) return restrictedAddresses.check(address, 'ipv4');
  if (net.isIPv6(address)) return restrictedAddresses.check(address, 'ipv6');
  return true;
}

function privateAllowed(options: SafeUrlOptions): boolean {
  return env.ALLOW_PRIVATE_URLS || options.allowPrivate === true;
}

// ai_generated_code: Validate the scheme, host name and literal IP of a URL (no DNS)
function parseExternalUrl(rawUrl: string, options: SafeUrlOptions): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid external URL format.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Disallowed URL protocol "${parsed.protocol}". Only http and https are allowed.`);
  }
  if (privateAllowed(options)) return parsed;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Access to internal host "${host}" is blocked by SSRF protection.`);
  }
  if (net.isIP(host) && isPrivateIpAddress(host)) {
    throw new Error(`Access to private/reserved IP "${host}" is blocked by SSRF protection.`);
  }
  return parsed;
}

// ai_generated_code: Validate external URL scheme and DNS-resolved IP addresses against SSRF targets
export async function assertSafeExternalUrl(rawUrl: string, options: SafeUrlOptions = {}): Promise<URL> {
  const parsed = parseExternalUrl(rawUrl, options);
  if (privateAllowed(options)) return parsed;

  const host = parsed.hostname;
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) return parsed;

  const records = await dns.promises.lookup(host, { all: true }).catch(() => []);
  if (records.length === 0) {
    throw new Error(`Could not resolve external host "${host}".`);
  }
  if (records.some((record) => isPrivateIpAddress(record.address))) {
    throw new Error(`Host "${host}" resolved to restricted address and was blocked by SSRF protection.`);
  }
  return parsed;
}

// ai_generated_code: the socket connects to exactly the addresses checked here, so DNS cannot change after the check
const guardedLookup = ((hostname: string, options: dns.LookupOptions, callback: (...args: any[]) => void) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const records = addresses as dns.LookupAddress[];
    if (records.length === 0 || records.some((record) => isPrivateIpAddress(record.address))) {
      return callback(new Error(`Host "${hostname}" resolved to restricted address and was blocked by SSRF protection.`));
    }
    if (options.all) return callback(null, records);
    return callback(null, records[0].address, records[0].family);
  });
}) as unknown as net.LookupFunction;

/** Agent for libraries that open their own HTTPS connection. The URL itself must still be validated first. */
export function createGuardedHttpsAgent(): https.Agent {
  return new https.Agent(env.ALLOW_PRIVATE_URLS ? {} : ({ lookup: guardedLookup } as https.AgentOptions));
}

interface RawResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: Buffer;
}

function decodeBody(body: Buffer, encoding: string | null, maxBytes: number): Buffer {
  const limit = { maxOutputLength: maxBytes };
  switch ((encoding || '').trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(body, limit);
    case 'br':
      return zlib.brotliDecompressSync(body, limit);
    case 'deflate':
      try {
        return zlib.inflateSync(body, limit);
      } catch {
        return zlib.inflateRawSync(body, limit);
      }
    default:
      return body;
  }
}

function sendOnce(
  url: URL,
  method: string,
  headers: Headers,
  body: Buffer | null,
  signal: AbortSignal,
  maxBytes: number,
  allowPrivate: boolean
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const outgoing: Record<string, string> = Object.fromEntries(headers.entries());
    outgoing['accept-encoding'] = 'gzip, deflate, br';
    delete outgoing['content-length'];
    if (body) outgoing['content-length'] = String(body.length);

    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      url,
      { method, headers: outgoing, signal, agent: false, ...(allowPrivate ? {} : { lookup: guardedLookup }) },
      (res) => {
        const tooLarge = () =>
          req.destroy(new Error(`Remote response exceeded maximum allowed size (${maxBytes} bytes).`));
        if (method !== 'HEAD' && Number(res.headers['content-length'] || 0) > maxBytes) {
          tooLarge();
        }

        const chunks: Buffer[] = [];
        let received = 0;
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) return tooLarge();
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('Remote server closed the connection before the response completed.')));
        res.on('end', () => {
          const responseHeaders = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          }
          resolve({
            status: res.statusCode || 502,
            statusText: res.statusMessage || '',
            headers: responseHeaders,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}

// ai_generated_code: Fetch an external URL safely: pinned addresses, checked redirects, full timeout, and a response size cap
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {}
): Promise<globalThis.Response> {
  const allowPrivate = privateAllowed(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const redirectMode = init.redirect ?? 'follow';

  let url = parseExternalUrl(rawUrl, options);
  const { signal: callerSignal, ...requestInit } = init;
  // Request normalizes headers and every supported body type (strings, buffers, FormData)
  const request = new Request(url, requestInit);
  let method = request.method;
  let headers = new Headers(request.headers);
  let body = request.body ? Buffer.from(await request.arrayBuffer()) : null;

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

  try {
    for (let hop = 0; ; hop++) {
      const raw = await sendOnce(url, method, headers, body, signal, maxBytes, allowPrivate);
      const location = raw.headers.get('location');

      if (REDIRECT_STATUSES.has(raw.status) && location && redirectMode !== 'manual') {
        if (redirectMode === 'error') throw new Error('The remote server returned an unexpected redirect.');
        if (hop >= MAX_REDIRECTS) throw new Error('The remote server redirected too many times.');

        const next = parseExternalUrl(new URL(location, url).toString(), options);
        if (raw.status === 303 || ((raw.status === 301 || raw.status === 302) && method === 'POST')) {
          if (method !== 'HEAD') method = 'GET';
          body = null;
          headers.delete('content-type');
        }
        if (next.origin !== url.origin) {
          headers = new Headers([...headers.entries()].filter(([name]) => CROSS_ORIGIN_SAFE_HEADERS.has(name)));
        }
        url = next;
        continue;
      }

      const hasBody = method !== 'HEAD' && !NULL_BODY_STATUSES.has(raw.status);
      const decoded = hasBody ? decodeBody(raw.body, raw.headers.get('content-encoding'), maxBytes) : null;
      if (hasBody) {
        raw.headers.delete('content-encoding');
        raw.headers.delete('content-length');
      }
      const response = new Response(decoded ? new Uint8Array(decoded) : null, {
        status: raw.status,
        statusText: raw.statusText,
        headers: raw.headers,
      });
      Object.defineProperty(response, 'url', { value: url.toString() });
      return response;
    }
  } catch (err) {
    if (callerSignal?.aborted) throw callerSignal.reason ?? err;
    if (timeoutSignal.aborted) {
      throw Object.assign(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`), { code: 'ETIMEDOUT' });
    }
    throw err;
  }
}

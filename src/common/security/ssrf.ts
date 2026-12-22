// ai_generated_code: Centralized SSRF protection utility blocking loopback, RFC1918, link-local/cloud metadata, and unsafe protocols
import dns from 'dns';
import net from 'net';
import { env } from '../../config/env';

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (normalized.startsWith('::ffff:')) {
    const mappedV4 = normalized.slice(7);
    if (net.isIPv4(mappedV4)) return isPrivateOrReservedIpv4(mappedV4);
  }
  return false;
}

// ai_generated_code: Determine if an IP address is private, loopback, or link-local
export function isPrivateIpAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateOrReservedIpv4(ip);
  if (net.isIPv6(ip)) return isPrivateOrReservedIpv6(ip);
  return true;
}

// ai_generated_code: Validate external URL scheme and DNS-resolved IP addresses against SSRF targets
export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid external URL format.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Disallowed URL protocol "${parsed.protocol}". Only http and https are allowed.`);
  }

  if (env.ALLOW_PRIVATE_URLS) {
    return parsed;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Access to internal host "${host}" is blocked by SSRF protection.`);
  }

  if (net.isIP(host)) {
    if (isPrivateIpAddress(host)) {
      throw new Error(`Access to private/reserved IP "${host}" is blocked by SSRF protection.`);
    }
    return parsed;
  }

  const records = await dns.promises.lookup(host, { all: true }).catch(() => []);
  if (records.length === 0) {
    throw new Error(`Could not resolve external host "${host}".`);
  }

  for (const record of records) {
    if (isPrivateIpAddress(record.address)) {
      throw new Error(`Host "${host}" resolved to restricted address and was blocked by SSRF protection.`);
    }
  }

  return parsed;
}

// ai_generated_code: Fetch an external URL safely with SSRF validation, timeout, and max payload size cap
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: { timeoutMs?: number; maxBytes?: number } = {}
): Promise<globalThis.Response> {
  const safeUrl = await assertSafeExternalUrl(rawUrl);
  const timeoutMs = options.timeoutMs ?? 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(safeUrl.toString(), {
      ...init,
      redirect: 'follow',
      signal: init.signal ?? controller.signal,
    });
    // ai_generated_code: Re-validate final URL after any HTTP redirects to prevent redirect-based SSRF
    if (res.url && res.url !== safeUrl.toString()) {
      await assertSafeExternalUrl(res.url);
    }
    if (options.maxBytes) {
      const contentLen = Number(res.headers.get('content-length') || 0);
      if (contentLen > options.maxBytes) {
        throw new Error(`Remote response exceeded maximum allowed size (${options.maxBytes} bytes).`);
      }
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

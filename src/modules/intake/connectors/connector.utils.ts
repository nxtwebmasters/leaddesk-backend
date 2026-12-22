import dns from 'dns/promises';
import net from 'net';
import { Integration } from '@prisma/client';
import { decryptSensitiveValue } from '../../../common/crypto';
import { assertSafeExternalUrl } from '../../../common/security/ssrf';
import { ConnectorContext } from './connector.types';

// Pure mapping helpers live in connector.mapping.ts (unit-tested); re-exported for connectors.
export * from './connector.mapping';

export function revealSecretSafe(raw?: string | null): string | null {
  if (!raw) return null;
  if (raw.startsWith('v1:') || raw.split(':').length === 3) {
    try {
      return decryptSensitiveValue(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function buildConnectorContext(integration: Integration): ConnectorContext {
  return {
    integration,
    apiKey: revealSecretSafe(integration.apiKey),
    config: ((integration.config as any) || {}) as Record<string, any>,
  };
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'external tool';
  }
}

/** fetch with a hard timeout so a slow tool can never hang a sync or a convert click. */
export async function connectorFetch(url: string, init: RequestInit = {}, timeoutMs = 20000): Promise<Response> {
  // ai_generated_code: Enforce shared SSRF validation before any outbound connector request
  await assertSafeExternalUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    throw new Error(`Request to ${safeHost(url)} failed (${err?.cause?.code || err?.message || 'network error'})`);
  } finally {
    clearTimeout(timer);
  }
}

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  return true;
}

/**
 * SSRF guard for user-configured connector URLs: only http(s), and the host must not resolve to a
 * loopback / private / link-local address. Set INTAKE_ALLOW_PRIVATE_HOSTS=true to allow internal tools.
 */
export async function assertSafeUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid connector URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Connector URLs must use http or https.');
  }
  if (process.env.INTAKE_ALLOW_PRIVATE_HOSTS === 'true') return parsed;

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addresses.length || addresses.some(isPrivateIp)) {
    throw new Error(
      `Connector URL host "${host}" resolves to a private or loopback address and is blocked. ` +
        'Ask an admin to set INTAKE_ALLOW_PRIVATE_HOSTS=true for internal tools.'
    );
  }
  return parsed;
}

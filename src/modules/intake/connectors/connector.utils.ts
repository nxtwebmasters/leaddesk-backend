import { Integration } from '@prisma/client';
import { revealSensitiveValue } from '../../../common/crypto';
import { assertSafeExternalUrl, safeFetch } from '../../../common/security/ssrf';
import { ConnectorContext } from './connector.types';

// Pure mapping helpers live in connector.mapping.ts (unit-tested); re-exported for connectors.
export * from './connector.mapping';

export const revealSecretSafe = revealSensitiveValue;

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

// INTAKE_ALLOW_PRIVATE_HOSTS=true lets connectors reach tools on the internal network
function privateHostsAllowed(): boolean {
  return process.env.INTAKE_ALLOW_PRIVATE_HOSTS === 'true';
}

/** fetch with a hard timeout so a slow tool can never hang a sync or a convert click. */
export async function connectorFetch(url: string, init: RequestInit = {}, timeoutMs = 20000): Promise<Response> {
  try {
    return await safeFetch(url, init, { timeoutMs, allowPrivate: privateHostsAllowed() });
  } catch (err: any) {
    throw new Error(`Request to ${safeHost(url)} failed (${err?.code || err?.message || 'network error'})`);
  }
}

/**
 * SSRF guard for user-configured connector URLs: only http(s), and the host must not resolve to a
 * loopback / private / link-local address. Set INTAKE_ALLOW_PRIVATE_HOSTS=true to allow internal tools.
 */
export async function assertSafeUrl(rawUrl: string): Promise<URL> {
  try {
    return await assertSafeExternalUrl(rawUrl, { allowPrivate: privateHostsAllowed() });
  } catch (err: any) {
    throw new Error(`Connector URL was rejected: ${err.message} Internal tools need INTAKE_ALLOW_PRIVATE_HOSTS=true.`);
  }
}

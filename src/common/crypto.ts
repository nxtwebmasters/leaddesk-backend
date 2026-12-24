import crypto from 'crypto';
import { env } from '../config/env';

// ai_generated_code: Derive primary AES-256 key from dedicated ENCRYPTION_MASTER_KEY (decoupled from JWT_ACCESS_SECRET)
function getPrimaryAesKey(): Buffer {
  const rawKey = env.ENCRYPTION_MASTER_KEY || process.env.MFA_ENCRYPTION_KEY || env.JWT_ACCESS_SECRET;
  return crypto.createHash('sha256').update(rawKey).digest();
}

// ai_generated_code: Legacy key derivation retained strictly for seamless decryption during key rotation
function getLegacyAesKey(): Buffer {
  const rawKey = process.env.MFA_ENCRYPTION_KEY || env.JWT_ACCESS_SECRET;
  return crypto.createHash('sha256').update(rawKey).digest();
}

function decryptWithKey(ivB64: string, tagB64: string, dataB64: string, key: Buffer): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

// ai_generated_code: Encrypt sensitive secret using versioned AES-256-GCM envelope (v1:iv:tag:ciphertext)
export function encryptSensitiveValue(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getPrimaryAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

// ai_generated_code: Decrypt both v1 versioned and legacy unversioned payloads with graceful key-rotation fallback
export function decryptSensitiveValue(payload: string): string {
  const parts = payload.split(':');
  if (parts.length === 4 && parts[0] === 'v1') {
    const [, ivB64, tagB64, dataB64] = parts;
    return decryptWithKey(ivB64, tagB64, dataB64, getPrimaryAesKey());
  }
  if (parts.length === 3) {
    const [ivB64, tagB64, dataB64] = parts;
    try {
      return decryptWithKey(ivB64, tagB64, dataB64, getPrimaryAesKey());
    } catch {
      return decryptWithKey(ivB64, tagB64, dataB64, getLegacyAesKey());
    }
  }
  throw new Error('Malformed encrypted secret payload');
}

// ai_generated_code: Read a stored secret that may still be plaintext because it was saved before encryption was added
export function revealSensitiveValue(raw?: string | null): string | null {
  if (!raw) return null;
  if (!raw.startsWith('v1:') && raw.split(':').length !== 3) return raw;
  try {
    return decryptSensitiveValue(raw);
  } catch {
    return raw;
  }
}

// ai_generated_code: Move a stored secret to the current key. Returns null when it already uses that key, and throws when no key fits.
export function reencryptWithCurrentKey(payload: string, previousKeys: string[]): string | null {
  const parts = payload.split(':');
  const versioned = parts.length === 4 && parts[0] === 'v1';
  if (!versioned && parts.length !== 3) throw new Error('Malformed encrypted secret payload');
  const [ivB64, tagB64, dataB64] = versioned ? parts.slice(1) : parts;

  const previous = previousKeys.map((key) => crypto.createHash('sha256').update(key).digest());
  for (const key of [getPrimaryAesKey(), getLegacyAesKey(), ...previous]) {
    let plain: string;
    try {
      plain = decryptWithKey(ivB64, tagB64, dataB64, key);
    } catch {
      continue;
    }
    return versioned && key.equals(getPrimaryAesKey()) ? null : encryptSensitiveValue(plain);
  }
  throw new Error('No available key can decrypt this secret');
}

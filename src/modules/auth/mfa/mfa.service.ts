import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import QRCode from 'qrcode';
import { prisma } from '../../../common/prisma';
import { decryptSensitiveValue, encryptSensitiveValue } from '../../../common/crypto';
import { AccountLockoutService } from '../account-lockout.service';
import { EmailService } from '../../email/email.service';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BACKUP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const BACKUP_CODE_COUNT = 8;
const DEFAULT_REMEMBER_DAYS = 30;
const MAX_REMEMBER_DAYS = 90;

function hashDeviceToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function summarizeUserAgent(ua?: string | null): string {
  if (!ua) return 'Unknown Browser';
  let browser = 'Browser';
  if (ua.includes('Edg/')) browser = 'Microsoft Edge';
  else if (ua.includes('Chrome/') && !ua.includes('Edg/')) browser = 'Google Chrome';
  else if (ua.includes('Firefox/')) browser = 'Mozilla Firefox';
  else if (ua.includes('Safari/') && !ua.includes('Chrome/')) browser = 'Safari';
  else if (ua.includes('curl')) browser = 'CLI / HTTP Client';

  let os = '';
  if (ua.includes('Windows')) os = 'Windows';
  else if (ua.includes('Mac OS X')) os = 'macOS';
  else if (ua.includes('Linux')) os = 'Linux';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';

  return os ? `${browser} on ${os}` : browser;
}

function normalizeCodeInput(raw: string): string {
  return raw.replace(/[\s-]/g, '').trim().toUpperCase();
}

export class MfaService {
  /**
   * Generates a 160-bit Base32-encoded TOTP secret (RFC 4648).
   */
  public static generateBase32Secret(byteLength = 20): string {
    const bytes = crypto.randomBytes(byteLength);
    let bits = 0;
    let value = 0;
    let output = '';

    for (let i = 0; i < bytes.length; i++) {
      value = (value << 8) | bytes[i];
      bits += 8;
      while (bits >= 5) {
        output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }

    if (bits > 0) {
      output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    }

    return output;
  }

  /**
   * Decodes a Base32 string into a raw key Buffer.
   */
  public static base32Decode(encoded: string): Buffer {
    const clean = encoded.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
    let bits = 0;
    let value = 0;
    const bytes: number[] = [];

    for (let i = 0; i < clean.length; i++) {
      const idx = BASE32_ALPHABET.indexOf(clean[i]);
      if (idx === -1) {
        throw new Error('Invalid Base32 character in TOTP secret');
      }
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        bytes.push((value >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }

    return Buffer.from(bytes);
  }

  /**
   * Computes a 6-digit RFC 6238 TOTP token for a given timestamp.
   */
  public static generateTotp(secretBase32: string, timestampMs = Date.now()): string {
    const key = this.base32Decode(secretBase32);
    const counter = Math.floor(timestampMs / 1000 / TOTP_STEP_SECONDS);
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeBigUInt64BE(BigInt(counter));

    const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binaryCode =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);

    const otp = binaryCode % 10 ** TOTP_DIGITS;
    return otp.toString().padStart(TOTP_DIGITS, '0');
  }

  /**
   * Verifies a 6-digit TOTP token across +/- 1 time step (30s drift window).
   * Returns the matching time step so the caller can reject a second use, or null.
   */
  public static verifyTotp(secretBase32: string, code: string, window = 1): number | null {
    const clean = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(clean)) {
      return null;
    }

    const now = Date.now();
    const candidateBuf = Buffer.from(clean, 'utf8');

    for (let offset = -window; offset <= window; offset++) {
      const expected = this.generateTotp(secretBase32, now + offset * TOTP_STEP_SECONDS * 1000);
      const expectedBuf = Buffer.from(expected, 'utf8');
      if (crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
        return Math.floor(now / 1000 / TOTP_STEP_SECONDS) + offset;
      }
    }

    return null;
  }

  // ai_generated_code: accept each authenticator code once, also when two requests arrive together
  private static async consumeTotp(userId: string, secretBase32: string, code: string): Promise<boolean> {
    const step = this.verifyTotp(secretBase32, code);
    if (step === null) return false;
    const consumed = await prisma.user.updateMany({
      where: { id: userId, OR: [{ mfaLastTotpStep: null }, { mfaLastTotpStep: { lt: step } }] },
      data: { mfaLastTotpStep: step },
    });
    return consumed.count === 1;
  }

  public static encryptSecret(plaintext: string): string {
    return encryptSensitiveValue(plaintext);
  }

  // Also reads secrets saved in the older format without a version prefix
  public static decryptSecret(payload: string): string {
    return decryptSensitiveValue(payload);
  }

  private static async generateBackupCodes(count = BACKUP_CODE_COUNT): Promise<{
    plaintextCodes: string[];
    hashedCodes: string[];
  }> {
    const plaintextCodes: string[] = [];
    const hashedCodes: string[] = [];

    for (let i = 0; i < count; i++) {
      let raw = '';
      const randomBytes = crypto.randomBytes(8);
      for (let j = 0; j < 8; j++) {
        raw += BACKUP_CODE_ALPHABET[randomBytes[j] % BACKUP_CODE_ALPHABET.length];
      }
      const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
      plaintextCodes.push(formatted);
      hashedCodes.push(await bcrypt.hash(raw, 10));
    }

    return { plaintextCodes, hashedCodes };
  }

  public static async userOrgRequiresMfa(userId: string): Promise<boolean> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { platformRole: true },
    });
    if (user?.platformRole === 'SUPER_ADMIN') {
      const platform = await prisma.platformSettings.findUnique({
        where: { singletonKey: 'platform' },
        select: { requireMfa: true },
      });
      if (platform?.requireMfa) return true;
    }

    const membership = await prisma.orgMembership.findFirst({
      where: {
        userId,
        isActive: true,
        organization: { requireMfa: true },
      },
      select: { id: true },
    });
    return !!membership;
  }

  public static async getAllowedRememberDays(userId: string): Promise<number> {
    const memberships = await prisma.orgMembership.findMany({
      where: { userId, isActive: true },
      select: {
        organization: {
          select: { mfaRememberDays: true },
        },
      },
    });

    if (memberships.length === 0) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { platformRole: true },
      });
      if (user?.platformRole === 'SUPER_ADMIN') {
        const platform = await prisma.platformSettings.findUnique({
          where: { singletonKey: 'platform' },
          select: { mfaRememberDays: true },
        });
        const days = platform?.mfaRememberDays ?? DEFAULT_REMEMBER_DAYS;
        if (days <= 0) return 0;
        return Math.min(Math.max(days, 1), MAX_REMEMBER_DAYS);
      }
      return DEFAULT_REMEMBER_DAYS;
    }

    let minDays = MAX_REMEMBER_DAYS;
    for (const m of memberships) {
      const days = m.organization.mfaRememberDays ?? DEFAULT_REMEMBER_DAYS;
      if (days <= 0) return 0;
      if (days < minDays) minDays = days;
    }

    return Math.min(Math.max(minDays, 1), MAX_REMEMBER_DAYS);
  }

  public static async createTrustedDevice(
    userId: string,
    requestedDays?: number,
    userAgent?: string | null,
    ipAddress?: string | null
  ) {
    const maxDays = await this.getAllowedRememberDays(userId);
    if (maxDays <= 0) {
      return null;
    }

    const effectiveDays =
      typeof requestedDays === 'number' && Number.isFinite(requestedDays) && requestedDays >= 1
        ? Math.min(Math.floor(requestedDays), maxDays)
        : maxDays;

    const rawToken = crypto.randomBytes(40).toString('hex');
    const tokenHash = hashDeviceToken(rawToken);
    const expiresAt = new Date(Date.now() + effectiveDays * 24 * 60 * 60 * 1000);

    const device = await prisma.mfaTrustedDevice.create({
      data: {
        userId,
        tokenHash,
        deviceLabel: summarizeUserAgent(userAgent),
        ipAddress: ipAddress || null,
        expiresAt,
      },
      select: {
        id: true,
        deviceLabel: true,
        expiresAt: true,
      },
    });

    return {
      rawToken,
      expiresAt,
      days: effectiveDays,
      device,
    };
  }

  public static async verifyTrustedDevice(userId: string, rawToken?: string): Promise<boolean> {
    if (!rawToken) return false;

    const maxDays = await this.getAllowedRememberDays(userId);
    if (maxDays <= 0) return false;

    const tokenHash = hashDeviceToken(rawToken);
    const device = await prisma.mfaTrustedDevice.findUnique({
      where: { tokenHash },
    });

    if (!device || device.userId !== userId || device.expiresAt <= new Date()) {
      return false;
    }

    await prisma.mfaTrustedDevice.update({
      where: { id: device.id },
      data: { lastUsedAt: new Date() },
    });

    return true;
  }

  public static async listTrustedDevices(userId: string, currentRawToken?: string) {
    const currentHash = currentRawToken ? hashDeviceToken(currentRawToken) : null;
    const now = new Date();

    // Opportunistically clean up expired records for this user
    await prisma.mfaTrustedDevice.deleteMany({
      where: { userId, expiresAt: { lte: now } },
    });

    const devices = await prisma.mfaTrustedDevice.findMany({
      where: { userId, expiresAt: { gt: now } },
      orderBy: { lastUsedAt: 'desc' },
      select: {
        id: true,
        tokenHash: true,
        deviceLabel: true,
        ipAddress: true,
        lastUsedAt: true,
        expiresAt: true,
        createdAt: true,
      },
    });

    return devices.map((d) => ({
      id: d.id,
      deviceLabel: d.deviceLabel || 'Trusted Browser',
      ipAddress: d.ipAddress,
      lastUsedAt: d.lastUsedAt,
      expiresAt: d.expiresAt,
      createdAt: d.createdAt,
      isCurrentDevice: currentHash === d.tokenHash,
    }));
  }

  public static async revokeTrustedDevice(
    userId: string,
    deviceId: string,
    currentRawToken?: string
  ): Promise<{ revokedCurrent: boolean }> {
    const device = await prisma.mfaTrustedDevice.findFirst({
      where: { id: deviceId, userId },
      select: { id: true, tokenHash: true },
    });

    if (!device) {
      throw new Error('Trusted device not found.');
    }

    const currentHash = currentRawToken ? hashDeviceToken(currentRawToken) : null;
    const revokedCurrent = currentHash === device.tokenHash;

    await prisma.mfaTrustedDevice.delete({
      where: { id: device.id },
    });

    return { revokedCurrent };
  }

  public static async revokeAllTrustedDevices(userId: string): Promise<void> {
    await prisma.mfaTrustedDevice.deleteMany({
      where: { userId },
    });
  }

  public static async getStatus(userId: string, currentRawToken?: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        mfaEnabled: true,
        mfaBackupCodes: true,
        mfaVerifiedAt: true,
      },
    });

    if (!user) {
      throw new Error('User not found');
    }

    const [orgRequiresMfa, rememberDeviceDays, trustedDevices] = await Promise.all([
      this.userOrgRequiresMfa(userId),
      this.getAllowedRememberDays(userId),
      this.listTrustedDevices(userId, currentRawToken),
    ]);

    return {
      mfaEnabled: user.mfaEnabled,
      backupCodesRemaining: user.mfaBackupCodes.length,
      mfaVerifiedAt: user.mfaVerifiedAt,
      orgRequiresMfa,
      rememberDeviceDays,
      trustedDevices,
    };
  }

  public static async initiateSetup(
    userId: string,
    reauth: { forcedEnrollment: boolean; currentPassword?: string; code?: string }
  ) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, mfaEnabled: true, passwordHash: true },
    });

    if (!user) {
      throw new Error('User not found');
    }

    // ai_generated_code: replacing a working authenticator needs the password and a current code
    if (user.mfaEnabled) {
      if (reauth.forcedEnrollment || !reauth.currentPassword || !reauth.code) {
        throw new Error('MFA is already active. Enter your password and a current code to replace the authenticator.');
      }
      if (!(await bcrypt.compare(reauth.currentPassword, user.passwordHash))) {
        await AccountLockoutService.recordFailure(user.id);
        throw new Error('Current password is incorrect.');
      }
      await this.verifyUserSecondFactor(user.id, reauth.code);
    }

    const secret = this.generateBase32Secret();
    const encryptedPending = this.encryptSecret(secret);

    await prisma.user.update({
      where: { id: user.id },
      data: { mfaPendingSecretEncrypted: encryptedPending },
    });

    const label = encodeURIComponent(`Nxt Work Suite:${user.email}`);
    const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=Nxt Work Suite&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
    });

    return {
      secret,
      otpauthUrl,
      qrCodeDataUrl,
    };
  }

  public static async confirmSetup(userId: string, code: string, forcedEnrollment = false) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        displayName: true,
        mfaEnabled: true,
        mfaPendingSecretEncrypted: true,
        lockedUntil: true,
      },
    });

    if (user) AccountLockoutService.assertNotLocked(user);
    if (user?.mfaEnabled && forcedEnrollment) {
      throw new Error('MFA is already active on this account. Please sign in again.');
    }

    if (!user || !user.mfaPendingSecretEncrypted) {
      throw new Error('No pending MFA setup found. Please initiate setup first.');
    }

    const secret = this.decryptSecret(user.mfaPendingSecretEncrypted);
    const step = this.verifyTotp(secret, code);
    if (step === null) {
      await AccountLockoutService.recordFailure(user.id);
      throw new Error('Invalid verification code. Please check your authenticator app time and try again.');
    }

    const { plaintextCodes, hashedCodes } = await this.generateBackupCodes();

    await prisma.user.update({
      where: { id: user.id },
      data: {
        mfaEnabled: true,
        mfaSecretEncrypted: user.mfaPendingSecretEncrypted,
        mfaPendingSecretEncrypted: null,
        mfaBackupCodes: hashedCodes,
        mfaLastTotpStep: step,
        mfaVerifiedAt: new Date(),
      },
    });

    EmailService.sendSecurityAlertEmail({
      toEmail: user.email,
      displayName: user.displayName,
      userId: user.id,
      eventTitle: 'Multi-Factor Authentication (MFA) Enabled',
      eventDetails: 'Two-factor authenticator protection was enabled on your Nxt Work Suite account.',
    }).catch(() => {});

    return {
      mfaEnabled: true,
      backupCodes: plaintextCodes,
    };
  }

  public static async verifyUserSecondFactor(
    userId: string,
    rawCode: string
  ): Promise<{ method: 'totp' | 'backup_code'; backupCodesRemaining: number }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        mfaEnabled: true,
        mfaSecretEncrypted: true,
        mfaBackupCodes: true,
        lockedUntil: true,
      },
    });

    if (!user || !user.mfaEnabled || !user.mfaSecretEncrypted) {
      throw new Error('MFA is not enabled on this account.');
    }
    AccountLockoutService.assertNotLocked(user);

    const secret = this.decryptSecret(user.mfaSecretEncrypted);
    if (await this.consumeTotp(user.id, secret, rawCode)) {
      return { method: 'totp', backupCodesRemaining: user.mfaBackupCodes.length };
    }

    // Fallback: check single-use backup recovery codes
    const normalized = normalizeCodeInput(rawCode);
    if (normalized.length === 8 && user.mfaBackupCodes.length > 0) {
      for (let i = 0; i < user.mfaBackupCodes.length; i++) {
        const isMatch = await bcrypt.compare(normalized, user.mfaBackupCodes[i]);
        if (isMatch) {
          const remaining = user.mfaBackupCodes.filter((_, idx) => idx !== i);
          const consumed = await prisma.user.updateMany({
            where: { id: user.id, mfaBackupCodes: { equals: user.mfaBackupCodes } },
            data: { mfaBackupCodes: remaining },
          });
          if (consumed.count !== 1) break;
          return { method: 'backup_code', backupCodesRemaining: remaining.length };
        }
      }
    }

    await AccountLockoutService.recordFailure(user.id);
    throw new Error('Invalid authenticator or backup recovery code.');
  }

  public static async regenerateBackupCodes(userId: string, currentPassword: string, code: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        passwordHash: true,
        mfaEnabled: true,
        mfaSecretEncrypted: true,
        lockedUntil: true,
      },
    });

    if (!user || !user.mfaEnabled || !user.mfaSecretEncrypted) {
      throw new Error('MFA must be enabled before regenerating backup codes.');
    }
    AccountLockoutService.assertNotLocked(user);

    const passMatch = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!passMatch) {
      await AccountLockoutService.recordFailure(user.id);
      throw new Error('Current password is incorrect.');
    }

    const secret = this.decryptSecret(user.mfaSecretEncrypted);
    if (!(await this.consumeTotp(user.id, secret, code))) {
      await AccountLockoutService.recordFailure(user.id);
      throw new Error('Invalid 6-digit authenticator code.');
    }

    const { plaintextCodes, hashedCodes } = await this.generateBackupCodes();
    await prisma.user.update({
      where: { id: user.id },
      data: { mfaBackupCodes: hashedCodes },
    });

    return { backupCodes: plaintextCodes };
  }

  public static async disableMfa(userId: string, currentPassword: string, code: string) {
    if (await this.userOrgRequiresMfa(userId)) {
      throw new Error('Your organization policy requires MFA and prohibits disabling it.');
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        displayName: true,
        passwordHash: true,
        mfaEnabled: true,
      },
    });

    if (!user || !user.mfaEnabled) {
      throw new Error('MFA is not currently enabled.');
    }

    const passMatch = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!passMatch) {
      await AccountLockoutService.recordFailure(user.id);
      throw new Error('Current password is incorrect.');
    }

    await this.verifyUserSecondFactor(userId, code);
    await this.revokeAllTrustedDevices(userId);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        mfaEnabled: false,
        mfaSecretEncrypted: null,
        mfaPendingSecretEncrypted: null,
        mfaBackupCodes: [],
        mfaLastTotpStep: null,
        mfaVerifiedAt: null,
      },
    });

    EmailService.sendSecurityAlertEmail({
      toEmail: user.email,
      displayName: user.displayName,
      userId: user.id,
      eventTitle: 'Multi-Factor Authentication (MFA) Disabled',
      eventDetails: 'Two-factor authenticator protection was turned off for your Nxt Work Suite account.',
    }).catch(() => {});

    return { mfaEnabled: false };
  }
}

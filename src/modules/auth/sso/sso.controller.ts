import crypto from 'crypto';
import { Request, Response } from 'express';
import { prisma } from '../../../common/prisma';
import { env } from '../../../config/env';
import { sendSuccess, sendError } from '../../../common/response';
import { SamlService } from './saml.service';
import { AuditService } from '../../compliance/audit.service';
import { PlatformSettingsService } from '../../platform/platform-settings.service';
import { AuthService } from '../auth.service';
import { MfaService } from '../mfa/mfa.service';
import { TokenService } from '../token.service';
import { OrgDomainsService } from '../../organizations/org-domains.service';
import { normalizeOrgId } from '../../../common/utils/org-scope-pure';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Query and form values can arrive as arrays or objects
function textParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

export class SsoController {
  /**
   * Look up if an email domain has SAML SSO configured & enforced
   */
  public static async lookup(req: Request, res: Response) {
    const email = textParam(req.query.email)?.toLowerCase();
    const domainQuery = textParam(req.query.domain)?.toLowerCase();

    const domain = domainQuery || (email && email.includes('@') ? email.split('@')[1] : null);

    if (!domain) {
      return sendError(res, 'VALIDATION_ERROR', 'Please provide an email or domain to check SSO status', 400);
    }

    const platformSso = await PlatformSettingsService.findEnabledSsoForDomain(domain);
    if (platformSso) {
      return sendSuccess(res, {
        ssoAvailable: true,
        enforceSso: Boolean(platformSso.enforceSso && platformSso.domainVerifiedAt),
        provider: platformSso.ssoProvider || 'GENERIC_SAML',
        orgId: platformSso.id,
        orgName: 'Platform Administration',
        slug: 'platform',
        platform: true,
      });
    }

    // ai_generated_code: only a DNS-verified domain can route people to an organization's identity provider
    const org = await OrgDomainsService.findSsoOrgForDomain(domain);

    if (!org) {
      return sendSuccess(res, {
        ssoAvailable: false,
        enforceSso: false,
      });
    }

    return sendSuccess(res, {
      ssoAvailable: true,
      enforceSso: org.enforceSso,
      provider: org.ssoProvider || 'GENERIC_SAML',
      orgId: org.id,
      orgName: org.name,
      slug: org.slug,
      logoUrl: org.logoUrl,
    });
  }

  /**
   * Initiate SAML AuthN Request redirect
   */
  public static async initiate(req: Request, res: Response) {
    const requestedOrgId = textParam(req.query.orgId) || textParam(req.body?.orgId);
    const orgId = normalizeOrgId(requestedOrgId);
    const slug = textParam(req.query.slug) || textParam(req.body?.slug);
    const email = textParam(req.query.email) || textParam(req.body?.email);
    if (requestedOrgId && !orgId) {
      return sendError(res, 'NOT_FOUND', 'Organization not found or SSO not configured', 404);
    }

    const platformSettings = await PlatformSettingsService.getOrCreate();
    let org: { id: string; slug: string; ssoEnabled: boolean; ssoLoginUrl?: string | null; ssoEntityId?: string | null } | null =
      null;

    if (orgId && orgId === platformSettings.id) {
      org = {
        id: platformSettings.id,
        slug: 'platform',
        ssoEnabled: platformSettings.ssoEnabled,
        ssoLoginUrl: platformSettings.ssoLoginUrl,
        ssoEntityId: platformSettings.ssoEntityId,
      };
    } else if (orgId) {
      org = await prisma.organization.findUnique({ where: { id: orgId } });
    } else if (slug === 'platform') {
      org = {
        id: platformSettings.id,
        slug: 'platform',
        ssoEnabled: platformSettings.ssoEnabled,
        ssoLoginUrl: platformSettings.ssoLoginUrl,
        ssoEntityId: platformSettings.ssoEntityId,
      };
    } else if (slug) {
      org = await prisma.organization.findUnique({ where: { slug } });
    } else if (email && email.includes('@')) {
      const domain = email.split('@')[1].toLowerCase();
      const platformSso = await PlatformSettingsService.findEnabledSsoForDomain(domain);
      if (platformSso) {
        org = {
          id: platformSso.id,
          slug: 'platform',
          ssoEnabled: platformSso.ssoEnabled,
          ssoLoginUrl: platformSso.ssoLoginUrl,
          ssoEntityId: platformSso.ssoEntityId,
        };
      } else {
        org = await OrgDomainsService.findSsoOrgForDomain(domain);
      }
    }

    if (!org) {
      return sendError(res, 'NOT_FOUND', 'Organization not found or SSO not configured', 404);
    }

    if (!org.ssoEnabled) {
      return sendError(res, 'SSO_DISABLED', 'Enterprise SSO is not enabled for this organization', 403);
    }

    const hostUrl = `${req.protocol}://${req.get('host')}`;
    const relayState = org.ssoLoginUrl
      ? org.id
      : JSON.stringify({ orgId: org.id, email: email || '' });

    const result = SamlService.generateAuthnRequest(org, hostUrl, relayState);

    // If API requested JSON
    if (req.headers.accept?.includes('application/json')) {
      return sendSuccess(res, result);
    }

    // Browser navigation
    return res.redirect(result.redirectUrl);
  }

  // ai_generated_code: 60-second single-use code that carries either a session or an MFA challenge, never a JWT in the URL
  private static async issueSignInCode(
    req: Request,
    res: Response,
    user: { id: string; email: string; mfaEnabled: boolean },
    orgId: string,
    requireEnrollment: boolean
  ): Promise<{ code: string; mfaRequired: boolean }> {
    const trusted =
      user.mfaEnabled && (await MfaService.verifyTrustedDevice(user.id, req.cookies?.mfaTrustToken as string | undefined));
    const enrollmentRequired = !user.mfaEnabled && requireEnrollment;
    const mfaRequired = (user.mfaEnabled && !trusted) || enrollmentRequired;

    let accessToken: string;
    if (mfaRequired) {
      accessToken = TokenService.signMfaChallengeToken(
        user.id,
        user.email,
        enrollmentRequired ? 'mfa_enroll' : 'mfa_verify'
      );
    } else {
      const session = await AuthService.completeMfaLogin(user.id);
      if (!session) throw new Error('Account was not found.');
      res.cookie('refreshToken', session.refreshToken, COOKIE_OPTIONS);
      accessToken = session.accessToken;
    }

    const code = crypto.randomBytes(32).toString('hex');
    await prisma.ssoAuthCode.create({
      data: {
        codeHash: TokenService.hashToken(code),
        userId: user.id,
        orgId,
        accessToken,
        expiresAt: new Date(Date.now() + 60 * 1000),
      },
    });
    return { code, mfaRequired };
  }

  /**
   * Handle SAML 2.0 Assertion POST callback from IdP
   */
  public static async callback(req: Request, res: Response) {
    const samlResponse = req.body?.SAMLResponse;
    const relayState = req.body?.RelayState;

    if (!samlResponse) {
      return sendError(res, 'BAD_REQUEST', 'Missing SAMLResponse payload from Identity Provider', 400);
    }

    if (typeof samlResponse !== 'string') {
      return sendError(res, 'BAD_REQUEST', 'Invalid SAMLResponse payload', 400);
    }

    // An identity provider may send its own RelayState, such as a URL. Anything that is not an organization id is ignored.
    let orgId: string | null = null;
    if (typeof relayState === 'string' && relayState) {
      let candidate: unknown = relayState;
      try {
        candidate = JSON.parse(relayState)?.orgId;
      } catch {
        // RelayState is the plain organization id
      }
      orgId = (typeof candidate === 'string' && normalizeOrgId(candidate)) || null;
    }

    const platformSettings = await PlatformSettingsService.getOrCreate();

    if (!orgId) {
      // IdP-initiated SSO: resolve organization by assertion Issuer URI
      const assertionIssuer = SamlService.extractIssuerFromResponse(samlResponse);
      if (assertionIssuer) {
        if (platformSettings.ssoEnabled && platformSettings.ssoEntityId === assertionIssuer) {
          orgId = platformSettings.id;
        } else {
          const matchedOrg = await prisma.organization.findFirst({
            where: { ssoEnabled: true, ssoEntityId: assertionIssuer },
          });
          orgId = matchedOrg?.id || null;
        }
      }
      if (!orgId) {
        // Fallback only when a single SSO-enabled org exists
        const enabledOrgs = await prisma.organization.findMany({
          where: { ssoEnabled: true },
          take: 2,
          select: { id: true },
        });
        if (enabledOrgs.length === 1 && !platformSettings.ssoEnabled) {
          orgId = enabledOrgs[0].id;
        }
      }
    }

    if (!orgId) {
      return sendError(res, 'BAD_REQUEST', 'Unable to determine target organization for SAML assertion', 400);
    }

    const frontendUrl = (env.CORS_ORIGIN || 'http://localhost:4200')
      .split(',')[0]
      .trim()
      .replace(/\/$/, '');

    try {
      const hostUrl = `${req.protocol}://${req.get('host')}`;

      if (orgId === platformSettings.id) {
        if (!platformSettings.ssoEnabled) {
          return sendError(res, 'SSO_DISABLED', 'Platform SSO is not enabled', 403);
        }

        const identity = await SamlService.parseSamlResponse(
          samlResponse,
          platformSettings.ssoLoginUrl ? platformSettings.ssoEntityId : null,
          platformSettings.ssoCert,
          {
            orgId: platformSettings.id,
            expectedAudience: `${hostUrl}/api/v1/auth/sso/metadata/${platformSettings.id}`,
            expectedRecipient: `${hostUrl}/api/v1/auth/sso/callback`,
          }
        );
        const platformUser = await SamlService.processPlatformSsoIdentity(identity, platformSettings);
        await prisma.platformAuditLog.create({
          data: {
            actorId: platformUser.id,
            action: 'PLATFORM_SSO_LOGIN',
            entityType: 'User',
            entityId: platformUser.id,
            payload: { email: platformUser.email },
          },
        });

        const { code, mfaRequired } = await SsoController.issueSignInCode(
          req,
          res,
          platformUser,
          platformSettings.id,
          platformSettings.requireMfa
        );
        return res.redirect(
          `${frontendUrl}/login/sso-callback?code=${encodeURIComponent(code)}&orgId=${encodeURIComponent(
            platformSettings.id
          )}&platform=1${mfaRequired ? '&mfa=1' : ''}`
        );
      }

      const org = await prisma.organization.findUnique({ where: { id: orgId } });
      if (!org || !org.ssoEnabled) {
        return sendError(res, 'SSO_DISABLED', 'SSO is not enabled for this organization', 403);
      }

      const identity = await SamlService.parseSamlResponse(
        samlResponse,
        org.ssoLoginUrl ? org.ssoEntityId : null,
        org.ssoCert,
        {
          orgId: org.id,
          expectedAudience: `${hostUrl}/api/v1/auth/sso/metadata/${org.id}`,
          expectedRecipient: `${hostUrl}/api/v1/auth/sso/callback`,
        }
      );
      const authResult = await SamlService.processSsoIdentity(identity, org.id);
      await AuditService.logSafe({
        orgId: org.id,
        userId: authResult.user.id,
        action: 'SSO_LOGIN',
        entityType: 'User',
        entityId: authResult.user.id,
        payload: { email: authResult.user.email },
      });

      // The organization's MFA policy is enforced by its identity provider; a user's own MFA always applies
      const { code } = await SsoController.issueSignInCode(req, res, authResult.user, org.id, false);
      const redirectTarget = `${frontendUrl}/login/sso-callback?code=${encodeURIComponent(
        code
      )}&orgId=${encodeURIComponent(org.id)}`;

      return res.redirect(redirectTarget);
    } catch (err: any) {
      console.error('[SSO Callback Error]', err);
      return res.redirect(
        `${frontendUrl}/login?error=${encodeURIComponent(err.message || 'SSO Authentication failed')}`
      );
    }
  }

  /**
   * Return Service Provider XML Metadata for customer IdP setup
   */
  public static async getSpMetadata(req: Request, res: Response) {
    const orgId = normalizeOrgId(req.params.orgId);
    if (!orgId) {
      return sendError(res, 'NOT_FOUND', 'SSO metadata target not found', 404);
    }
    const hostUrl = `${req.protocol}://${req.get('host')}`;
    const platformSettings = await PlatformSettingsService.getOrCreate();
    if (orgId !== platformSettings.id) {
      const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true } });
      if (!org) {
        return sendError(res, 'NOT_FOUND', 'SSO metadata target not found', 404);
      }
    }

    const metadataXml = SamlService.generateSpMetadata(orgId, hostUrl);
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `inline; filename="leaddesk-sp-metadata-${orgId}.xml"`);
    return res.status(200).send(metadataXml);
  }

  /**
   * ai_generated_code: Exchange single-use 60-second SSO auth code for access token over POST
   */
  public static async exchangeCode(req: Request, res: Response) {
    const code = String(req.body?.code || '').trim();
    if (!code) {
      return sendError(res, 'BAD_REQUEST', 'SSO authorization code is required', 400);
    }

    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const record = await prisma.ssoAuthCode.findUnique({ where: { codeHash } });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      return sendError(res, 'UNAUTHORIZED', 'SSO authorization code is invalid or expired', 401);
    }

    const consumed = await prisma.ssoAuthCode.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (consumed.count !== 1) {
      return sendError(res, 'UNAUTHORIZED', 'SSO authorization code is invalid or expired', 401);
    }

    const platformSettings = await PlatformSettingsService.getOrCreate();
    const isPlatform = record.orgId === platformSettings.id;
    const user = await prisma.user.findUnique({
      where: { id: record.userId },
      select: { id: true, email: true, mfaEnabled: true, platformRole: true },
    });

    if (user) {
      const verifyChallenge = TokenService.verifyMfaChallengeToken(record.accessToken, 'mfa_verify');
      const enrollChallenge = TokenService.verifyMfaChallengeToken(record.accessToken, 'mfa_enroll');
      const challengePayload = verifyChallenge || enrollChallenge;
      if (challengePayload) {
        const rememberDeviceDays = await MfaService.getAllowedRememberDays(user.id);
        return sendSuccess(res, {
          mfaRequired: true,
          mfaEnrollmentRequired: Boolean(enrollChallenge),
          mfaChallengeToken: record.accessToken,
          rememberDeviceAllowed: rememberDeviceDays > 0,
          rememberDeviceDays,
          orgId: isPlatform ? null : record.orgId,
          platform: isPlatform,
        });
      }
    }

    return sendSuccess(res, {
      accessToken: record.accessToken,
      orgId: isPlatform ? null : record.orgId,
      platform: isPlatform,
    });
  }

  /**
   * Enterprise SSO Sandbox Simulator (Test connection without live IdP)
   */
  public static async testSimulator(req: Request, res: Response) {
    // ai_generated_code: Strictly disable SAML mock simulator in production deployments
    if (env.NODE_ENV === 'production') {
      return sendError(res, 'NOT_FOUND', 'SSO sandbox simulator is disabled in production', 404);
    }
    const orgId = req.query.orgId as string;
    const relayState = req.query.relayState as string;

    if (!orgId) {
      return sendError(res, 'BAD_REQUEST', 'Missing orgId query parameter', 400);
    }

    const platformSettings = await PlatformSettingsService.getOrCreate();
    const org =
      orgId === platformSettings.id
        ? {
            id: platformSettings.id,
            name: 'Platform Administration',
            domain: platformSettings.domain,
          }
        : await prisma.organization.findUnique({
            where: { id: orgId },
            select: { id: true, name: true, domain: true },
          });
    if (!org) {
      return sendError(res, 'NOT_FOUND', 'Organization not found', 404);
    }

    const safeRelayState = relayState || JSON.stringify({ orgId: org.id });
    let defaultEmail = `sso.engineer@${org.domain || 'company.com'}`;
    try {
      const parsedRelay = JSON.parse(safeRelayState);
      if (typeof parsedRelay?.email === 'string' && parsedRelay.email.trim()) {
        const input = parsedRelay.email.trim().toLowerCase();
        defaultEmail = input.includes('@') ? input : `sso.engineer@${input}`;
      }
    } catch {
      // Ignore non-JSON relayState
    }

    const nonce = crypto.randomBytes(16).toString('base64');

    // HTML test simulator allowing admin/developer to test SAML assertion exchange
    const html = `<!DOCTYPE html>
<html>
<head>
  <title>Nxt Work Suite SSO Sandbox Simulator</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #1e293b; padding: 2rem; border-radius: 12px; border: 1px solid #334155; width: 440px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    h2 { margin-top: 0; color: #38bdf8; font-size: 1.25rem; }
    label { display: block; margin: 0.75rem 0 0.25rem; font-size: 0.85rem; color: #94a3b8; }
    input { width: 100%; box-sizing: border-box; padding: 0.6rem 0.75rem; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #fff; }
    button { margin-top: 1.25rem; width: 100%; padding: 0.75rem; border-radius: 6px; border: none; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; transition: 0.2s; }
    button:hover { background: #1d4ed8; }
    .badge { display: inline-block; padding: 0.2rem 0.5rem; background: #0369a1; border-radius: 4px; font-size: 0.75rem; color: #e0f2fe; margin-bottom: 1rem; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">SAML 2.0 Mock IdP Sandbox</div>
    <h2>Simulate Single Sign-On</h2>
    <p style="font-size: 0.875rem; color: #cbd5e1; margin-bottom: 1rem;">
      Simulate an identity assertion response from <strong>${escapeHtml(org.name)}</strong> identity provider.
    </p>
    <form method="POST" action="/api/v1/auth/sso/callback" id="simForm">
      <label>Email Address</label>
      <input type="email" id="emailInput" value="${escapeHtml(defaultEmail)}" required />
      
      <label>Full Name</label>
      <input type="text" id="nameInput" value="Enterprise Pilot User" required />

      <input type="hidden" name="SAMLResponse" id="samlResponseField" />
      <input type="hidden" name="RelayState" value="${escapeHtml(safeRelayState)}" />

      <button type="submit">Sign In via Simulated SAML &rarr;</button>
    </form>
  </div>

  <script nonce="${nonce}">
    function escapeXml(str) {
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
    }

    document.getElementById('simForm').addEventListener('submit', function() {
      const email = escapeXml(document.getElementById('emailInput').value.trim());
      const name = document.getElementById('nameInput').value.trim();
      const parts = name.split(/\\s+/);
      const first = escapeXml(parts[0] || 'Enterprise');
      const last = escapeXml(parts.slice(1).join(' ') || 'User');
      const safeName = escapeXml(name);

      const xml = '<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Version="2.0">' +
        '<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>' +
        '<saml:Assertion Version="2.0">' +
          '<saml:Issuer>http://mock-idp.leaddesk.internal</saml:Issuer>' +
          '<saml:Subject>' +
            '<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">' + email + '</saml:NameID>' +
          '</saml:Subject>' +
          '<saml:AttributeStatement>' +
            '<saml:Attribute Name="email"><saml:AttributeValue>' + email + '</saml:AttributeValue></saml:Attribute>' +
            '<saml:Attribute Name="firstName"><saml:AttributeValue>' + first + '</saml:AttributeValue></saml:Attribute>' +
            '<saml:Attribute Name="lastName"><saml:AttributeValue>' + last + '</saml:AttributeValue></saml:Attribute>' +
            '<saml:Attribute Name="displayName"><saml:AttributeValue>' + safeName + '</saml:AttributeValue></saml:Attribute>' +
          '</saml:AttributeStatement>' +
        '</saml:Assertion>' +
      '</samlp:Response>';

      const bytes = new TextEncoder().encode(xml);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      document.getElementById('samlResponseField').value = btoa(binary);
    });
  </script>
</body>
</html>`;

    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'`
    );
    res.setHeader('Content-Type', 'text/html');
    return res.status(200).send(html);
  }
}

import crypto from 'crypto';
import zlib from 'zlib';
import bcrypt from 'bcryptjs';
import {
  DOMParser,
  Document as XmlDocument,
  Element as XmlElement,
  Node as XmlNode,
} from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { prisma } from '../../../common/prisma';
import { env } from '../../../config/env';
import { TokenService } from '../token.service';
import { OrgDomainsService } from '../../organizations/org-domains.service';
import { SamlIdentity, SsoInitiateResult } from './sso.types';

const CLOCK_SKEW_MS = 5 * 60 * 1000;

function normalizePemCert(rawCert: string): string {
  const trimmed = rawCert.trim();
  if (trimmed.includes('-----BEGIN CERTIFICATE-----')) {
    return trimmed;
  }
  const cleanBase64 = trimmed.replace(/\s+/g, '');
  const lines = cleanBase64.match(/.{1,64}/g) || [cleanBase64];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

function getElementsByLocalName(root: XmlDocument | XmlElement, localName: string): XmlElement[] {
  const target = localName.toLowerCase();
  const result: XmlElement[] = [];
  const visit = (node: XmlNode) => {
    if (node.nodeType === 1) {
      const el = node as XmlElement;
      const elLocal = (el.localName || el.nodeName.split(':').pop() || '').toLowerCase();
      if (elLocal === target) {
        result.push(el);
      }
    }
    const children = node.childNodes;
    if (children) {
      for (let i = 0; i < children.length; i++) {
        const child = children.item(i);
        if (child) visit(child);
      }
    }
  };
  visit(root);
  return result;
}

export class SamlService {
  /**
   * Generates SAML 2.0 AuthN Request XML and destination URL
   */
  public static generateAuthnRequest(
    org: { id: string; slug: string; ssoLoginUrl?: string | null; ssoEntityId?: string | null },
    hostUrl: string,
    relayState?: string
  ): SsoInitiateResult {
    const requestId = '_' + crypto.randomBytes(16).toString('hex');
    const issueInstant = new Date().toISOString();
    const spEntityId = `${hostUrl}/api/v1/auth/sso/metadata/${org.id}`;
    const acsUrl = `${hostUrl}/api/v1/auth/sso/callback`;

    // Standard SAML 2.0 AuthnRequest
    const authnXml = `<?xml version="1.0" encoding="UTF-8"?>
<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"
  xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"
  ID="${requestId}"
  Version="2.0"
  IssueInstant="${issueInstant}"
  Destination="${org.ssoLoginUrl || ''}"
  AssertionConsumerServiceURL="${acsUrl}"
  ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">
  <saml:Issuer>${spEntityId}</saml:Issuer>
  <samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true"/>
</samlp:AuthnRequest>`.trim();

    const safeRelayState = relayState || org.id;

    // ai_generated_code: Persist AuthnRequest ID for InResponseTo correlation on SAML callback
    prisma.samlAuthRequest
      .create({
        data: {
          requestId,
          orgId: org.id,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      })
      .catch(() => {});

    if (!org.ssoLoginUrl) {
      if (env.NODE_ENV === 'production') {
        throw new Error('SSO Identity Provider Login URL is required in production.');
      }
      // Sandbox / Mock simulation mode (non-production only)
      const base64Request = Buffer.from(authnXml).toString('base64');
      return {
        redirectUrl: `${hostUrl}/api/v1/auth/sso/test-simulator?orgId=${org.id}&relayState=${encodeURIComponent(safeRelayState)}`,
        samlRequest: base64Request,
        relayState: safeRelayState,
        isMock: true,
      };
    }

    // SAML 2.0 HTTP-Redirect Binding requires raw DEFLATE compression before Base64
    const deflatedRequest = zlib.deflateRawSync(Buffer.from(authnXml, 'utf8')).toString('base64');
    const separator = org.ssoLoginUrl.includes('?') ? '&' : '?';
    const redirectUrl = `${org.ssoLoginUrl}${separator}SAMLRequest=${encodeURIComponent(deflatedRequest)}&RelayState=${encodeURIComponent(safeRelayState)}`;

    return {
      redirectUrl,
      samlRequest: deflatedRequest,
      relayState: safeRelayState,
      isMock: false,
    };
  }

  /**
   * Generates standard SAML 2.0 Service Provider Metadata XML
   */
  public static generateSpMetadata(orgId: string, hostUrl: string): string {
    const entityId = `${hostUrl}/api/v1/auth/sso/metadata/${orgId}`;
    const acsUrl = `${hostUrl}/api/v1/auth/sso/callback`;

    return `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata"
  entityID="${entityId}">
  <md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:persistent</md:NameIDFormat>
    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"
      Location="${acsUrl}"
      index="1" isDefault="true"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>`.trim();
  }

  /**
   * Extract Issuer URI from a Base64-encoded SAMLResponse (used for IdP-initiated SSO org lookup)
   */
  public static extractIssuerFromResponse(rawSamlResponse: string): string | null {
    try {
      const xml = Buffer.from(rawSamlResponse, 'base64').toString('utf8');
      const doc = new DOMParser().parseFromString(xml, 'text/xml');
      const issuers = getElementsByLocalName(doc, 'Issuer');
      return issuers[0]?.textContent?.trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Parses and validates standard SAML 2.0 Response XML (Base64 encoded)
   */
  public static async parseSamlResponse(
    rawSamlResponse: string,
    expectedIssuer?: string | null,
    expectedCert?: string | null,
    options?: { orgId?: string; expectedAudience?: string; expectedRecipient?: string }
  ): Promise<SamlIdentity> {
    let xml: string;
    try {
      xml = Buffer.from(rawSamlResponse, 'base64').toString('utf8');
    } catch {
      throw new Error('Invalid base64 encoding on SAML response');
    }

    const parser = new DOMParser();
    const fullDoc = parser.parseFromString(xml, 'text/xml');

    // Check SAML StatusCode (supports samlp:, saml2p:, or default namespace)
    const statusCodes = getElementsByLocalName(fullDoc, 'StatusCode');
    const isSuccess = statusCodes.some(
      (el) => el.getAttribute('Value') === 'urn:oasis:names:tc:SAML:2.0:status:Success'
    );
    if (!isSuccess) {
      const statusMsgEl = getElementsByLocalName(fullDoc, 'StatusMessage')[0];
      const msg = statusMsgEl?.textContent?.trim() || 'SAML authentication failed at Identity Provider';
      throw new Error(`SAML IdP Error: ${msg}`);
    }

    // ai_generated_code: Require X.509 certificate and valid XML signature for all real SAML assertions
    if (!expectedCert || !expectedCert.trim()) {
      throw new Error('SAML X.509 certificate is required to verify Identity Provider assertions.');
    }

    // Determine which XML document/subtree is trusted (signature-verified if ssoCert is configured)
    let claimDoc: XmlDocument = fullDoc;
    if (expectedCert && expectedCert.trim()) {
      const normalizedCert = normalizePemCert(expectedCert);
      const sig = new SignedXml({ publicCert: normalizedCert });
      const signatures = sig.findSignatures(fullDoc as any);
      if (!signatures || signatures.length === 0) {
        throw new Error('SAML signature missing: organization requires signed SAML assertions');
      }

      let verified = false;
      let lastError: string | null = null;
      for (const sigNode of signatures) {
        try {
          const verifier = new SignedXml({ publicCert: normalizedCert });
          verifier.loadSignature(sigNode as any);
          if (verifier.checkSignature(xml)) {
            const signedRefs = verifier.getSignedReferences();
            if (signedRefs.length > 0) {
              claimDoc = parser.parseFromString(signedRefs[0], 'text/xml');
              verified = true;
              break;
            }
          }
        } catch (e: any) {
          lastError = e?.message || 'Signature verification failed';
        }
      }

      if (!verified) {
        throw new Error(`Invalid SAML XML signature${lastError ? `: ${lastError}` : ''}`);
      }
    }

    // ai_generated_code: Validate InResponseTo against stored SamlAuthRequest when present
    const responseEl = getElementsByLocalName(fullDoc, 'Response')[0];
    const inResponseTo = responseEl?.getAttribute('InResponseTo')?.trim();
    if (inResponseTo && options?.orgId) {
      const authReq = await prisma.samlAuthRequest.findUnique({ where: { requestId: inResponseTo } });
      if (!authReq || authReq.orgId !== options.orgId || authReq.usedAt || authReq.expiresAt < new Date()) {
        throw new Error('SAML InResponseTo check failed: unknown, expired, or already consumed AuthnRequest.');
      }
      await prisma.samlAuthRequest.update({ where: { id: authReq.id }, data: { usedAt: new Date() } });
    }

    // ai_generated_code: Enforce Assertion ID replay protection so captured assertions cannot be reused
    const assertionEl = getElementsByLocalName(claimDoc, 'Assertion')[0] || getElementsByLocalName(fullDoc, 'Assertion')[0];
    const assertionId = assertionEl?.getAttribute('ID')?.trim() || responseEl?.getAttribute('ID')?.trim();
    if (assertionId && options?.orgId) {
      const existingReplay = await prisma.samlAssertionReplay.findUnique({ where: { assertionId } });
      if (existingReplay) {
        throw new Error('SAML assertion replay detected: this assertion has already been processed.');
      }
      await prisma.samlAssertionReplay.create({
        data: {
          assertionId,
          orgId: options.orgId,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
    }

    // ai_generated_code: Validate AudienceRestriction and SubjectConfirmationData Recipient when present
    if (options?.expectedAudience) {
      const audiences = getElementsByLocalName(claimDoc, 'Audience').map((el) => el.textContent?.trim()).filter(Boolean);
      if (audiences.length > 0 && !audiences.includes(options.expectedAudience)) {
        throw new Error(`SAML AudienceRestriction mismatch. Expected ${options.expectedAudience}`);
      }
    }
    if (options?.expectedRecipient) {
      const confirmData = getElementsByLocalName(claimDoc, 'SubjectConfirmationData')[0];
      const recipient = confirmData?.getAttribute('Recipient')?.trim();
      if (recipient && recipient !== options.expectedRecipient) {
        throw new Error(`SAML Recipient mismatch. Expected ${options.expectedRecipient}`);
      }
    }

    // Validate Assertion Conditions (NotBefore / NotOnOrAfter) when present
    const conditions = getElementsByLocalName(claimDoc, 'Conditions')[0];
    if (conditions) {
      const now = Date.now();
      const notBefore = conditions.getAttribute('NotBefore');
      const notOnOrAfter = conditions.getAttribute('NotOnOrAfter');
      if (notBefore && now + CLOCK_SKEW_MS < Date.parse(notBefore)) {
        throw new Error('SAML assertion is not yet valid (NotBefore check failed)');
      }
      if (notOnOrAfter && now - CLOCK_SKEW_MS >= Date.parse(notOnOrAfter)) {
        throw new Error('SAML assertion has expired (NotOnOrAfter check failed)');
      }
    }

    // Extract Issuer (preferring verified subtree, falling back to response Issuer)
    const issuerEl =
      getElementsByLocalName(claimDoc, 'Issuer')[0] ||
      getElementsByLocalName(fullDoc, 'Issuer')[0];
    const issuer = issuerEl?.textContent?.trim() || undefined;

    if (expectedIssuer && issuer && expectedIssuer.toLowerCase().trim() !== issuer.toLowerCase()) {
      throw new Error(`SAML Issuer mismatch. Expected ${expectedIssuer}, received ${issuer}`);
    }

    // Extract NameID
    const nameIdEl = getElementsByLocalName(claimDoc, 'NameID')[0];
    const nameId = nameIdEl?.textContent?.trim() || '';

    // Build case-insensitive attribute map from verified DOM
    const attrMap = new Map<string, string>();
    const attributes = getElementsByLocalName(claimDoc, 'Attribute');
    for (const attr of attributes) {
      const name = attr.getAttribute('Name')?.trim();
      if (!name) continue;
      const valueEl = getElementsByLocalName(attr, 'AttributeValue')[0];
      const val = valueEl?.textContent?.trim();
      if (val) {
        attrMap.set(name.toLowerCase(), val);
      }
    }

    const getAttr = (names: string[]): string | undefined => {
      for (const name of names) {
        const val = attrMap.get(name.toLowerCase());
        if (val) return val;
      }
      return undefined;
    };

    const email =
      getAttr([
        'email',
        'User.Email',
        'mail',
        'Primary Email',
        'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
        'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn',
        'urn:oid:0.9.2342.19200300.100.1.3',
      ]) ||
      (nameId.includes('@') ? nameId : undefined);

    if (!email) {
      throw new Error('Could not extract email address from SAML response NameID or Attributes');
    }

    const firstName = getAttr([
      'firstName',
      'first_name',
      'givenName',
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname',
    ]);
    const lastName = getAttr([
      'lastName',
      'last_name',
      'surname',
      'sn',
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname',
    ]);
    const displayName =
      getAttr([
        'displayName',
        'name',
        'http://schemas.microsoft.com/identity/claims/displayname',
        'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
      ]) ||
      (firstName && lastName ? `${firstName} ${lastName}` : firstName || email.split('@')[0]);

    return {
      email: email.toLowerCase(),
      nameId,
      issuer,
      displayName,
      firstName,
      lastName,
      externalId: nameId || email.toLowerCase(),
    };
  }

  /**
   * Provisions or syncs user and membership upon successful SSO assertion
   */
  public static async processSsoIdentity(identity: SamlIdentity, orgId: string) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      include: {
        workspaces: {
          orderBy: { createdAt: 'asc' },
          take: 1,
        },
      },
    });

    if (!org || org.status !== 'ACTIVE') {
      throw new Error('Target organization not found');
    }

    // ai_generated_code: a tenant's identity provider may only assert identities in DNS-verified tenant domains
    if (!(await OrgDomainsService.ownsEmailDomain(org.id, identity.email))) {
      throw new Error(
        `Domain @${OrgDomainsService.emailDomain(identity.email)} is not verified for SSO access to ${org.name}.`
      );
    }

    // Find or create User
    let user = await prisma.user.findUnique({
      where: { email: identity.email },
    });

    if (!user) {
      // Auto-provision user
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const passwordHash = await bcrypt.hash(randomPassword, 10);
      user = await prisma.user.create({
        data: {
          email: identity.email,
          displayName: identity.displayName || identity.email.split('@')[0],
          passwordHash,
          isActive: true,
          emailVerifiedAt: new Date(),
          externalId: identity.externalId || identity.nameId,
        },
      });
    } else {
      // Ensure user is active
      if (!user.isActive) {
        throw new Error('Account has been deactivated. Please contact your Enterprise Administrator.');
      }
      // ai_generated_code: tenant SSO must not bypass the platform administrator sign-in policy
      if (user.platformRole !== 'NONE') {
        throw new Error('Platform administrators must sign in through platform sign-in.');
      }
      // Update externalId if missing
      if (!user.externalId && identity.externalId) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: { externalId: identity.externalId },
        });
      }
      // ai_generated_code: whoever registered this address never proved it, so their password stops working here
      if (!user.emailVerifiedAt) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: {
            emailVerifiedAt: new Date(),
            passwordHash: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
          },
        });
      }
    }

    // Ensure OrgMembership exists
    let membership = await prisma.orgMembership.findUnique({
      where: {
        orgId_userId: {
          orgId: org.id,
          userId: user.id,
        },
      },
    });

    if (!membership) {
      // Automated provisioning of Member role
      membership = await prisma.orgMembership.create({
        data: {
          orgId: org.id,
          userId: user.id,
          role: 'MEMBER',
          isActive: true,
        },
      });
    } else if (!membership.isActive) {
      // ai_generated_code: signing in must not undo an administrator or SCIM offboarding
      throw new Error('Your access to this organization has been deactivated. Please contact your administrator.');
    }

    // The controller issues the session after the user's own MFA check
    return {
      user: {
        id: user.id,
        email: user.email,
        mfaEnabled: user.mfaEnabled,
        displayName: user.displayName,
        timezone: user.timezone,
        orgId: org.id,
        orgName: org.name,
        role: membership.role,
      },
    };
  }

  // ai_generated_code: Platform SSO may only sign in an existing active SUPER_ADMIN; never JIT-create users or tenant memberships
  public static async processPlatformSsoIdentity(
    identity: SamlIdentity,
    settings: { id: string; allowedDomains: string[]; domain?: string | null }
  ) {
    const emailDomain = identity.email.split('@')[1]?.toLowerCase();
    const allowed = [
      ...(settings.domain ? [settings.domain.toLowerCase()] : []),
      ...(settings.allowedDomains || []).map((d) => d.toLowerCase()),
    ];
    if (allowed.length > 0 && (!emailDomain || !allowed.includes(emailDomain))) {
      throw new Error(`Domain @${emailDomain || 'unknown'} is not authorized for platform SSO.`);
    }

    const user = await prisma.user.findUnique({
      where: { email: identity.email.toLowerCase().trim() },
    });

    if (!user || user.platformRole !== 'SUPER_ADMIN') {
      throw new Error('Platform SSO is limited to the existing platform super admin account.');
    }
    if (!user.isActive) {
      throw new Error('Account has been deactivated. Please contact your Enterprise Administrator.');
    }

    if (!user.externalId && identity.externalId) {
      await prisma.user.update({
        where: { id: user.id },
        data: { externalId: identity.externalId },
      });
    }

    return user;
  }
}

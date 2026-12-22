export interface JwtUserPayload {
  userId: string;
  email: string;
  purpose?: 'mfa_verify' | 'mfa_enroll';
  iat?: number;
}

export type MfaChallengePurpose = 'mfa_verify' | 'mfa_enroll';

declare global {
  namespace Express {
    interface Request {
      user?: JwtUserPayload;
    }
  }
}

import { Router } from 'express';
import { AuthController } from './auth.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { ssoRouter } from './sso/sso.router';
import { mfaRouter } from './mfa/mfa.router';

const router = Router();

router.use('/sso', ssoRouter);
router.use('/mfa', mfaRouter);
router.post('/register', AuthController.register);
router.post('/login', AuthController.login);
router.post('/resend-verification', AuthController.resendVerification);
router.post('/forgot-password', AuthController.forgotPassword);
router.post('/reset-password', AuthController.resetPassword);
router.post('/refresh', AuthController.refresh);
router.post('/logout', AuthController.logout);
router.get('/me', authenticateJwt, AuthController.getProfile);
router.post('/change-password', authenticateJwt, AuthController.changePassword);
router.get('/extension-token', authenticateJwt, AuthController.getExtensionTokenStatus);
router.post('/extension-token/generate', authenticateJwt, AuthController.generateExtensionToken);
router.delete('/extension-token', authenticateJwt, AuthController.revokeExtensionToken);

export const authRouter = router;

import { Router } from 'express';
import { MfaController } from './mfa.controller';
import { authenticateJwt } from '../../../common/middleware/auth.middleware';

const router = Router();

router.get('/status', authenticateJwt, MfaController.getStatus);
router.post('/setup', MfaController.initiateSetup);
router.post('/verify-setup', MfaController.verifySetup);
router.post('/verify-login', MfaController.verifyLogin);
router.post('/backup-codes/regenerate', authenticateJwt, MfaController.regenerateBackupCodes);
router.post('/disable', authenticateJwt, MfaController.disable);
router.delete('/trusted-devices/:id', authenticateJwt, MfaController.revokeTrustedDevice);
router.delete('/trusted-devices', authenticateJwt, MfaController.revokeAllTrustedDevices);

export const mfaRouter = router;

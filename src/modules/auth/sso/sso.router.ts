import { Router } from 'express';
import { SsoController } from './sso.controller';

const router = Router();

router.get('/lookup', SsoController.lookup);
router.get('/initiate', SsoController.initiate);
router.post('/initiate', SsoController.initiate);
router.post('/callback', SsoController.callback);
// ai_generated_code: Exchange one-time SSO authorization code for session access token
router.post('/exchange', SsoController.exchangeCode);
router.get('/metadata/:orgId', SsoController.getSpMetadata);
router.get('/test-simulator', SsoController.testSimulator);

export const ssoRouter = router;

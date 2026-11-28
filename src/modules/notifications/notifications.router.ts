import { Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { NotificationsController } from './notifications.controller';

const router = Router();

// Public VAPID key retrieval
router.get('/vapid-public-key', NotificationsController.getPublicKey);

// Authenticated notification endpoints
router.use(authenticateJwt, requirePermission('notifications:use'));
router.get('/stream', NotificationsController.stream);
router.get('/preferences', NotificationsController.getPreferences);
router.put('/preferences', NotificationsController.updatePreferences);
router.get('/devices', NotificationsController.listDevices);
router.patch('/devices/:id', NotificationsController.renameDevice);
router.delete('/devices/:id', NotificationsController.deleteDevice);
router.post('/devices/:id/test', NotificationsController.testDevice);
router.get('/pairing-qr', NotificationsController.getPairingQr);
router.get('/logs', NotificationsController.getLogs);
router.post('/subscribe', NotificationsController.subscribe);
router.post('/unsubscribe', NotificationsController.unsubscribe);
router.get('/', NotificationsController.list);
router.patch('/:id/read', NotificationsController.markRead);
router.post('/read-all', NotificationsController.markAllRead);
router.post('/test', NotificationsController.sendTest);

export { router as notificationsRouter };

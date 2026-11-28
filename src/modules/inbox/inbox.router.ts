import { Router } from 'express';
import { InboxController } from './inbox.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';

const router = Router();

// All inbox endpoints require authentication + RBAC
router.use(authenticateJwt, requirePermission('inbox:access'));

router.post('/', InboxController.create);
router.get('/', InboxController.list);
router.post('/sync', InboxController.sync);
router.post('/decompose', InboxController.decompose);
router.post('/batch-create', InboxController.batchCreate);
router.get('/:id', InboxController.getById);
router.patch('/:id', InboxController.update);
router.post('/:id/dismiss', InboxController.dismiss);
router.post('/:id/convert', InboxController.convert);

export const inboxRouter = router;

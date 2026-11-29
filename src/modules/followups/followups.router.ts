import { Router } from 'express';
import { FollowUpsController } from './followups.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';

const router = Router();

// All follow-up endpoints require authentication + RBAC
router.use(authenticateJwt, requirePermission('followups:access'));

router.post('/', FollowUpsController.create);
router.get('/', FollowUpsController.list);
router.get('/:id', FollowUpsController.getById);
router.patch('/:id', FollowUpsController.update);
router.post('/:id/snooze', FollowUpsController.snooze);
router.post('/:id/complete', FollowUpsController.complete);
router.post('/:id/convert-to-task', FollowUpsController.convertToTask);
router.post('/:id/nudge-email', FollowUpsController.nudgeEmail);
router.delete('/:id', FollowUpsController.delete);

export const followupsRouter = router;

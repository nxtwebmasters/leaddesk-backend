import { Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { DashboardController } from './dashboard.controller';

const router = Router();

// Protect dashboard routes with JWT + RBAC
router.use(authenticateJwt, requirePermission('dashboard:view'));

router.get('/', DashboardController.getMetrics);
router.get('/my-day', DashboardController.getMyDay);

export { router as dashboardRouter };

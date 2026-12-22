import { Router } from 'express';
import { ReportsController } from './reports.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';

export const reportsRouter = Router();

reportsRouter.use(authenticateJwt, requirePermission('reports:view'));

// GET /api/v1/reports/weekly?startDate=...&endDate=...
reportsRouter.get('/weekly', ReportsController.getWeeklyDigest);
reportsRouter.post('/weekly/email', ReportsController.emailWeeklyDigest);
reportsRouter.post('/weekly/publish', ReportsController.publishWeeklyDigest);
reportsRouter.get('/weekly/export', ReportsController.exportWeeklyDigest);

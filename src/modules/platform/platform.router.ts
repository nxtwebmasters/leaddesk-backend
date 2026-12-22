import { Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requireSuperAdmin } from './platform.middleware';
import { PlatformController } from './platform.controller';

export const platformRouter = Router();

platformRouter.use(authenticateJwt, requireSuperAdmin);

platformRouter.get('/tenants', PlatformController.listTenants);
platformRouter.post('/tenants', PlatformController.createTenant);
platformRouter.get('/tenants/:id', PlatformController.getTenant);
platformRouter.post('/tenants/:id/suspend', PlatformController.suspendTenant);
platformRouter.post('/tenants/:id/restore', PlatformController.restoreTenant);
platformRouter.post('/tenants/:id/resend-owner-invite', PlatformController.resendOwnerInvite);

platformRouter.get('/email', PlatformController.getEmailConfig);
platformRouter.put('/email', PlatformController.updateEmailConfig);
platformRouter.post('/email/test', PlatformController.testEmailConfig);
platformRouter.get('/email/logs', PlatformController.getEmailLogs);

platformRouter.get('/sso', PlatformController.getSsoConfig);
platformRouter.patch('/sso', PlatformController.updateSsoConfig);
platformRouter.post('/domain/start-verification', PlatformController.startDomainVerification);
platformRouter.post('/domain/verify', PlatformController.verifyDomainDns);

platformRouter.get('/audit', PlatformController.listAuditLogs);

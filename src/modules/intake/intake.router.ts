import { Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { IntakeController } from './intake.controller';

export const intakeRouter = Router();

intakeRouter.use(authenticateJwt, requirePermission('integrations:manage'));

// Connections usable as intake source / ticket target
intakeRouter.get('/connections', IntakeController.listConnections);
intakeRouter.post('/sources/:id/sync', IntakeController.syncSource);
intakeRouter.get('/targets/:id/options', IntakeController.listTargetOptions);

// Intake items
intakeRouter.get('/items', IntakeController.listItems);
intakeRouter.get('/items/:id', IntakeController.getItem);
intakeRouter.post('/items/:id/ignore', IntakeController.ignoreItem);
intakeRouter.post('/items/:id/restore', IntakeController.restoreItem);
intakeRouter.post('/items/:id/convert', IntakeController.convertItem);

intakeRouter.post('/links/:id/refresh', IntakeController.refreshLink);

// Conversion profiles (saved defaults: project / sprint / issue type)
intakeRouter.get('/profiles', IntakeController.listProfiles);
intakeRouter.post('/profiles', IntakeController.createProfile);
intakeRouter.patch('/profiles/:id', IntakeController.updateProfile);
intakeRouter.delete('/profiles/:id', IntakeController.deleteProfile);

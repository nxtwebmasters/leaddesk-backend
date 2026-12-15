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
// Guided conversion lookups (read-only)
intakeRouter.get('/targets/:id/fields', IntakeController.listTargetFields);
intakeRouter.get('/targets/:id/users', IntakeController.searchTargetUsers);
intakeRouter.get('/targets/:id/link-types', IntakeController.listTargetLinkTypes);

// Intake items
intakeRouter.get('/items', IntakeController.listItems);
intakeRouter.get('/items/:id', IntakeController.getItem);
intakeRouter.get('/items/:id/attachments/:index', IntakeController.getItemAttachment);
intakeRouter.post('/items/:id/ignore', IntakeController.ignoreItem);
intakeRouter.post('/items/:id/restore', IntakeController.restoreItem);
intakeRouter.post('/items/:id/convert', IntakeController.convertItem);
intakeRouter.post('/items/:id/duplicates', IntakeController.checkDuplicates);
intakeRouter.post('/items/:id/link-existing', IntakeController.linkExisting);

intakeRouter.post('/links/:id/refresh', IntakeController.refreshLink);
// Actions on a converted ticket (the Jira panel and step retries)
intakeRouter.get('/links/:id/comments', IntakeController.listLinkComments);
intakeRouter.post('/links/:id/comments', IntakeController.addLinkComment);
intakeRouter.get('/links/:id/transitions', IntakeController.listLinkTransitions);
intakeRouter.post('/links/:id/transition', IntakeController.transitionLink);
intakeRouter.post('/links/:id/attachments', IntakeController.uploadLinkAttachments);
intakeRouter.patch('/links/:id/sync', IntakeController.setLinkSync);

// Conversion profiles (saved defaults: project / sprint / issue type)
intakeRouter.get('/profiles', IntakeController.listProfiles);
intakeRouter.post('/profiles', IntakeController.createProfile);
intakeRouter.patch('/profiles/:id', IntakeController.updateProfile);
intakeRouter.delete('/profiles/:id', IntakeController.deleteProfile);

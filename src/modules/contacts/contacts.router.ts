import { Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { ContactsController } from './contacts.controller';

const router = Router();

// Protect all contact routes with JWT + RBAC
router.use(authenticateJwt, requirePermission('team:access'));

router.get('/', ContactsController.getContacts);
router.post('/', ContactsController.createContact);
router.get('/:id/dossier', ContactsController.getContactDossier);
router.get('/:id', ContactsController.getContactById);
router.patch('/:id', ContactsController.updateContact);
router.delete('/:id', ContactsController.deleteContact);

export { router as contactsRouter };

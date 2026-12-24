import { Router } from 'express';
import { TasksController } from './tasks.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';

const router = Router();

// All task endpoints require authentication + RBAC
router.use(authenticateJwt, requirePermission('tasks:access'));

router.post('/', TasksController.create);
router.post('/bulk-status', TasksController.bulkUpdateStatus);
router.get('/', TasksController.list);
router.get('/:id', TasksController.getById);
router.patch('/:id', TasksController.update);
router.patch('/:id/status', TasksController.updateStatus);
router.post('/:id/sync', TasksController.syncToExternal);
router.delete('/:id', TasksController.delete);
router.post('/:id/restore', TasksController.restore);

// Subtasks
router.post('/:id/subtasks', TasksController.addSubtask);
router.patch('/:id/subtasks/:subtaskId', TasksController.updateSubtask);
router.delete('/:id/subtasks/:subtaskId', TasksController.deleteSubtask);

export const tasksRouter = router;

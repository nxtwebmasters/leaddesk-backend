import { Router } from 'express';
import { SearchController } from './search.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';

export const searchRouter = Router();

searchRouter.use(authenticateJwt, requirePermission('search:use'));

// GET /api/v1/search?q=...&limit=20
searchRouter.get('/', SearchController.search);

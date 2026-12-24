import { NextFunction, Request, Response, Router } from 'express';
import multer from 'multer';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { AttachmentsController } from './attachments.controller';
import { sendError } from '../../common/response';

const router = Router();

// Memory storage for fast buffering into StorageProvider
const upload = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8', // keeps file names that are not plain English readable
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB limit
  },
  fileFilter: (_req, file, cb) => {
    const ext = file.originalname.split('.').pop()?.toLowerCase();
    const blockedExtensions = ['exe', 'bat', 'cmd', 'vbs', 'ps1', 'msi', 'com', 'sh'];
    if (ext && blockedExtensions.includes(ext)) {
      return cb(new Error('Executable files are blocked for security reasons'));
    }
    cb(null, true);
  },
});

// ai_generated_code: a rejected upload is the client's mistake, not a server error
function uploadFile(req: Request, res: Response, next: NextFunction) {
  upload.single('file')(req, res, (err: any) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return sendError(res, 'PAYLOAD_TOO_LARGE', 'The file is larger than 25 MB.', 413);
    return sendError(res, 'VALIDATION_ERROR', err.message || 'The file could not be uploaded.', 400);
  });
}

// Download and preview use a signed link, because <img> tags and direct browser links cannot send a token header
router.get('/:id/download', AttachmentsController.download);
router.get('/:id/view', AttachmentsController.view);

// Authenticated CRUD endpoints
router.post('/upload', authenticateJwt, requirePermission('notes:access'), uploadFile, AttachmentsController.upload);
router.get('/', authenticateJwt, requirePermission('notes:access'), AttachmentsController.list);
router.get('/:id', authenticateJwt, requirePermission('notes:access'), AttachmentsController.getById);
router.delete('/:id', authenticateJwt, requirePermission('notes:access'), AttachmentsController.delete);

export { router as attachmentsRouter };

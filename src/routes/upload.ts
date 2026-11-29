import { Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth';
import { uploadLimiter } from '../middleware/rateLimit';
import { uploadImageBuffer, uploadsEnabled } from '../lib/cloudinary';
import { HttpError, badRequest } from '../lib/errors';

const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED.has(file.mimetype)) return cb(null, true);
    cb(badRequest('Only JPEG, PNG, WebP or GIF images are allowed'));
  },
});

const router = Router();

// multipart/form-data, field name: "file"  ->  { url, width, height }
router.post('/', requireAuth, uploadLimiter, upload.single('file'), async (req, res) => {
  if (!uploadsEnabled) throw new HttpError(503, 'Image uploads are not configured');
  if (!req.file) throw badRequest('No file uploaded (field name must be "file")');
  res.status(201).json(await uploadImageBuffer(req.file.buffer));
});

export default router;

import { Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth';
import { uploadLimiter } from '../middleware/rateLimit';
import { uploadMediaBuffer, uploadsEnabled } from '../lib/cloudinary';
import { HttpError, badRequest } from '../lib/errors';

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 20 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  // Multer enforces the larger limit while streaming; the smaller image limit is checked below.
  limits: { fileSize: MAX_VIDEO_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (IMAGE_TYPES.has(file.mimetype) || VIDEO_TYPES.has(file.mimetype)) return cb(null, true);
    cb(badRequest('Only JPEG, PNG, WebP or GIF images and MP4, WebM or MOV videos are allowed'));
  },
});

const router = Router();

// multipart/form-data, field name: "file"  ->  { url, width, height, type: 'image' | 'video' }
router.post('/', requireAuth, uploadLimiter, upload.single('file'), async (req, res) => {
  if (!uploadsEnabled) throw new HttpError(503, 'Uploads are not configured');
  if (!req.file) throw badRequest('No file uploaded (field name must be "file")');

  const type = VIDEO_TYPES.has(req.file.mimetype) ? 'video' : 'image';
  if (type === 'image' && req.file.size > MAX_IMAGE_BYTES) throw badRequest('Image is too large (max 5 MB)');

  res.status(201).json(await uploadMediaBuffer(req.file.buffer, type));
});

export default router;

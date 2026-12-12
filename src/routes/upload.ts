import { Router } from 'express';
import { extname } from 'node:path';
import multer from 'multer';
import { requireAuth } from '../middleware/auth';
import { uploadLimiter } from '../middleware/rateLimit';
import { signUpload, uploadMediaBuffer, uploadsEnabled } from '../lib/cloudinary';
import { HttpError, badRequest } from '../lib/errors';

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
// Documents are accepted by file extension (browsers report an empty or odd type for .rar, .csv, ...).
const DOC_EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv', '.zip', '.rar']);
const extOf = (name: string) => extname(name).toLowerCase();

// Cloudinary free plan limits: images 10 MB, videos 100 MB, other files 10 MB.
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  // Multer enforces the largest limit while streaming; the smaller image / document limits are checked below.
  limits: { fileSize: MAX_VIDEO_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (IMAGE_TYPES.has(file.mimetype) || VIDEO_TYPES.has(file.mimetype) || DOC_EXTENSIONS.has(extOf(file.originalname))) return cb(null, true);
    cb(badRequest('Only images, MP4/WebM/MOV videos, and PDF, Word, Excel, PowerPoint, TXT, CSV, ZIP or RAR files are allowed'));
  },
});

const router = Router();

const VIDEO_TRANSFORM_RE = /^(c_crop,g_north_west,x_\d+,y_\d+,w_[1-9]\d*,h_[1-9]\d*(,ac_none)?|ac_none)$/;

// ?kind=image|video|audio&transformation=...  ->  { cloudName, apiKey, timestamp, signature, folder, allowed_formats } for a direct upload to Cloudinary
router.get('/sign', requireAuth, uploadLimiter, (req, res) => {
  if (!uploadsEnabled) throw new HttpError(503, 'Uploads are not configured');
  const kind = req.query.kind;
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio') throw badRequest('kind must be "image", "video" or "audio"');
  const rawTransform = req.query.transformation;
  let transformation: string | undefined;
  if (rawTransform !== undefined) {
    if (kind !== 'video' || typeof rawTransform !== 'string' || !VIDEO_TRANSFORM_RE.test(rawTransform)) {
      throw badRequest('Invalid video transformation');
    }
    transformation = rawTransform;
  }
  res.json(signUpload(kind, transformation));
});

// multipart/form-data, field name: "file"  ->  { url, width, height, type: 'image' | 'video' | 'file' }
router.post('/', requireAuth, uploadLimiter, upload.single('file'), async (req, res) => {
  if (!uploadsEnabled) throw new HttpError(503, 'Uploads are not configured');
  if (!req.file) throw badRequest('No file uploaded (field name must be "file")');

  const type = VIDEO_TYPES.has(req.file.mimetype) ? 'video' : IMAGE_TYPES.has(req.file.mimetype) ? 'image' : 'file';
  if (type === 'image' && req.file.size > MAX_IMAGE_BYTES) throw badRequest('Image is too large (max 10 MB)');
  if (type === 'file' && req.file.size > MAX_FILE_BYTES) throw badRequest('File is too large (max 10 MB)');

  res.status(201).json(await uploadMediaBuffer(req.file.buffer, type, 'messenger', extOf(req.file.originalname)));
});

export default router;

import { randomBytes } from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { env } from '../config/env';

export const uploadsEnabled = Boolean(
  env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET,
);

if (uploadsEnabled) {
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

export type UploadedMedia = { url: string; width: number; height: number; type: 'image' | 'video' | 'file' };

/**
 * Streams a buffer to Cloudinary. Videos get `resource_type: 'video'` (URL contains `/video/upload/`), documents
 * `resource_type: 'raw'` (`/raw/upload/`; `ext` is part of their public id so the URL keeps the file extension).
 */
export function uploadMediaBuffer(buffer: Buffer, type: 'image' | 'video' | 'file', folder = 'messenger', ext = '') {
  return new Promise<UploadedMedia>((resolve, reject) => {
    cloudinary.uploader
      .upload_stream(
        {
          folder,
          resource_type: type === 'file' ? 'raw' : type,
          ...(type === 'file' && { public_id: `${randomBytes(12).toString('hex')}${ext}` }),
          timeout: 300_000,
        },
        (err, result) => {
        if (err || !result) return reject(err ?? new Error('Upload failed'));
        resolve({ url: result.secure_url, width: result.width, height: result.height, type });
        },
      )
      .end(buffer);
  });
}

export const uploadImageBuffer = (buffer: Buffer, folder = 'messenger') => uploadMediaBuffer(buffer, 'image', folder);

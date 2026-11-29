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

export type UploadedMedia = { url: string; width: number; height: number; type: 'image' | 'video' };

/** Streams a buffer to Cloudinary. Videos get `resource_type: 'video'` (their URL contains `/video/upload/`). */
export function uploadMediaBuffer(buffer: Buffer, type: 'image' | 'video', folder = 'messenger') {
  return new Promise<UploadedMedia>((resolve, reject) => {
    cloudinary.uploader
      .upload_stream({ folder, resource_type: type, timeout: 120_000 }, (err, result) => {
        if (err || !result) return reject(err ?? new Error('Upload failed'));
        resolve({ url: result.secure_url, width: result.width, height: result.height, type });
      })
      .end(buffer);
  });
}

export const uploadImageBuffer = (buffer: Buffer, folder = 'messenger') => uploadMediaBuffer(buffer, 'image', folder);

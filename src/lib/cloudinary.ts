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

const ALLOWED_FORMATS = {
  image: 'jpg,jpeg,png,webp,gif,heic,heif',
  video: 'mp4,webm,mov',
  audio: 'webm,ogg,m4a,mp4,mp3,wav', // voice messages: uploaded as resource_type video, kept apart by their folder
};

// Built right after upload so the first chat view is a cache hit. Must match thumbUrl() in the frontend's lib/media.ts exactly.
const EAGER = {
  image: 'c_limit,w_512,h_512,q_auto,f_webp',
  video: 'so_0,c_fill,w_512,h_512,q_auto,f_jpg',
};

/** Signed parameters for a direct browser -> Cloudinary upload. The API secret never leaves the server. */
export function signUpload(kind: 'image' | 'video' | 'audio', transformation?: string) {
  const timestamp = Math.round(Date.now() / 1000);
  // Voice has no thumbnail to pre-build; its folder is how the apps tell it from a video.
  const params = kind === 'audio'
    ? { allowed_formats: ALLOWED_FORMATS.audio, folder: 'messenger/voice', timestamp }
    : {
        allowed_formats: ALLOWED_FORMATS[kind],
        eager: EAGER[kind],
        eager_async: true,
        folder: 'messenger',
        timestamp,
        ...(transformation && { transformation }),
      };
  return {
    ...params,
    cloudName: env.CLOUDINARY_CLOUD_NAME!,
    apiKey: env.CLOUDINARY_API_KEY!,
    signature: cloudinary.utils.api_sign_request(params, env.CLOUDINARY_API_SECRET!),
  };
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

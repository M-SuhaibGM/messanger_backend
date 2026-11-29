import rateLimit from 'express-rate-limit';

const base = { standardHeaders: true, legacyHeaders: false } as const;

export const globalLimiter = rateLimit({
  ...base,
  windowMs: 60_000,
  limit: 300,
  message: { message: 'Too many requests, slow down' },
});

/** Login / register / google: brute-force protection. */
export const authLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60_000,
  limit: 30,
  message: { message: 'Too many attempts, try again later' },
});

export const uploadLimiter = rateLimit({
  ...base,
  windowMs: 60_000,
  limit: 20,
  message: { message: 'Too many uploads, try again shortly' },
});

/** Sending an invite can send an email to an arbitrary address: keep it from being used to spam. */
export const inviteLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60_000,
  limit: 30,
  message: { message: 'You are sending too many invites, try again later' },
});

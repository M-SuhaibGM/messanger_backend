import type { NextFunction, Request, Response } from 'express';
import { AuthUser, verifyAccessToken } from '../lib/tokens';
import { unauthorized } from '../lib/errors';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw unauthorized('Missing token', 'TOKEN_MISSING');
  req.user = verifyAccessToken(header.slice(7));
  next();
}

/** For routes behind requireAuth. */
export const me = (req: Request): AuthUser => req.user!;

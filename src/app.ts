import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import { env } from './config/env';
import routes from './routes';
import { errorHandler, notFoundHandler } from './middleware/error';
import { globalLimiter } from './middleware/rateLimit';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1); // behind Render's proxy: needed for correct client IPs (rate limiting)
  app.use(helmet());
  app.use(compression());
  app.use(
    cors({
      origin: env.clientOrigins,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86_400,
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  if (!env.isProd) app.use(morgan('dev'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  app.use('/api', globalLimiter, routes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

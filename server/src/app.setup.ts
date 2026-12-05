import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { localBrowserOrigin, managedMode } from './auth/session';
import type { Request, Response, NextFunction } from 'express';
import { json, raw } from 'express';

/** 应用级配置。main.ts 和端到端测试共用，保证测试跑的是线上同一套校验、跨域和代理设置。 */
export function configureApp(app: NestExpressApplication): void {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  const mediaJson = json({ limit: '7mb', inflate: false });
  app.use(/^\/api\/vlogs\/[\w-]+\/episodes\/[\w-]+\/opening\/?$/, raw({
    type: ['image/png', 'image/jpeg', 'image/webp'], limit: '5mb', inflate: false,
  }));
  app.use('/internal/model-media', (req: Request, res: Response, next: NextFunction) => mediaJson(req, res, next));
  app.use(/^\/api\/(?:characters\/local\/[a-f0-9]{32}\/portrait-(?:reference|upload)|assets\/local\/scenes\/[a-f0-9]{32}\/image|local-model-jobs\/characters\/[a-f0-9]{32}\/portrait-reference)\/?$/, raw({
    type: ['image/png', 'image/jpeg', 'image/webp'], limit: '5mb', inflate: false,
  }));
  app.use(/^\/api\/assets\/local\/voices\/[a-f0-9]{32}\/reference\/?$/, raw({
    type: ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/flac', 'audio/ogg', 'audio/webm'],
    limit: '10mb',
    inflate: false,
  }));

  if (!managedMode()) app.enableCors({
    origin: (origin, callback) => callback(null, !!origin && localBrowserOrigin(origin)),
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['content-type', 'x-device-id', 'authorization', 'idempotency-key'],
  });
  if (managedMode()) app.use((req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith('/static/assets/')) res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  // 部署在 Nginx 等反向代理后面时，req.ip 取真实客户端地址，按 IP 兜底限流才有效
  app.set('trust proxy', !managedMode() || process.env.STUDIO_TRUST_PROXY === '1' ? 1 : false);
  app.enableShutdownHooks();
}

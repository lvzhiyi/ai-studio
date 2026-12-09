import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import type { Express } from 'express';
import { configureApp } from './app.setup';
import { managedMode } from './auth/session';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  configureApp(app);
  if (managedMode()) {
    const root = resolve(process.env.STUDIO_WEB_DIR ?? '../engine/studio/web/static');
    const html = readFileSync(resolve(root, 'index.html'), 'utf8').replace('</head>', '<meta name="studio-managed" content="1"></head>');
    app.useStaticAssets(resolve(root, 'assets'), { prefix: '/static/assets/', immutable: true, maxAge: '1y' });
    const express: Express = app.getHttpAdapter().getInstance();
    express.get('/', (_req, res) => { res.set('Cache-Control', 'no-store').type('html').send(html); });
  }

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, process.env.HOST ?? '127.0.0.1');
  const httpServer = app.getHttpServer();
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  const mode = process.env.LLM_DEMO_MODE === '1' ? '演示模式' : '使用本地或账号选定模型';
  new Logger('Bootstrap').log(`ai-studio 后端已启动：http://localhost:${port}（${mode}）`);
}

void bootstrap();

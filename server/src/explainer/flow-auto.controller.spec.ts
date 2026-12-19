import 'reflect-metadata';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import type { StudioRequest } from '../auth/session';
import { ExplainerModule } from './explainer.module';
import { FlowAutoController, assertLocalFlowAutoRequest } from './flow-auto.controller';
import { FlowAutoService, type FlowAutoStatus } from './flow-auto.service';
import { FlowBrowser } from './flow-browser';

const PROJECT_ID = '11111111-2222-3333-4444-555555555555';
const SAMPLE_STATUS: FlowAutoStatus = {
  state: 'idle',
  stage: 'idle',
  message: '尚未开始自动制作',
  completed: 0,
  total: 0,
  submitted: 0,
};

function makeReq(overrides: {
  remoteAddress?: string;
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
  studioUser?: string;
} = {}): StudioRequest {
  return {
    ip: overrides.ip ?? '127.0.0.1',
    socket: { remoteAddress: 'remoteAddress' in overrides ? overrides.remoteAddress : '127.0.0.1' },
    headers: {
      host: 'localhost:3000',
      ...(overrides.headers ?? {}),
    },
    ...(overrides.studioUser !== undefined ? { studioUser: overrides.studioUser } : {}),
  } as unknown as StudioRequest;
}

describe('FlowAutoController 与安全校验', () => {
  const prevManaged = process.env.STUDIO_MANAGED;
  const prevCors = process.env.CORS_ORIGINS;
  let serviceMock: {
    status: jest.Mock;
    start: jest.Mock;
    stop: jest.Mock;
    resume: jest.Mock;
    open: jest.Mock;
  };
  let controller: FlowAutoController;

  beforeEach(() => {
    delete process.env.STUDIO_MANAGED;
    delete process.env.CORS_ORIGINS;
    serviceMock = {
      status: jest.fn(() => SAMPLE_STATUS),
      start: jest.fn(() => ({ ...SAMPLE_STATUS, state: 'running', stage: 'preparing' })),
      stop: jest.fn(() => ({ ...SAMPLE_STATUS, state: 'paused', stage: 'paused' })),
      resume: jest.fn(() => ({ ...SAMPLE_STATUS, state: 'running', stage: 'resuming' })),
      open: jest.fn(async () => ({ ...SAMPLE_STATUS, stage: 'browser_open' })),
    };
    controller = new FlowAutoController(serviceMock as unknown as FlowAutoService);
  });

  afterEach(() => {
    if (prevManaged === undefined) delete process.env.STUDIO_MANAGED;
    else process.env.STUDIO_MANAGED = prevManaged;
    if (prevCors === undefined) delete process.env.CORS_ORIGINS;
    else process.env.CORS_ORIGINS = prevCors;
  });

  test('Nest DI 元数据与 ExplainerModule 注册保留 FlowBrowser / FlowAutoService / FlowAutoController', () => {
    const paramTypes = Reflect.getMetadata('design:paramtypes', FlowAutoService) as unknown[];
    expect(paramTypes).toContain(FlowBrowser);

    const controllers = Reflect.getMetadata('controllers', ExplainerModule) as unknown[];
    const providers = Reflect.getMetadata('providers', ExplainerModule) as unknown[];
    expect(controllers).toContain(FlowAutoController);
    expect(providers).toContain(FlowAutoService);
    expect(providers).toContain(FlowBrowser);

    expect(Reflect.getMetadata(PATH_METADATA, FlowAutoController)).toBe('api/explainer');
    expect(Reflect.getMetadata(PATH_METADATA, FlowAutoController.prototype.openGlobal)).toBe('flow-auto/open');
    expect(Reflect.getMetadata(METHOD_METADATA, FlowAutoController.prototype.openGlobal)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(PATH_METADATA, FlowAutoController.prototype.status)).toBe(':id/flow-auto');
    expect(Reflect.getMetadata(METHOD_METADATA, FlowAutoController.prototype.status)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(PATH_METADATA, FlowAutoController.prototype.start)).toBe(':id/flow-auto/start');
    expect(Reflect.getMetadata(PATH_METADATA, FlowAutoController.prototype.stop)).toBe(':id/flow-auto/stop');
    expect(Reflect.getMetadata(PATH_METADATA, FlowAutoController.prototype.resume)).toBe(':id/flow-auto/resume');
    expect(Reflect.getMetadata(PATH_METADATA, FlowAutoController.prototype.open)).toBe(':id/flow-auto/open');
  });

  test('允许合法的本机回环请求并直接返回状态对象（含新建前全局 open 路由）', async () => {
    for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1']) {
      const req = makeReq({
        remoteAddress,
        headers: {
          host: 'localhost:3000',
          origin: 'http://localhost:5173',
          referer: 'http://localhost:5173/explainer/abc?tab=flow',
          'sec-fetch-site': 'same-site',
        },
      });
      expect(assertLocalFlowAutoRequest(req)).toBe('local');
    }

    for (const host of ['localhost', 'localhost:3000', '127.0.0.1', '127.0.0.1:8780', '[::1]', '[::1]:3000']) {
      expect(assertLocalFlowAutoRequest(makeReq({ headers: { host } }))).toBe('local');
    }

    for (const origin of ['http://localhost', 'https://127.0.0.1:5173', 'http://[::1]:5173']) {
      expect(assertLocalFlowAutoRequest(makeReq({ headers: { host: '127.0.0.1:3000', origin } }))).toBe('local');
    }

    for (const referer of ['https://127.0.0.1:3000/', 'http://[::1]:5173/page']) {
      expect(assertLocalFlowAutoRequest(makeReq({ headers: { host: '127.0.0.1:3000', referer } }))).toBe('local');
    }

    const req = makeReq();
    expect(controller.status(req, PROJECT_ID)).toEqual(SAMPLE_STATUS);
    expect(serviceMock.status).toHaveBeenCalledWith('local', PROJECT_ID);

    const startBody = {
      projectUrl: `https://flow.google.com/project/${PROJECT_ID}`,
      referenceName: '主角定妆照',
      maxShots: 10,
    };
    expect(controller.start(req, PROJECT_ID, startBody)).toMatchObject({ state: 'running' });
    expect(serviceMock.start).toHaveBeenCalledWith('local', PROJECT_ID, startBody);

    expect(controller.stop(req, PROJECT_ID, undefined)).toMatchObject({ state: 'paused' });
    expect(controller.stop(req, PROJECT_ID, {})).toMatchObject({ state: 'paused' });
    expect(serviceMock.stop).toHaveBeenCalledTimes(2);

    expect(controller.resume(req, PROJECT_ID, {})).toMatchObject({ state: 'running', stage: 'resuming' });
    expect(serviceMock.resume).toHaveBeenCalledWith('local', PROJECT_ID);

    await expect(controller.open(req, PROJECT_ID, undefined)).resolves.toMatchObject({ stage: 'browser_open' });
    expect(serviceMock.open).toHaveBeenCalledWith('local', PROJECT_ID);

    await expect(controller.openGlobal(req, {})).resolves.toMatchObject({ stage: 'browser_open' });
    expect(serviceMock.open).toHaveBeenLastCalledWith('local');
  });

  test('托管模式与非 local 用户直接 403 拒绝', async () => {
    process.env.STUDIO_MANAGED = '1';
    const req = makeReq();
    expect(() => controller.status(req, PROJECT_ID)).toThrow(ForbiddenException);
    expect(() => controller.start(req, PROJECT_ID, {})).toThrow(ForbiddenException);
    expect(() => controller.stop(req, PROJECT_ID, {})).toThrow(ForbiddenException);
    expect(() => controller.resume(req, PROJECT_ID, {})).toThrow(ForbiddenException);
    expect(() => controller.open(req, PROJECT_ID, {})).toThrow(ForbiddenException);
    expect(() => controller.openGlobal(req, {})).toThrow(ForbiddenException);

    delete process.env.STUDIO_MANAGED;
    const nonLocalReq = makeReq({ studioUser: 'alice' });
    expect(() => controller.status(nonLocalReq, PROJECT_ID)).toThrow(ForbiddenException);
    expect(() => controller.openGlobal(nonLocalReq, {})).toThrow(ForbiddenException);
    expect(serviceMock.status).not.toHaveBeenCalled();
    expect(serviceMock.open).not.toHaveBeenCalled();
  });

  test('非 loopback socket.remoteAddress 即使 req.ip=127.0.0.1 也 403 拒绝', () => {
    for (const remoteAddress of ['192.168.1.10', '10.0.0.5', '::ffff:192.168.1.10', '', undefined]) {
      const req = makeReq({ remoteAddress, ip: '127.0.0.1' });
      expect(() => controller.status(req, PROJECT_ID)).toThrow(ForbiddenException);
    }
  });

  test('任意代理头存在即 403 拒绝', () => {
    const proxyHeaders = [
      'x-forwarded-for',
      'forwarded',
      'x-real-ip',
      'via',
      'x-forwarded-host',
      'x-forwarded-proto',
      'cf-connecting-ip',
      'true-client-ip',
      'X-Forwarded-For',
    ];
    for (const header of proxyHeaders) {
      const req = makeReq({ headers: { host: 'localhost:3000', [header]: '127.0.0.1' } });
      expect(() => controller.status(req, PROJECT_ID)).toThrow(ForbiddenException);
      const emptyValReq = makeReq({ headers: { host: 'localhost:3000', [header]: '' } });
      expect(() => controller.openGlobal(emptyValReq, {})).toThrow(ForbiddenException);
    }
  });

  test('非法 Host 请求头 403 拒绝', () => {
    const badHosts: Array<string | string[] | undefined> = [
      undefined,
      '',
      'example.com',
      'localhost.evil.com',
      '127.0.0.2',
      '0.0.0.0:3000',
      'localhost:0',
      'localhost:65536',
      'localhost:abc',
      'user@localhost',
      '::1',
      ['localhost:3000', 'evil.com'],
    ];
    for (const host of badHosts) {
      const req = makeReq({ headers: { host } });
      expect(() => controller.status(req, PROJECT_ID)).toThrow(ForbiddenException);
    }
  });

  test('非法 Origin 与公网 CORS_ORIGINS 均 403 拒绝', () => {
    process.env.CORS_ORIGINS = 'https://public.example.com';
    const badOrigins: Array<string | string[]> = [
      'https://public.example.com',
      'https://evil.com',
      'null',
      '',
      'http://localhost:5173/path',
      'http://localhost:5173?x=1',
      'http://localhost:65536',
      'http://user@localhost:5173',
      'http://localhost.evil.com',
      'ftp://localhost:5173',
      ['http://localhost:5173'],
    ];
    for (const origin of badOrigins) {
      const req = makeReq({ headers: { host: 'localhost:3000', origin } });
      expect(() => controller.start(req, PROJECT_ID, {})).toThrow(ForbiddenException);
    }
  });

  test('非法 Referer 与 cross-site Sec-Fetch-Site 403 拒绝', () => {
    const badReferers: Array<string | string[]> = [
      '',
      'https://evil.com/http://localhost:5173',
      'http://user:pass@localhost:5173/',
      'http://localhost\\@evil.com/',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'http://localhost:5173/\nfoo',
      ['http://localhost:5173/'],
    ];
    for (const referer of badReferers) {
      const req = makeReq({ headers: { host: 'localhost:3000', referer } });
      expect(() => controller.status(req, PROJECT_ID)).toThrow(ForbiddenException);
    }

    for (const secFetchSite of ['cross-site', 'CROSS-SITE', 'same-site, cross-site', ['same-origin']]) {
      const req = makeReq({ headers: { host: 'localhost:3000', 'sec-fetch-site': secFetchSite } });
      expect(() => controller.stop(req, PROJECT_ID, {})).toThrow(ForbiddenException);
    }
  });

  test('stop / resume / open / openGlobal 空 body 校验：出现多余字段或非空对象报 400', () => {
    const req = makeReq();
    const invalidBodies: unknown[] = [
      { extra: 1 },
      { projectUrl: `https://flow.google.com/project/${PROJECT_ID}` },
      null,
      [],
      'text',
      42,
      true,
      Buffer.from('abc'),
    ];
    for (const badBody of invalidBodies) {
      expect(() => controller.stop(req, PROJECT_ID, badBody)).toThrow(BadRequestException);
      expect(() => controller.resume(req, PROJECT_ID, badBody)).toThrow(BadRequestException);
      expect(() => controller.open(req, PROJECT_ID, badBody)).toThrow(BadRequestException);
      expect(() => controller.openGlobal(req, badBody)).toThrow(BadRequestException);
    }
    expect(serviceMock.stop).not.toHaveBeenCalled();
    expect(serviceMock.resume).not.toHaveBeenCalled();
    expect(serviceMock.open).not.toHaveBeenCalled();
  });
});

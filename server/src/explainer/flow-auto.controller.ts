import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { managedMode, SessionGuard, type StudioRequest } from '../auth/session';
import { scopeOf } from '../vlog/vlog-prompt';
import { FlowAutoService, type FlowAutoStatus } from './flow-auto.service';

const LOOPBACK_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const FORBIDDEN_PROXY_HEADERS = new Set([
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'via',
  'x-forwarded-host',
  'x-forwarded-proto',
  'cf-connecting-ip',
  'true-client-ip',
]);
const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isValidPort(portText: string | undefined): boolean {
  if (portText === undefined) return true;
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function getHeaderValue(req: StudioRequest, name: string): string | string[] | undefined {
  const headers = req.headers ?? {};
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

function isLoopbackHost(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /[\s/@\\?#,;]/.test(trimmed)) return false;
  const match = LOOPBACK_HOST_RE.exec(trimmed);
  if (!match) return false;
  return isValidPort(match[2]);
}

function isLoopbackOrigin(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'null' || /[\s@\\?#,;]/.test(trimmed)) return false;
  const match = LOOPBACK_ORIGIN_RE.exec(trimmed);
  if (!match || !isValidPort(match[2])) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

function isLoopbackReferer(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd < 0) return false;
  const scheme = trimmed.slice(0, schemeEnd).toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return false;
  const rest = trimmed.slice(schemeEnd + 3);
  const authority = rest.split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@') || authority.includes('\\') || !isLoopbackHost(authority)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function assertLocalFlowAutoRequest(req: StudioRequest): string {
  if (managedMode()) {
    throw new ForbiddenException('Google Flow 自动制作仅支持本机单用户模式');
  }
  const owner = scopeOf(req);
  if (owner !== 'local') {
    throw new ForbiddenException('Google Flow 自动制作仅支持本机单用户模式');
  }

  // 非托管模式开启了 trust proxy = 1，绝不信任 req.ip，必须直接校验 socket.remoteAddress
  const remote = req.socket?.remoteAddress?.trim().toLowerCase();
  if (!remote || !LOOPBACK_REMOTE_ADDRS.has(remote)) {
    throw new ForbiddenException('Google Flow 自动制作仅允许本机回环请求访问');
  }

  const headers = req.headers ?? {};
  for (const [key, value] of Object.entries(headers)) {
    if (FORBIDDEN_PROXY_HEADERS.has(key.toLowerCase()) && value !== undefined) {
      throw new ForbiddenException('检测到代理请求头，已拒绝访问 Google Flow 自动制作');
    }
  }

  const host = getHeaderValue(req, 'host');
  if (typeof host !== 'string' || !isLoopbackHost(host)) {
    throw new ForbiddenException('Host 请求头不是本机回环地址，已拒绝访问');
  }

  // 不信任公网 CORS_ORIGINS，只允许回环 Origin
  const origin = getHeaderValue(req, 'origin');
  if (origin !== undefined && (typeof origin !== 'string' || !isLoopbackOrigin(origin))) {
    throw new ForbiddenException('Origin 来源不是本机回环地址，已拒绝访问');
  }

  const referer = getHeaderValue(req, 'referer');
  if (referer !== undefined && (typeof referer !== 'string' || !isLoopbackReferer(referer))) {
    throw new ForbiddenException('Referer 来源不是本机回环地址，已拒绝访问');
  }

  const secFetchSite = getHeaderValue(req, 'sec-fetch-site');
  if (secFetchSite !== undefined) {
    if (
      typeof secFetchSite !== 'string' ||
      secFetchSite
        .split(',')
        .some((part) => part.trim().toLowerCase() === 'cross-site')
    ) {
      throw new ForbiddenException('已拒绝跨站请求访问 Google Flow 自动制作');
    }
  }

  return owner;
}

function assertEmptyBody(body: unknown): void {
  if (body === undefined) return;
  if (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    !Buffer.isBuffer(body) &&
    Object.keys(body).length === 0
  ) {
    return;
  }
  throw new BadRequestException('该接口不接受请求体参数');
}

@Controller('api/explainer')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class FlowAutoController {
  constructor(private readonly flowAuto: FlowAutoService) {}

  @Post('flow-auto/open')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  openGlobal(@Req() req: StudioRequest, @Body() body: unknown): Promise<FlowAutoStatus> {
    const owner = assertLocalFlowAutoRequest(req);
    assertEmptyBody(body);
    return this.flowAuto.open(owner);
  }

  @Get(':id/flow-auto')
  status(@Req() req: StudioRequest, @Param('id') id: string): FlowAutoStatus {
    const owner = assertLocalFlowAutoRequest(req);
    return this.flowAuto.status(owner, id);
  }

  @Post(':id/flow-auto/start')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  start(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown): FlowAutoStatus {
    const owner = assertLocalFlowAutoRequest(req);
    return this.flowAuto.start(owner, id, body);
  }

  @Post(':id/flow-auto/stop')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  stop(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown): FlowAutoStatus {
    const owner = assertLocalFlowAutoRequest(req);
    assertEmptyBody(body);
    return this.flowAuto.stop(owner, id);
  }

  @Post(':id/flow-auto/resume')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  resume(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown): FlowAutoStatus {
    const owner = assertLocalFlowAutoRequest(req);
    assertEmptyBody(body);
    return this.flowAuto.resume(owner, id);
  }

  @Post(':id/flow-auto/open')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  open(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown): Promise<FlowAutoStatus> {
    const owner = assertLocalFlowAutoRequest(req);
    assertEmptyBody(body);
    return this.flowAuto.open(owner, id);
  }
}

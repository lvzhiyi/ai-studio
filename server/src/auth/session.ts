import { Body, CanActivate, Controller, ExecutionContext, Get, Injectable, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { verifyAccount } from './accounts';

export const managedMode = () => process.env.STUDIO_MANAGED === '1';
export type StudioRequest = Request & { studioUser?: string };
const COOKIE = 'studio_session';
const TTL = 12 * 60 * 60 * 1000;

@Injectable()
export class Sessions {
  private readonly active = new Map<string, { user: string; expires: number }>();

  private key(req: Request): string {
    const token = req.headers.cookie?.match(/(?:^|;\s*)studio_session=([\w-]{43})(?:;|$)/)?.[1];
    return token ? createHash('sha256').update(token).digest('hex') : '';
  }

  user(req: Request): string | undefined {
    const key = this.key(req);
    const session = this.active.get(key);
    if (session && session.expires > Date.now()) return session.user;
    this.active.delete(key);
  }

  open(req: Request, res: Response, user: string): void {
    this.active.delete(this.key(req));
    for (const [key, session] of this.active) if (session.expires <= Date.now()) this.active.delete(key);
    const token = randomBytes(32).toString('base64url');
    this.active.set(createHash('sha256').update(token).digest('hex'), { user, expires: Date.now() + TTL });
    res.cookie(COOKIE, token, { ...this.options(), maxAge: TTL });
  }

  close(req: Request, res: Response): void {
    this.active.delete(this.key(req));
    res.clearCookie(COOKIE, this.options());
  }

  private options() {
    return { path: '/', httpOnly: true, sameSite: 'strict' as const, secure: process.env.STUDIO_SECURE_COOKIE === '1' };
  }
}

/** Browser mutations require same-origin requests; non-browser clients still require a session. */
function checkOrigin(req: Request): void {
  const origin = req.get('origin');
  if (!origin) return;
  const expected = process.env.STUDIO_ORIGIN ?? `http://${req.get('host')}`;
  if (origin !== expected) throw new UnauthorizedException();
}

export function localBrowserOrigin(origin: string): boolean {
  if ((process.env.CORS_ORIGINS ?? '').split(',').some(value => value.trim() === origin)) return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function tokenDigest(value: string) {
  return createHash('sha256').update(value).digest();
}

export function matchApiToken(header: string | undefined): { matched: true; user: string } | { matched: false; provided: boolean } {
  if (!header) return { matched: false, provided: false };
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return { matched: false, provided: false };
  const presented = match[1].trim();
  if (!presented) return { matched: false, provided: true };

  const candidates: Array<{ user: string; secret: string }> = [];
  const multi = process.env.STUDIO_API_TOKENS ?? '';
  for (const item of multi.split(',')) {
    const trimmed = item.trim();
    const sep = trimmed.indexOf(':');
    if (sep > 0 && sep < trimmed.length - 1) {
      const user = trimmed.slice(0, sep).trim();
      const secret = trimmed.slice(sep + 1).trim();
      if (user && secret) candidates.push({ user, secret });
    }
  }
  const single = process.env.STUDIO_API_TOKEN?.trim();
  if (single) {
    candidates.push({ user: process.env.STUDIO_API_USER?.trim() || 'api', secret: single });
  }

  const presentedDigest = tokenDigest(presented);
  let matchedUser: string | null = null;
  for (const entry of candidates) {
    if (timingSafeEqual(presentedDigest, tokenDigest(entry.secret))) {
      matchedUser = entry.user;
    }
  }
  return matchedUser ? { matched: true, user: matchedUser } : { matched: false, provided: true };
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly sessions: Sessions) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<StudioRequest>();
    const tokenAuth = matchApiToken(req.get('authorization'));
    if (tokenAuth.matched) {
      if (managedMode()) req.studioUser = tokenAuth.user;
      return true;
    }
    if (tokenAuth.provided) throw new UnauthorizedException();
    if (!managedMode()) {
      const origin = req.get('origin');
      if (origin && !localBrowserOrigin(origin) && !['GET', 'HEAD'].includes(req.method)) throw new UnauthorizedException();
      return true;
    }
    if (!['GET', 'HEAD'].includes(req.method)) checkOrigin(req);
    req.studioUser = this.sessions.user(req);
    if (!req.studioUser) throw new UnauthorizedException();
    return true;
  }
}

class LoginDto {
  @IsString() @MaxLength(32) username!: string;
  @IsString() @MaxLength(128) password!: string;
}

@Controller('session')
export class SessionController {
  constructor(private readonly sessions: Sessions) {}

  @Get()
  info(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { managed: managedMode(), user: managedMode() ? this.sessions.user(req) ?? null : null };
  }

  @Post()
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: LoginDto) {
    checkOrigin(req);
    res.setHeader('Cache-Control', 'no-store');
    if (!managedMode() || !await verifyAccount(body.username, body.password)) throw new UnauthorizedException('账号或密码不正确');
    this.sessions.open(req, res, body.username);
    return { managed: true, user: body.username };
  }

  @Post('logout')
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    checkOrigin(req);
    this.sessions.close(req, res);
    return { managed: managedMode(), user: null };
  }
}

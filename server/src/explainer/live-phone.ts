/** 手机只连一台短时、单用途的 HTTP 服务。主服务、引擎地址和项目对象不会发给手机。 */
import {
  BadRequestException, ConflictException, ForbiddenException, Injectable,
  OnModuleDestroy, ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { managedMode } from '../auth/session';
import type { ExplainerProject } from './explainer.types';
import { phonePage } from './live-phone-page';

// 留出预览、最长 10 分钟拍摄与回传的时间。完整收片后立即关闭监听。
const TTL_MS = 20 * 60_000;
const LIMIT = 256 * 1024 * 1024;
const VIDEOS = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const EXPIRED = '扫码已关闭或过期，请在电脑上重新开启。';
type Card = { label: string; keywords: string[]; narration: string; media?: 'video' | 'image' };
type PhoneInput = {
  title: string;
  cards: Card[];
  readMedia(index: number): Promise<{ body: Readable; type: string }>;
  upload(body: Buffer, mime: string): Promise<{ project: ExplainerProject; warning?: string }>;
};
type PhoneStatus = {
  status: 'waiting' | 'processing' | 'done' | 'error';
  message?: string;
  project?: ExplainerProject;
};
type Session = {
  owner: string;
  projectId: string;
  sessionId: string;
  expiresAt: number;
  host: string;
  auth: Buffer;
  server: Server;
  timer: NodeJS.Timeout;
  received?: boolean;
  input: PhoneInput;
  result: PhoneStatus;
};

function privateIPv4(address: string) {
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address);
}

// 只选私网单播地址，优先无线网卡。排除回环、VPN、虚拟容器和点对点接口。
function lanAddress() {
  const rank = (name: string) => /^(en0$|wl|wi-?fi|无线)/i.test(name) ? 0 : 1;
  for (const [name, items] of Object.entries(networkInterfaces()).sort(([a], [b]) => rank(a) - rank(b))) {
    if (/^(lo\d|utun|tun|tap|docker|br-|bridge|veth|virbr|vmnet|vbox|wg\d|tailscale|awdl|llw|ppp)|virtual|vpn/i.test(name)) continue;
    const match = items?.find(i => !i.internal && i.family === 'IPv4' && privateIPv4(i.address));
    if (match) return match.address;
  }
  throw new ServiceUnavailableException('没有找到可用的局域网地址，请先让电脑和手机连上同一 Wi-Fi。');
}

function send(res: ServerResponse, code: number, body: object) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

function matchesVideo(bytes: Buffer, type: string) {
  if (type === 'video/webm') return bytes.length >= 4 && bytes.readUInt32BE() === 0x1a45dfa3;
  // 相机导出的 MOV 可能以旧式 QuickTime 原子开头，后续再由引擎实际解码校验。
  const atom = bytes.toString('latin1', 4, 8);
  return atom === 'ftyp' || (type === 'video/quicktime' && ['moov', 'wide', 'mdat', 'free'].includes(atom));
}

function stop(server: Server) {
  server.close();
  server.closeAllConnections();
}

@Injectable()
export class LivePhoneService implements OnModuleDestroy {
  // 本机单用户同时只留一个二维码，换码立即作废旧地址。
  private current?: Session;
  private opening = false;
  private destroyed = false;

  async open(owner: string, projectId: string, input: PhoneInput) {
    if (owner !== 'local' || managedMode()) throw new ForbiddenException('手机扫码录制仅支持本机单用户模式。');
    if (!input.cards.length) throw new BadRequestException('请先选择要录制的段落。');
    if (this.opening || this.current?.result.status === 'processing') {
      throw new ConflictException('已有扫码录制正在连接或回传，请稍后再试。');
    }
    const ip = lanAddress();
    this.clear();
    const server = createServer({
      maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: TTL_MS, keepAliveTimeout: 2000,
    });
    server.maxConnections = 12;
    this.opening = true;
    try {
      server.listen({ host: ip, port: 0, exclusive: true });
      await once(server, 'listening');
      const address = server.address();
      if (this.destroyed || !address || typeof address === 'string') throw new Error();
      const host = ip + ':' + address.port;
      const token = randomBytes(32).toString('base64url');
      const sessionId = randomUUID();
      const expiresAt = Date.now() + TTL_MS;
      const session: Session = {
        owner, projectId, sessionId, expiresAt, host, server, input,
        auth: Buffer.from('Bearer ' + token), result: { status: 'waiting' },
        timer: setTimeout(() => this.close(owner, projectId, sessionId), TTL_MS).unref(),
      };
      this.current = session;
      server.on('request', (req, res) => {
        this.handle(session, req, res).catch(() => {
          if (!res.headersSent && !res.destroyed) send(res, 500, { message: '本次请求失败，请在电脑上检查。' });
          else res.destroy();
        });
      });
      server.on('error', () => this.close(owner, projectId, sessionId));
      server.unref();
      return { url: 'http://' + host + '/#' + token, expiresAt, sessionId };
    } catch {
      stop(server);
      throw new ServiceUnavailableException('未能建立局域网连接，请检查 Wi-Fi 后重试。');
    } finally {
      this.opening = false;
    }
  }

  status(owner: string, projectId: string, sessionId: string): PhoneStatus {
    const s = this.current;
    if (!s || s.owner !== owner || s.projectId !== projectId || s.sessionId !== sessionId) {
      return { status: 'error', message: EXPIRED };
    }
    if (managedMode() || (!s.received && Date.now() >= s.expiresAt)) {
      this.clear();
      return { status: 'error', message: EXPIRED };
    }
    return s.result;
  }

  close(owner: string, projectId: string, sessionId: string) {
    const s = this.current;
    if (s && s.owner === owner && s.projectId === projectId && s.sessionId === sessionId) this.clear();
  }

  onModuleDestroy() {
    this.destroyed = true;
    this.clear();
  }

  private clear() {
    const s = this.current;
    if (!s) return;
    this.current = undefined;
    clearTimeout(s.timer);
    stop(s.server);
  }

  private active(s: Session) {
    return this.current === s && !s.received && Date.now() < s.expiresAt && !managedMode();
  }

  // 接收原片后立刻关闭手机端。引擎转写及合成可能长于扫码有效期，结果仅供桌面轮询。
  private async process(s: Session, data: Buffer, mime: string) {
    try {
      const { project, warning } = await s.input.upload(data, mime);
      s.result = { status: 'done', project, ...(warning && { message: warning }) };
    } catch {
      s.result = { status: 'error', message: '电脑未能导入视频，请检查录制内容后重新扫码。' };
    } finally {
      if (s === this.current) {
        s.timer = setTimeout(() => this.close(s.owner, s.projectId, s.sessionId), TTL_MS).unref();
      }
    }
  }

  private async handle(s: Session, req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Connection', 'close');
    const { host, origin, authorization } = req.headers;
    const expected = 'http://' + s.host;
    if (host !== s.host || !privateIPv4(req.socket.remoteAddress ?? '') ||
        (origin !== undefined && origin !== expected) || (req.method === 'POST' && origin !== expected)) {
      return send(res, 403, {});
    }
    if (!this.active(s)) return send(res, 410, { message: EXPIRED });
    if (req.method === 'GET' && req.url === '/') {
      const nonce = randomBytes(18).toString('base64url');
      res.setHeader('Content-Security-Policy', [
        "default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
        "connect-src 'self'", 'img-src blob:', 'media-src blob:',
        "script-src 'nonce-" + nonce + "'", "style-src 'nonce-" + nonce + "'",
      ].join('; '));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(phonePage(nonce));
      return;
    }
    const auth = Buffer.from(authorization ?? '');
    if (auth.length !== s.auth.length || !timingSafeEqual(auth, s.auth)) return send(res, 401, {});
    if (s.result.status !== 'waiting') return send(res, 409, { message: '本次录制已提交，请查看电脑端进度。' });
    const { cards, title } = s.input;
    if (req.method === 'GET' && req.url === '/cards') {
      // 按字段投影，避免调用方传入带项目路径、模型配置等额外字段的对象时一并下发。
      return send(res, 200, {
        title, remainingMs: s.expiresAt - Date.now(), limit: LIMIT,
        cards: cards.map(({ label, keywords, narration, media }) => ({ label, keywords, narration, media })),
      });
    }
    const index = /^\/media\/(0|[1-9]\d{0,5})$/.exec(req.url ?? '')?.[1];
    if (req.method === 'GET' && index !== undefined && cards[+index]?.media) {
      const asset = await s.input.readMedia(+index);
      const mime = asset.type.split(';')[0].trim().toLowerCase();
      const allowed = cards[+index].media === 'video' ? VIDEOS : IMAGES;
      if (!this.active(s) || res.destroyed || !allowed.has(mime)) {
        asset.body.destroy();
        return send(res, 404, {});
      }
      res.writeHead(200, { 'Content-Type': mime });
      await pipeline(asset.body, res);
      return;
    }
    if (req.method !== 'POST' || req.url !== '/upload') return send(res, 404, {});
    const mime = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!VIDEOS.has(mime)) return send(res, 415, { message: '请选择 MP4、MOV 或 WebM 视频。' });
    // 浏览器直接发送 File，必须有长度。先校验再分配，锁住整个接收和导入过程。
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length <= 0) return send(res, 411, { message: '视频为空或长度未知。' });
    if (length > LIMIT) return send(res, 413, { message: '请改用 256 MB 以内的视频。' });
    s.result = { status: 'processing' };
    try {
      const data = Buffer.allocUnsafe(length);
      let size = 0;
      for await (const chunk of req) {
        if (size + chunk.length > length) return send(res, 413, {});
        size += chunk.copy(data, size);
      }
      if (size !== length || !matchesVideo(data, mime)) return send(res, 415, { message: '无法识别视频，请重新选择。' });
      if (!this.active(s)) return send(res, 410, { message: EXPIRED });
      s.received = true;
      clearTimeout(s.timer);
      s.auth.fill(0);
      if (res.destroyed) stop(s.server);
      else res.once('close', () => stop(s.server));
      void this.process(s, data, mime);
      send(res, 202, { ok: true });
    } finally {
      if (!s.received) s.result = { status: 'waiting' };
    }
  }
}

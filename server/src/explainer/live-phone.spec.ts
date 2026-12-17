import http from 'node:http';
import os from 'node:os';
import { Readable } from 'node:stream';
import { Script } from 'node:vm';
import { LivePhoneService } from './live-phone';
import type { ExplainerProject } from './explainer.types';

const host = '192.168.2.12';
const network = (address: string) => [{ family: 'IPv4', internal: false, address }] as os.NetworkInterfaceInfo[];
const mp4 = Buffer.from('000000186674797069736f6d', 'hex');
const project = { id: 'demo', topic: '电脑端私有字段' } as ExplainerProject;
const originalMode = process.env.STUDIO_MANAGED;
const realListen = http.Server.prototype.listen;

describe('手机临时录制入口', () => {
  let service: LivePhoneService;
  let server: http.Server;
  let peer: string;
  let input: Parameters<LivePhoneService['open']>[2];
  let session: Awaited<ReturnType<LivePhoneService['open']>>;
  const open = async () => { session = await service.open('local', 'demo', input); };
  const status = () => service.status('local', 'demo', session.sessionId);

  beforeEach(() => {
    process.env.STUDIO_MANAGED = '0';
    service = new LivePhoneService();
    peer = '192.168.2.15';
    jest.spyOn(os, 'networkInterfaces').mockReturnValue({
      utun2: network('10.0.0.1'), eth1: network('172.24.1.2'), en0: network(host),
    });
    // 真 HTTP 读写限定在回环地址。验证请求的目标网卡和随机端口，并模拟手机来源。
    jest.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, options: unknown) {
      expect(options).toMatchObject({ host, port: 0 });
      server = this;
      this.prependListener('request', req => {
        Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true });
      });
      return realListen.call(this, { host: '127.0.0.1', port: 0 });
    } as typeof http.Server.prototype.listen);
    const card = { label: '<script>注入</script>', keywords: ['镜头'], narration: '看画面', path: '/private/desktop' };
    input = {
      title: '本次示例',
      cards: [{ ...card, media: 'image' }, { ...card, media: 'video' }, card],
      readMedia: jest.fn(async (i: number) => ({
        body: Readable.from([Buffer.from('demo')]), type: i ? 'video/mp4' : 'image/png',
      })),
      upload: jest.fn(async () => ({ project, warning: '仅桌面显示' })),
    };
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
    if (originalMode === undefined) delete process.env.STUDIO_MANAGED;
    else process.env.STUDIO_MANAGED = originalMode;
  });

  function request(path: string, body?: Buffer, extra: Record<string, string> = {}) {
    const url = new URL(session.url);
    return new Promise<{ code: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: url.port, path, agent: false, method: body ? 'POST' : 'GET',
        headers: {
          host: url.host, authorization: 'Bearer ' + url.hash.slice(1),
          ...(body ? { origin: url.origin, 'content-type': 'video/mp4', 'content-length': body.length } : {}),
          ...extra,
        },
      }, res => {
        let data = '';
        res.on('data', part => { data += part; });
        res.on('end', () => resolve({ code: res.statusCode!, body: data, headers: res.headers }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it('托管用户、托管模式、空讲稿和无真实私网地址时不监听', async () => {
    await expect(service.open('other', 'demo', input)).rejects.toThrow('本机单用户');
    process.env.STUDIO_MANAGED = '1';
    await expect(open()).rejects.toThrow('本机单用户');
    process.env.STUDIO_MANAGED = '0';
    await expect(service.open('local', 'demo', { ...input, cards: [] })).rejects.toThrow('段落');
    jest.mocked(os.networkInterfaces).mockReturnValue({
      docker0: network('172.18.0.1'), utun3: network('10.1.1.1'), eth0: network('203.0.113.3'),
      en0: network('127.0.0.1'), lo0: network('127.0.0.1'),
    });
    await expect(open()).rejects.toThrow('Wi-Fi');
    expect(http.Server.prototype.listen).not.toHaveBeenCalled();
  });

  it('扫码页无需登录，仅含静态模板和带 nonce 的同源脚本', async () => {
    const now = Date.now();
    await open();
    const url = new URL(session.url);
    expect(url.hostname).toBe(host);
    expect(url.search).toBe('');
    expect(url.hash).toMatch(/^#[\w-]{43}$/);
    expect(session.expiresAt - now).toBeGreaterThanOrEqual(1_199_000);
    expect(session.expiresAt - Date.now()).toBeLessThanOrEqual(1_200_000);
    const page = await request('/', undefined, { authorization: '' });
    expect(page.code).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    const script = page.body.match(/<script nonce="([^"]+)">([\s\S]+?)<\/script>/)!;
    expect(page.headers['content-security-policy']).toContain("script-src 'nonce-" + script[1] + "'");
    expect(() => new Script(script[2])).not.toThrow();
    expect(page.body).toContain('capture="user"');
    expect(page.body).toContain('从相册选择');
    expect(page.body).not.toContain(url.hash.slice(1));
    expect(page.body).not.toMatch(/getUserMedia|本次示例|注入|localhost|127\.0\.0\.1/);
    expect(status()).toEqual({ status: 'waiting' });
  });

  it('执行手机页脚本，移除地址密钥、切换提示、从相册回传无 MIME 的 MOV', async () => {
    await open();
    const page = await request('/');
    const script = new Script(page.body.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)![1]);
    const element = () => ({
      textContent: '', hidden: true, disabled: false, appendChild: jest.fn(),
      onclick: jest.fn(), onchange: jest.fn(),
    });
    const elements: Record<string, ReturnType<typeof element>> = {};
    const get = (id: string) => elements[id] ??= element();
    const replaceState = jest.fn();
    const sent = jest.fn();
    const headers: Record<string, string> = {};
    const api = jest.fn(async (path: string, init: { headers: { Authorization: string } }) => {
      const response = await request(path, undefined, { authorization: init.headers.Authorization });
      return { ok: response.code === 200, json: () => JSON.parse(response.body), blob: () => response.body };
    });
    script.runInNewContext({
      location: new URL(session.url), history: { replaceState }, AbortController,
      document: { getElementById: get, createElement: element },
      URL: { createObjectURL: () => 'blob:demo', revokeObjectURL: jest.fn() },
      fetch: api, setInterval: jest.fn(), clearInterval: jest.fn(),
      XMLHttpRequest: class {
        upload = {};
        status = 202;
        open = jest.fn();
        setRequestHeader(name: string, value: string) { headers[name] = value; }
        onload!: () => void;
        send(file: object) { sent(file); this.onload(); }
      },
    });
    // 等待真实回环请求而非依赖固定网络延迟。
    await api.mock.results[0].value;
    await new Promise(resolve => setImmediate(resolve));
    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    expect(get('title').textContent).toBe(input.title);
    expect(get('controls').hidden).toBe(false);
    expect(get('label').textContent).toBe(input.cards[0].label);
    await get('next').onclick();
    expect(get('number').textContent).toBe('2 / 3');
    expect(api).toHaveBeenCalledWith('/media/1', expect.anything());
    const file = { name: 'IMG.MOV', type: '', size: 1000 };
    get('album').onchange({ target: { files: [file] } });
    expect(headers['Content-Type']).toBe('video/quicktime');
    expect(headers.Authorization).toBe('Bearer ' + new URL(session.url).hash.slice(1));
    expect(sent).toHaveBeenCalledWith(file);
    expect(get('message').textContent).toContain('电脑已收到');
    expect(get('controls').hidden).toBe(true);
  });

  it('校验 host、来源、私网地址与密钥，拒绝跨域及无关路径', async () => {
    await open();
    expect((await request('/cards', undefined, { authorization: '' })).code).toBe(401);
    expect((await request('/cards', undefined, { authorization: 'Bearer ' + '0'.repeat(43) })).code).toBe(401);
    expect((await request('/cards', undefined, { host: 'foreign.example' })).code).toBe(403);
    const denied = await request('/upload', mp4, { origin: 'https://foreign.example' });
    expect(denied.code).toBe(403);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    expect((await request('/upload', mp4, { origin: '' })).code).toBe(403);
    expect((await request('/internal/model-media')).code).toBe(404);
    expect((await request('/media/0?file=other')).code).toBe(404);
    expect((await request('/media/2')).code).toBe(404);
    expect((await request('/media/9')).code).toBe(404);
    peer = '203.0.113.8';
    expect((await request('/')).code).toBe(403);
    expect(input.readMedia).not.toHaveBeenCalled();
    expect(input.upload).not.toHaveBeenCalled();
  });

  it('仅暴露本次卡片文字和匹配类型的受控媒体流', async () => {
    await open();
    const cards = await request('/cards');
    expect(JSON.parse(cards.body)).toMatchObject({ title: input.title, limit: 256 * 1024 ** 2 });
    expect(cards.body).not.toContain('/private/');
    expect((await request('/media/0')).headers['content-type']).toBe('image/png');
    expect((await request('/media/1')).body).toBe('demo');
    const unsafe = Readable.from(['<script>']);
    input.readMedia = async () => ({ type: 'text/html', body: unsafe });
    expect((await request('/media/0')).code).toBe(404);
    expect(unsafe.destroyed).toBe(true);
    input.readMedia = async () => { throw new Error('private host'); };
    const unavailable = await request('/media/1');
    expect(unavailable.code).toBe(500);
    expect(unavailable.body).not.toContain('private host');
  });

  it('拒绝空内容、错格式、超限和伪装文件，允许重新选择', async () => {
    await open();
    expect((await request('/upload', Buffer.alloc(0))).code).toBe(411);
    expect((await request('/upload', mp4, { 'content-type': 'text/html' })).code).toBe(415);
    expect((await request('/upload', mp4, { 'content-length': '268435457' })).code).toBe(413);
    expect((await request('/upload', Buffer.from('fake video'))).code).toBe(415);
    expect(status().status).toBe('waiting');
    expect(input.upload).not.toHaveBeenCalled();
  });

  it.each([
    ['video/mp4', mp4],
    ['video/quicktime', Buffer.from('0000000877696465', 'hex')],
    ['video/webm', Buffer.from('1a45dfa300', 'hex')],
  ] as const)('接受 %s，结果只返回正确的桌面会话并停止接收', async (type, body) => {
    await open();
    const response = await request('/upload', body, { 'content-type': type + '; codecs=test' });
    expect(response.code).toBe(202);
    expect(JSON.parse(response.body)).toEqual({ ok: true });
    expect(input.upload).toHaveBeenCalledWith(body, type);
    expect(status()).toEqual({ status: 'done', project, message: '仅桌面显示' });
    expect(service.status('other', 'demo', session.sessionId).status).toBe('error');
    expect(service.status('local', 'other', session.sessionId).status).toBe('error');
    expect(server.listening).toBe(false);
  });

  it('导入期间拒绝重复回传及换码，失败信息不泄露内部细节', async () => {
    await open();
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    input.upload = async () => {
      await new Promise<void>(resolve => { release = resolve; started(); });
      throw new Error('private host');
    };
    const upload = request('/upload', mp4);
    await ready;
    expect(status().status).toBe('processing');
    expect((await upload).code).toBe(202);
    expect(server.listening).toBe(false);
    await expect(request('/upload', mp4)).rejects.toThrow();
    jest.spyOn(Date, 'now').mockReturnValue(session.expiresAt + 45_000);
    expect(status().status).toBe('processing');
    await expect(open()).rejects.toThrow('回传');
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(status().message).not.toContain('private host');
    expect(status().status).toBe('error');
    expect(server.listening).toBe(false);
  });

  it('换码、手动关闭、到期、模块销毁均释放监听', async () => {
    await open();
    const old = server, oldId = session.sessionId;
    await open();
    expect(old.listening).toBe(false);
    expect(session.sessionId).not.toBe(oldId);
    service.close('local', 'demo', oldId);
    expect(server.listening).toBe(true);
    service.close('local', 'demo', session.sessionId);
    expect(server.listening).toBe(false);
    await open();
    jest.spyOn(Date, 'now').mockReturnValue(session.expiresAt);
    expect((await request('/cards')).code).toBe(410);
    expect(status().status).toBe('error');
    expect(server.listening).toBe(false);
    await open();
    service.onModuleDestroy();
    expect(server.listening).toBe(false);
  });
});

import { BadGatewayException, BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createServer, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { LiveTake } from '../explainer/explainer.types';
import { StudioEngineAdapter } from './studio-engine.adapter';

const sourceAsset = 'live_raw_' + 'a'.repeat(32) + '.mov';
const asset = 'live_edit_' + 'b'.repeat(32) + '.mp4';
const film = { filmAsset: 'live_film_' + 'c'.repeat(32) + '.mp4', filmDurationSec: 4.4 };
const settings = { beauty: true, cleanup: false, denoise: true };
const operation = { sourceAsset, hint: '模型、沙发', ...settings };
const edited = {
  asset, durationSec: 2.2, transcript: '圆茶几', removedSec: 0.45, removedCount: 1,
  cues: [{ text: '圆茶几', startSec: 0.1, endSec: 1.8 }],
};
const marker = '内部信息不得进入错误或日志';
const adapter = (baseUrl: string) => new StudioEngineAdapter(new ConfigService({ ENGINE_BASE_URL: baseUrl }));

describe('真人录制原片上传', () => {
  const engine = adapter('http://engine.test/');
  const file = Buffer.from([0, 255, 12, 0, 41]);
  const save = () => engine.saveLiveSource('local', 'studio', file, 'video/quicktime');
  afterEach(() => jest.restoreAllMocks());

  it('保留原始二进制和 MIME，拒绝重定向，上传最多等待三分钟', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const put = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ sourceAsset }), { status: 201 }),
    );
    await expect(save()).resolves.toBe(sourceAsset);
    expect(timeout).toHaveBeenCalledWith(180_000);
    expect(put).toHaveBeenCalledWith('http://engine.test/api/explainer/local/studio/live/source', {
      method: 'PUT', redirect: 'error', headers: { 'content-type': 'video/quicktime' },
      body: new Uint8Array(file), signal: expect.any(AbortSignal),
    });
  });

  it('原片不合规时返回可操作的提示，断连时隐藏内部错误，不自动重传', async () => {
    const put = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: '请录制麦克风原声' }), { status: 400 }))
      .mockRejectedValueOnce(new Error(marker));
    await expect(save()).rejects.toThrow('请录制麦克风原声');
    await expect(save()).rejects.toThrow('真人原片上传失败，请检查本机引擎');
    expect(put).toHaveBeenCalledTimes(2);
  });

  it.each(['{}', '<html>not found</html>'])('拒绝缺少原片标识的响应 %s', async raw => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(raw));
    await expect(save()).rejects.toBeInstanceOf(BadGatewayException);
  });

  it.each([409, 413])('上传返回 %i 时只透传可处理的字符串提示', async status => {
    jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: '请重新选择视频' }), { status }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { detail: marker } }), { status }));
    await expect(save()).rejects.toThrow('请重新选择视频');
    await expect(save()).rejects.toBeInstanceOf(BadGatewayException);
  });

  it.each(['mp4', 'webm'])('允许引擎返回受控的 %s 原片文件名', async ext => {
    const name = 'live_raw_' + '03fa'.repeat(8) + '.' + ext;
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ sourceAsset: name })));
    await expect(engine.saveLiveSource('local', 'studio', file, 'video/' + ext)).resolves.toBe(name);
  });

  it.each([[''], ['../' + sourceAsset], [asset], [film.filmAsset], [sourceAsset + '.txt'], [[sourceAsset]]])(
    '拒绝空、越界、非原片及非字符串标识 %j', async invalid => {
      jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ sourceAsset: invalid })));
      await expect(save()).rejects.toBeInstanceOf(BadGatewayException);
    },
  );

  it('即使 5xx 带有合法文件名，也不会继续处理或回显内部错误', async () => {
    const put = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: marker, sourceAsset }), { status: 500 }),
    );
    await expect(save()).rejects.not.toThrow(marker);
    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe('真人后期长请求', () => {
  type Request = { method?: string; url?: string; type?: string; accept?: string; data: unknown };
  const received: Request[] = [];
  let respond: (res: ServerResponse) => void;
  let engine: StudioEngineAdapter;
  const processTake = () => engine.processLiveTake('local', 'studio', operation);
  const render = (takes: LiveTake[] = []) => engine.renderLiveFilm('local', 'studio', '16:9', takes);
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', part => { body += part; });
    req.on('end', () => {
      received.push({
        method: req.method, url: req.url, type: req.headers['content-type'], accept: req.headers.accept,
        data: JSON.parse(body),
      });
      respond(res);
    });
  });

  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as { port: number };
    engine = adapter('http://127.0.0.1:' + port);
  });
  beforeEach(() => {
    received.length = 0;
    respond = res => res.writeHead(500).end();
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('长请求不走 fetch'));
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('实际 POST 处理及渲染，保留字幕时轴和素材顺序，不将原片、全文或处理参数发给渲染接口', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    respond = res => {
      const body = Buffer.from(JSON.stringify(edited));
      const split = body.indexOf('圆') + 1;
      res.write(body.subarray(0, split));
      setImmediate(() => res.end(body.subarray(split)));
    };
    await expect(processTake()).resolves.toEqual(edited);
    const matches = [{ label: '客厅', startSec: 0, endSec: 2.2, brollAsset: 'seg_room_broll.png' }];
    const first = { ...settings, sourceAsset, ...edited, matches };
    const second = { ...first, asset: 'live_edit_' + 'd'.repeat(32) + '.mp4', matches: undefined };
    respond = res => res.end(JSON.stringify(film));
    await expect(render([first, second])).resolves.toEqual(film);
    const headers = { method: 'POST', type: 'application/json', accept: 'application/json' };
    expect(received).toEqual([
      { ...headers, url: '/api/explainer/local/studio/live/process', data: operation },
      { ...headers, url: '/api/explainer/local/studio/live/render', data: {
        aspectRatio: '16:9',
        takes: [{ asset, cues: edited.cues, matches }, { asset: second.asset, cues: edited.cues }],
      } },
    ]);
    expect(timeout.mock.calls).toEqual([[900_000], [900_000]]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([400, 409])('引擎 %i 返回可处理的错误信息，未给原因时使用通用提示', async code => {
    respond = res => res.writeHead(code).end(JSON.stringify({ error: '视频已失效，请重新上传' }));
    await expect(processTake()).rejects.toThrow('视频已失效，请重新上传');
    respond = res => res.writeHead(code).end('{}');
    await expect(render()).rejects.toBeInstanceOf(BadRequestException);
  });

  it('虚拟演播室开关只放在渲染请求顶层，保留明确的演示和真人时间段', async () => {
    const matches = [
      { label: '演示', startSec: 0, endSec: 1, brollAsset: 'seg_room_broll.png' },
      { label: '真人', startSec: 1, endSec: 2.2 },
    ];
    const result = { ...film, studio: true, studioShots: 1 };
    respond = res => res.end(JSON.stringify(result));
    const take = { ...settings, sourceAsset, ...edited, matches };
    await expect(engine.renderLiveFilm('local', 'studio', '16:9', [take], true)).resolves.toEqual(result);
    expect(received[0].data).toEqual({ aspectRatio: '16:9', studio: true, takes: [{ asset, cues: edited.cues, matches }] });
  });

  it.each([[404, 'engine_rejected'], [503, 'engine_unavailable']] as const)(
    '引擎 %i 不回显响应体与录制信息，不重试', async (code, reason) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      respond = res => res.writeHead(code).end(JSON.stringify({ error: marker }));
      await expect(processTake()).rejects.toMatchObject({ code: reason });
      expect(warn.mock.calls).toEqual([['引擎真人后期失败：' + code]]);
      expect(received).toHaveLength(1);
    },
  );

  it('拒绝非 JSON 和过大的引擎响应，释放连接后下一次请求仍可正常完成', async () => {
    respond = res => res.end(marker);
    await expect(render()).rejects.toThrow('真人后期返回格式不正确');
    respond = res => res.end(JSON.stringify({ extra: 'x'.repeat(1024 * 1024) }));
    await expect(processTake()).rejects.toThrow('真人后期 与执行引擎连接中断');
    respond = res => res.end(JSON.stringify(film));
    await expect(render()).resolves.toEqual(film);
  });

  it('在等待响应头时取消请求，区别于普通断连且不重复提交', async () => {
    const abort = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(abort.signal);
    respond = () => abort.abort();
    await expect(processTake()).rejects.toThrow('真人后期 等待超时');
    respond = res => res.destroy();
    await expect(render()).rejects.toThrow('真人后期 与执行引擎连接中断');
    expect(received).toHaveLength(2);
  });

  it('HTTPS 引擎连接失败不会降级到 HTTP，也不会透出底层原因', async () => {
    const secure = jest.spyOn(https, 'request').mockImplementationOnce(() => { throw new Error(marker); });
    await expect(adapter('https://engine.test').processLiveTake('local', 'studio', operation))
      .rejects.toBeInstanceOf(BadGatewayException);
    expect(secure).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(received).toEqual([]);
  });
});

import { BadGatewayException, BadRequestException, ConflictException, Logger, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { EngineError, EngineStoryboard } from './engine-port';
import { StudioEngineAdapter } from './studio-engine.adapter';

const marker = 'MARKER_画面正文不进日志';

const storyboard: EngineStoryboard = {
  title: '雨夜',
  defaults: { voice: 'Vivian' },
  characters: { c1: { name: '林夏', look: '角色：林夏' } },
  shots: [{ id: 1, image: marker, characters: ['c1'], line: '', duration: 3, motion: '运镜：固定' }],
};

function adapter(env: Record<string, string | undefined> = { ENGINE_BASE_URL: 'http://engine.test' }) {
  return new StudioEngineAdapter(new ConfigService(env));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('StudioEngineAdapter', () => {
  const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  let warn: jest.SpiedFunction<Logger['warn']>;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  describe('本机 Flow 参考音色版本', () => {
    const id = 'b'.repeat(32);
    const path = `/files/_assets/local/voices/${id}/ref.wav`;
    const row = { id, mode: 'clone', ref_audio: path + '?v=123', ref_text: '  Testing one.  ' };
    const wav = 'RIFF....WAVE' + '0'.repeat(50);

    it('按实际 WAV 内容和去除首尾空白的文本绑定，同 ID 同时间替换文件也更新版本', async () => {
      const version = async (body: string, text = row.ref_text) => {
        fetchMock.mockResolvedValueOnce(json([{ ...row, ref_text: text }])).mockResolvedValueOnce(new Response(body));
        return adapter().localFlowCloneVersion(id);
      };
      const first = await version(wav);
      expect(fetchMock.mock.calls[0][0]).toBe('http://engine.test/api/assets/local/voices');
      expect(fetchMock.mock.calls[1][0]).toBe('http://engine.test' + path);
      const audioHex = createHash('sha256').update(wav).digest('hex');
      expect(first).toBe(createHash('sha256').update(audioHex + '\nTesting one.').digest('hex'));
      expect(await version(wav, row.ref_text.trim())).toBe(first);
      expect(await version(wav + '1')).not.toBe(first);
      expect(await version(wav, 'Testing two.')).not.toBe(first);
    });

    it('拒绝内置、已移除、缺参考文本、无有效音频或跨用户的资产，读取错误不暴露引擎信息', async () => {
      const engine = adapter();
      await expect(engine.localFlowCloneVersion('../')).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      for (const fields of [{ mode: 'builtin' }, { id: 'c'.repeat(32) }, { ref_text: ' ' },
        { ref_audio: null }, { ref_audio: path.replace('local', 'another') }]) {
        fetchMock.mockResolvedValueOnce(json([{ ...row, ...fields }]));
        await expect(engine.localFlowCloneVersion(id)).resolves.toBeNull();
      }
      for (const response of [new Response('', { status: 404 }), new Response(''), new Response('x'.repeat(99))]) {
        fetchMock.mockResolvedValueOnce(json([row])).mockResolvedValueOnce(response);
        await expect(engine.localFlowCloneVersion(id)).resolves.toBeNull();
      }
      for (const response of [json({ error: marker }, 500), json({ message: marker }), new Response(marker)]) {
        fetchMock.mockResolvedValueOnce(response);
        await expect(engine.localFlowCloneVersion(id)).rejects.toThrow('无法核验');
      }
      fetchMock.mockResolvedValueOnce(json([row])).mockResolvedValueOnce(json({ error: marker }, 500));
      await expect(engine.localFlowCloneVersion(id)).rejects.toThrow('无法核验');
    });
  });

  describe('发布中心最终成片上传', () => {
    const pack = '4915dbc9-3228-4f83-9d69-d10615d92296';
    const id = 'bfe5e2d8-691b-4204-a853-4fd62cdbe577';
    const input = () => Readable.from([Buffer.from('abc'), Buffer.from('def')]);
    const probe = {
      relPath: `_publish/${pack}/${id}.mp4`, kind: 'video', sizeBytes: 6,
      width: 160, height: 90, durationSec: 1, hasAudio: false,
    };

    it('按原顺序转发视频分块，并限制成片返回路径', async () => {
      const parts: string[] = [];
      fetchMock.mockImplementationOnce(async (url, init) => {
        expect(url).toBe(`http://engine.test/api/media/master-video/${pack}/${id}`);
        expect(init).toMatchObject({
          method: 'PUT', duplex: 'half', redirect: 'error',
          headers: { 'content-type': 'video/mp4', 'content-length': '6' },
        });
        for await (const part of init!.body as AsyncIterable<Uint8Array>) parts.push(Buffer.from(part).toString());
        return json(probe, 201);
      });
      const engine = adapter();
      await expect(engine.uploadPublishVideo(pack, id, input(), 6)).resolves.toEqual(probe);
      expect(parts).toEqual(['abc', 'def']);
      fetchMock.mockResolvedValueOnce(json({ ...probe, relPath: '../secret' }));
      await expect(engine.uploadPublishVideo(pack, id, input())).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('不向引擎发送非法路径、空文件或超过 1 GiB 的成片', async () => {
      const engine = adapter();
      await expect(engine.uploadPublishVideo('../', id, input())).rejects.toBeInstanceOf(BadRequestException);
      await expect(engine.uploadPublishVideo(pack, '../', input())).rejects.toBeInstanceOf(BadRequestException);
      await expect(engine.uploadPublishVideo(pack, id, input(), 0)).rejects.toBeInstanceOf(BadRequestException);
      await expect(engine.uploadPublishVideo(pack, id, input(), 1024 ** 3 + 1)).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('删除成片只允许传入合法的发布包 ID 和视频 ID，失败不透露引擎细节', async () => {
      const engine = adapter();
      await expect(engine.deletePublishVideo('../', id)).rejects.toBeInstanceOf(BadRequestException);
      await expect(engine.deletePublishVideo(pack, 'master.mp4')).rejects.toBeInstanceOf(BadRequestException);
      expect(fetchMock).not.toHaveBeenCalled();
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await expect(engine.deletePublishVideo(pack, id)).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledWith(`http://engine.test/api/media/master-video/${pack}/${id}`,
        expect.objectContaining({ method: 'DELETE', redirect: 'error' }));
      fetchMock.mockResolvedValueOnce(json({ error: marker }, 500));
      await expect(engine.deletePublishVideo(pack, id)).rejects.toThrow('成片清理失败');
      fetchMock.mockRejectedValueOnce(new Error(marker));
      await expect(engine.deletePublishVideo(pack, id)).rejects.toThrow('成片清理服务暂不可用');
    });

    it('保留可恢复的上传错误信息，隐藏内部错误', async () => {
      const engine = adapter();
      for (const [status, error] of [
        [400, '请上传有效的 MP4'], [404, '重启引擎'], [409, '标识已存在'], [413, '1 GiB'], [500, '保存失败'],
      ] as const) {
        fetchMock.mockResolvedValueOnce(json({ error: status === 400 ? error : marker }, status));
        await expect(engine.uploadPublishVideo(pack, id, input())).rejects.toThrow(error);
      }
      fetchMock.mockRejectedValueOnce(new Error(marker));
      await expect(engine.uploadPublishVideo(pack, id, input())).rejects.toThrow('上传中断');
    });
  });

  it('本机分身只发送选定参数并返回原始配音时长', async () => {
    const options = { enhance: false, shortenPauses: true, tempo: 1.15 };
    const video = { asset: 'seg_hook_rec.mp4', hasVideo: true, durationSec: 3.5, sourceAudioDurationSec: 4.2 };
    fetchMock.mockResolvedValueOnce(json(video));
    await expect(adapter().generateExplainerSegmentLocalAvatar('local', 'project', 'hook', options)).resolves.toEqual(video);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://engine.test/api/explainer/local/project/segments/hook/local-avatar');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ localAvatarOptions: options });
  });

  it('本地 LatentSync 通过独立接口等待最多 90 分钟，旧引擎 404 不重试其他模型', async () => {
    const options = { enhance: false, shortenPauses: true, tempo: 1.15 };
    const video = { asset: 'seg_hook_rec.mp4', hasVideo: true, durationSec: 3.5, sourceAudioDurationSec: 4.2 };
    const calls: unknown[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', part => { body += part; });
      req.on('end', () => {
        calls.push([req.method, req.url, JSON.parse(body)]);
        if (calls.length === 1) res.end(JSON.stringify(video));
        else res.writeHead(404).end('Not Found');
      });
    });
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const engine = adapter({ ENGINE_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      const run = () => engine.generateExplainerSegmentLocalLatentSync('local', 'p', 'hook', options);
      await expect(run()).resolves.toEqual(video);
      expect(timeout).toHaveBeenCalledWith(90 * 60_000);
      await expect(run()).rejects.toThrow('HTTP 404');
      const expected = ['POST', '/api/explainer/local/p/segments/hook/local-latentsync', { localAvatarOptions: options }];
      expect(calls).toEqual([expected, expected]);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('submits a single segment and fetches protected media with range support', async () => {
    const engine = adapter();
    const signal = new AbortController().signal;
    const file = 'agent-run-episode.json';
    fetchMock.mockResolvedValueOnce(json({ id: 'job-1', status: 'queued' }, 201));
    expect((await engine.submitVlog(file, 'request', 2, true, signal)).status).toBe('queued');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ kind: 'vlog-shot', options: { shot: 2, redo: true } });
    fetchMock.mockResolvedValueOnce(json({ id: 'job-2', status: 'running' }, 201));
    await engine.submitVlog(file, 'request-2', null, false, signal);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ kind: 'vlog-export' });
    for (const code of [206, 416]) {
      fetchMock.mockResolvedValueOnce(json({}, code));
      expect((await engine.vlogMedia(file, 'preview.mp4', signal, 'bytes=0-3')).status).toBe(code);
    }
    expect(fetchMock.mock.calls[2][1]?.headers).toEqual({ range: 'bytes=0-3' });
    fetchMock.mockResolvedValueOnce(json({}, 404));
    await expect(engine.vlogMedia(file, 'preview.mp4', signal)).rejects.toThrow('视频文件不存在');
    fetchMock.mockResolvedValueOnce(json({}, 500));
    await expect(engine.vlogMedia(file, 'preview.mp4', signal)).rejects.toThrow('读取视频失败');
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(engine.vlogMedia(file, 'preview.mp4', signal)).rejects.toThrow('执行引擎暂不可用');

    const withGrant = new StudioEngineAdapter(
      new ConfigService({ ENGINE_BASE_URL: 'http://engine.test' }),
      { grant: (_owner: string, kind: string) => (kind === 'video' ? 'video-grant-123' : undefined) } as never,
    );
    fetchMock.mockResolvedValueOnce(json({ id: 'job-3', status: 'queued' }, 201));
    await withGrant.submitVlog(file, 'request-3', null, false, signal, 'local');
    expect(fetchMock.mock.calls.at(-1)?.[1]?.headers).toEqual(expect.objectContaining({
      'x-studio-video-grant': 'video-grant-123',
    }));
  });

  it('探活、创建、保存，并按白名单提交步骤；响应正文不进日志', async () => {
    fetchMock
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ file: '分镜.json' }, 201))
      .mockResolvedValueOnce(json({ data: { shots: [], image: marker } }))
      .mockResolvedValueOnce(json({ id: 'job-9', status: 'queued', command: `studio run ${marker}` }));

    const result = await adapter({ ENGINE_BASE_URL: 'http://engine.test/', ENGINE_TIMEOUT_MS: '0' }).handoff(
      { file: '分镜', title: '雨夜', storyboard, step: 'images' },
      new AbortController().signal,
    );

    expect(result).toEqual({
      file: '分镜.json',
      shotCount: 1,
      job: { id: 'job-9', status: 'queued', step: 'images' },
    });
    const [probe, create, save, job] = fetchMock.mock.calls;
    expect(probe[0]).toBe('http://engine.test/api/storyboards');
    expect(probe[1]?.method).toBe('GET');
    expect(probe[1]?.body).toBeUndefined();
    expect(create[0]).toBe('http://engine.test/api/storyboards');
    expect(JSON.parse(String(create[1]?.body))).toEqual({ file: '分镜.json', title: '雨夜' });
    expect(save[0]).toBe(`http://engine.test/api/storyboards/${encodeURIComponent('分镜.json')}`);
    expect(JSON.parse(String(save[1]?.body))).toEqual({ data: storyboard });
    expect(JSON.parse(String(job[1]?.body))).toEqual({
      kind: 'run',
      file: '分镜.json',
      options: { only: 'images' },
    });
    for (const call of fetchMock.mock.calls) {
      const headers = call[1]?.headers as Record<string, string>;
      expect(headers.authorization).toBeUndefined();
      expect(headers.accept).toBe('application/json');
    }
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
  });

  it.each([
    ['audio', { kind: 'run', options: { only: 'audio' } }],
    ['cast', { kind: 'cast', options: {} }],
    ['qa', { kind: 'qa', options: {} }],
  ] as const)('步骤 %s 使用引擎白名单', async (step, expected) => {
    fetchMock
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ file: 'agent-draft.json' }, 201))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ id: 'job-1', status: 'queued' }));
    await adapter().handoff({ file: 'agent-draft.json', title: '雨夜', storyboard, step }, new AbortController().signal);
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toEqual({
      kind: expected.kind,
      file: 'agent-draft.json',
      options: expected.options,
    });
  });

  it('不提交步骤时只保存；同名分镜表改为覆盖', async () => {
    fetchMock
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ error: `已经有同名分镜表，${marker}` }, 400))
      .mockResolvedValueOnce(json({ data: { image: marker } }));
    const saved = await adapter().handoff(
      { file: 'agent-draft', title: '雨夜', storyboard },
      new AbortController().signal,
    );
    expect(saved.job).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(warn).not.toHaveBeenCalled();
  });

  it('引擎拒绝或没有任务 id 时只记录状态码', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: marker }, 500));
    await expect(adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard }, new AbortController().signal)).rejects.toEqual(
      new EngineError('engine_unavailable'),
    );
    expect(warn).toHaveBeenCalledWith('引擎探活失败：500');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);

    warn.mockClear();
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ error: marker }, 400));
    await expect(adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard }, new AbortController().signal)).rejects.toEqual(
      new EngineError('engine_rejected'),
    );
    expect(warn).toHaveBeenCalledWith('引擎创建分镜表失败：400');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    warn.mockClear();
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({}, 201))
      .mockResolvedValueOnce(json({ error: marker }, 422));
    await expect(adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard, step: 'images' }, new AbortController().signal)).rejects.toEqual(
      new EngineError('engine_rejected'),
    );
    expect(warn).toHaveBeenCalledWith('引擎保存分镜表失败：422');

    warn.mockClear();
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({}, 201))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ id: '', status: 'queued' }));
    await expect(adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard, step: 'qa' }, new AbortController().signal)).rejects.toEqual(
      new EngineError('engine_rejected'),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('网络失败、超时、调用方取消和非法参数', async () => {
    fetchMock.mockRejectedValueOnce(new Error(`connect ${marker}`));
    await expect(adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard }, new AbortController().signal)).rejects.toEqual(
      new EngineError('engine_unavailable'),
    );
    expect(warn).toHaveBeenCalledWith('引擎请求失败：GET /api/storyboards network');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);

    warn.mockClear();
    fetchMock.mockReset();
    fetchMock.mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init?.signal?.aborted) {
          abort();
          return;
        }
        init?.signal?.addEventListener('abort', abort);
      });
    });
    await expect(
      adapter({ ENGINE_BASE_URL: 'http://127.0.0.1:8780', ENGINE_TIMEOUT_MS: '1' }).handoff(
        { file: 'agent-draft', title: '雨夜', storyboard },
        new AbortController().signal,
      ),
    ).rejects.toEqual(new EngineError('engine_unavailable'));
    expect(warn.mock.calls[0][0]).toContain('timeout');

    warn.mockClear();
    const userAbort = new AbortController();
    userAbort.abort();
    await expect(adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard }, userAbort.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(warn).not.toHaveBeenCalled();

    fetchMock.mockReset();
    await expect(
      adapter().handoff({ file: '../secret', title: '雨夜', storyboard }, new AbortController().signal),
    ).rejects.toEqual(new EngineError('engine_rejected'));
    await expect(
      adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard, step: 'video' as 'images' }, new AbortController().signal),
    ).rejects.toEqual(new EngineError('engine_rejected'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('任务响应不是 JSON 时拒绝，429 视为瞬态不可用并透传 retryable 字段', async () => {
    fetchMock
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({}, 201))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(new Response('not-json', { status: 200 }));
    await expect(
      adapter().handoff({ file: 'agent-draft', title: '雨夜', storyboard, step: 'cast' }, new AbortController().signal),
    ).rejects.toEqual(new EngineError('engine_rejected'));

    fetchMock.mockResolvedValueOnce(json({ error: 'too many requests' }, 429));
    await expect(
      adapter().previewStatus('job-429', new AbortController().signal),
    ).rejects.toEqual(new EngineError('engine_unavailable'));

    fetchMock.mockResolvedValueOnce(json({
      id: 'job-r', status: 'failed', stage: '图生视频', progress: [0, 1], retryable: true, error_kind: 'rate_limit',
    }));
    await expect(adapter().previewStatus('job-r', new AbortController().signal)).resolves.toEqual({
      id: 'job-r', status: 'failed', stage: '图生视频', progress: [0, 1], retryable: true, errorKind: 'rate_limit',
    });
  });

  describe('StudioEngineAdapter 扩展接口与错误分支', () => {
    const signal = new AbortController().signal;
    const buf = Buffer.from('abc');

    it('口播二进制上传、删除与错误映射', async () => {
      const eng = adapter();
      fetchMock.mockResolvedValueOnce(json({ asset: 'rec.wav', hasVideo: false, durationSec: 1.5 }));
      await expect(eng.uploadExplainerRecording('local', 'p1', 's1', buf, 'audio/wav')).resolves.toMatchObject({ asset: 'rec.wav' });

      fetchMock.mockResolvedValueOnce(new Response('not-json', { status: 404 }));
      await expect(eng.uploadExplainerRecording('local', 'p1', 's1', buf, 'audio/wav')).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({ error: '格式坏了' }, 400));
      await expect(eng.uploadExplainerRecording('local', 'p1', 's1', buf, 'audio/wav')).rejects.toThrow('格式坏了');
      fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
      await expect(eng.uploadExplainerRecording('local', 'p1', 's1', buf, 'audio/wav')).rejects.toBeInstanceOf(BadRequestException);
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.uploadExplainerRecording('local', 'p1', 's1', buf, 'audio/wav')).rejects.toBeInstanceOf(BadGatewayException);

      // broll
      fetchMock.mockResolvedValueOnce(json({ asset: 'b.png', kind: 'image' }));
      await expect(eng.uploadExplainerBroll('local', 'p1', 's1', buf, 'image/png')).resolves.toEqual({ asset: 'b.png', kind: 'image' });
      fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
      await expect(eng.uploadExplainerBroll('local', 'p1', 's1', buf, 'image/png')).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({ error: '素材超限' }, 400));
      await expect(eng.uploadExplainerBroll('local', 'p1', 's1', buf, 'image/png')).rejects.toThrow('素材超限');
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.uploadExplainerBroll('local', 'p1', 's1', buf, 'image/png')).rejects.toBeInstanceOf(BadGatewayException);

      // avatar portrait
      fetchMock.mockResolvedValueOnce(json({ asset: 'p.png', width: 512, height: 512 }));
      await expect(eng.uploadExplainerAvatarPortrait('local', 'p1', buf, 'image/png')).resolves.toMatchObject({ width: 512 });
      fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
      await expect(eng.uploadExplainerAvatarPortrait('local', 'p1', buf, 'image/png')).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({}, 400));
      await expect(eng.uploadExplainerAvatarPortrait('local', 'p1', buf, 'image/png')).rejects.toBeInstanceOf(BadRequestException);
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.uploadExplainerAvatarPortrait('local', 'p1', buf, 'image/png')).rejects.toBeInstanceOf(BadGatewayException);

      // segment avatar video
      fetchMock.mockResolvedValueOnce(json({ asset: 'v.mp4', hasVideo: true, durationSec: 3 }));
      await expect(eng.uploadExplainerSegmentAvatarVideo('local', 'p1', 's1', buf)).resolves.toMatchObject({ hasVideo: true });
      expect(fetchMock.mock.calls.at(-1)?.[0]).toMatch(/avatar-video$/);
      fetchMock.mockResolvedValueOnce(json({ asset: 'v.mp4', hasVideo: true, durationSec: 3 }));
      await eng.uploadExplainerSegmentAvatarVideo('local', 'p1', 's1', buf, 'video/mp4', true);
      expect(fetchMock.mock.calls.at(-1)?.[0]).toMatch(/avatar-video\?preserveVoice=1$/);
      fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
      await expect(eng.uploadExplainerSegmentAvatarVideo('local', 'p1', 's1', buf)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({ error: '视频损坏' }, 400));
      await expect(eng.uploadExplainerSegmentAvatarVideo('local', 'p1', 's1', buf)).rejects.toThrow('视频损坏');
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.uploadExplainerSegmentAvatarVideo('local', 'p1', 's1', buf)).rejects.toBeInstanceOf(BadGatewayException);

      // avatar base video
      fetchMock.mockResolvedValueOnce(json({ asset: 'base.mp4', durationSec: 5, width: 720, height: 1280, portraitAsset: null }));
      await expect(eng.uploadExplainerAvatarBaseVideo('local', 'p1', buf, 'video/mp4', true)).resolves.toMatchObject({ asset: 'base.mp4' });
      expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('?saveDefault=1');
      fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
      await expect(eng.uploadExplainerAvatarBaseVideo('local', 'p1', buf, 'video/mp4')).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({ error: '底片无脸' }, 400));
      await expect(eng.uploadExplainerAvatarBaseVideo('local', 'p1', buf, 'video/mp4')).rejects.toThrow('底片无脸');
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.uploadExplainerAvatarBaseVideo('local', 'p1', buf, 'video/mp4')).rejects.toBeInstanceOf(BadGatewayException);

      // deletes
      fetchMock.mockResolvedValueOnce(json({}, 200));
      await expect(eng.deleteExplainerSegmentMedia('local', 'p1', 's1', 'broll')).resolves.toEqual({ deleted: true });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.deleteExplainerSegmentMedia('local', 'p1', 's1', 'recording')).resolves.toEqual({ deleted: true });
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.deleteExplainerSegmentMedia('local', 'p1', 's1', 'recording')).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.deleteExplainerAvatarPortrait('local', 'p1')).resolves.toEqual({ deleted: true });
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.deleteExplainerAvatarPortrait('local', 'p1')).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.deleteExplainerAvatarBaseVideo('local', 'p1')).resolves.toEqual({ deleted: true });
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.deleteExplainerAvatarBaseVideo('local', 'p1')).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.deleteExplainerWorkspace('local', 'p1')).resolves.toBeUndefined();
      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(eng.deleteExplainerWorkspace('local', 'p1')).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.deleteExplainerWorkspace('local', 'p1')).rejects.toBeInstanceOf(EngineError);
    });

    it('口播本地配音、定妆照套用、默认分身与本地分身状态', async () => {
      const eng = adapter();
      fetchMock.mockResolvedValueOnce(json({ asset: 'a.wav', hasVideo: false, durationSec: 2.1, provider: 'local' }));
      await expect(eng.synthesizeExplainerSegmentLocalTts('local', 'p1', 's1', { narration: '你好' })).resolves.toMatchObject({ provider: 'local' });
      fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
      await expect(eng.synthesizeExplainerSegmentLocalTts('local', 'p1', 's1', { narration: '你好' })).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({ error: '音色不存在' }, 404));
      await expect(eng.synthesizeExplainerSegmentLocalTts('local', 'p1', 's1', { narration: '你好' })).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({ error: '台词过长' }, 400));
      await expect(eng.synthesizeExplainerSegmentLocalTts('local', 'p1', 's1', { narration: '你好' })).rejects.toThrow('台词过长');
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.synthesizeExplainerSegmentLocalTts('local', 'p1', 's1', { narration: '你好' })).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({ asset: 'c.png', characterId: 'c1', width: 512, height: 512 }));
      await expect(eng.setExplainerAvatarFromCharacter('local', 'p1', 'c1')).resolves.toMatchObject({ characterId: 'c1' });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.setExplainerAvatarFromCharacter('local', 'p1', 'c1')).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 400));
      await expect(eng.setExplainerAvatarFromCharacter('local', 'p1', 'c1')).rejects.toBeInstanceOf(BadRequestException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.setExplainerAvatarFromCharacter('local', 'p1', 'c1')).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({ hasDefaultPortrait: true, hasDefaultBaseVideo: true }));
      await expect(eng.saveExplainerDefaultAvatar('local', 'p1')).resolves.toEqual({ hasDefaultPortrait: true, hasDefaultBaseVideo: true });
      fetchMock.mockResolvedValueOnce(json({ error: '无形象' }, 400));
      await expect(eng.saveExplainerDefaultAvatar('local', 'p1')).rejects.toThrow('无形象');
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.saveExplainerDefaultAvatar('local', 'p1')).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({ portraitAsset: 'p.png', baseVideoAsset: null, baseVideoDurationSec: null }));
      await expect(eng.applyExplainerDefaultAvatar('local', 'p1')).resolves.toMatchObject({ portraitAsset: 'p.png' });
      fetchMock.mockResolvedValueOnce(json({}, 400));
      await expect(eng.applyExplainerDefaultAvatar('local', 'p1')).rejects.toBeInstanceOf(BadRequestException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.applyExplainerDefaultAvatar('local', 'p1')).rejects.toBeInstanceOf(EngineError);

      // local avatar status
      fetchMock.mockResolvedValueOnce(json({ available: true, cached: true, modelRepo: 'repo', hasDefaultPortrait: true, hasDefaultBaseVideo: false }));
      await expect(eng.getExplainerLocalAvatarStatus('local')).resolves.toMatchObject({ available: true });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.getExplainerLocalAvatarStatus('local')).resolves.toMatchObject({ available: false, reason: expect.stringContaining('尚未加载') });
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.getExplainerLocalAvatarStatus('local')).resolves.toMatchObject({ available: false, reason: '获取本机数字分身状态失败' });
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.getExplainerLocalAvatarStatus('local')).resolves.toMatchObject({ available: false, reason: '获取本机数字分身状态失败' });

      // localAvatarResult branches
      const avatarOpts = { enhance: true, shortenPauses: true, tempo: 1 };
      fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
      await expect(eng.generateExplainerSegmentLocalAvatar('local', 'p1', 's1', avatarOpts)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({ error: '缺少底片' }, 404));
      await expect(eng.generateExplainerSegmentLocalAvatar('local', 'p1', 's1', avatarOpts)).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({ error: '参数错' }, 400));
      await expect(eng.generateExplainerSegmentLocalAvatar('local', 'p1', 's1', avatarOpts)).rejects.toThrow('参数错');
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.generateExplainerSegmentLocalAvatar('local', 'p1', 's1', avatarOpts)).rejects.toBeInstanceOf(EngineError);
      fetchMock.mockResolvedValueOnce(new Response('not-json', { status: 200 }));
      await expect(eng.generateExplainerSegmentLocalAvatar('local', 'p1', 's1', avatarOpts)).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('封面上传只接受引擎约定的底图文件，候选生成使用已保存的封面设计', async () => {
      const eng = adapter();
      const buf = Buffer.from('image');
      const upload = () => eng.uploadExplainerCoverSource('local', 'p1', buf, 'image/webp');
      fetchMock.mockResolvedValueOnce(json({ asset: 'cover_source.png' }));
      await expect(upload()).resolves.toEqual({ asset: 'cover_source.png' });
      expect(fetchMock).toHaveBeenCalledWith('http://engine.test/api/explainer/local/p1/cover-source', expect.objectContaining({
        method: 'PUT', headers: { 'content-type': 'image/webp' }, body: new Uint8Array(buf),
      }));
      fetchMock.mockResolvedValueOnce(json({ asset: 'somewhere.png' }));
      await expect(upload()).rejects.toThrow('返回格式不正确');
      fetchMock.mockResolvedValueOnce(new Response('not-json'));
      await expect(upload()).rejects.toThrow('返回格式不正确');
      fetchMock.mockResolvedValueOnce(json({ error: '底图无效' }, 400));
      await expect(upload()).rejects.toThrow('底图无效');
      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(upload()).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(upload()).rejects.toBeInstanceOf(BadGatewayException);

      const payload = {
        title: '主标题', topic: '话题', coverTitle: '标题', coverSubtitle: '', trimSilence: true, segments: [],
        coverDesign: { template: 'product' as const, highlight: '', source: 'upload', locked: true },
      };
      const generate = () => eng.generateExplainerCovers('local', 'p1', payload);
      const expected = { version: 'f'.repeat(32), candidates: [] };
      fetchMock.mockResolvedValueOnce(json(expected));
      await expect(generate()).resolves.toEqual(expected);
      expect(fetchMock).toHaveBeenLastCalledWith('http://engine.test/api/explainer/local/p1/covers', expect.objectContaining({
        method: 'POST', body: JSON.stringify(payload),
      }));
      fetchMock.mockResolvedValueOnce(json({ error: '请选择底图' }, 400));
      await expect(generate()).rejects.toThrow('请选择底图');
      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(generate()).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(generate()).rejects.toThrow('HTTP 404');
      fetchMock.mockResolvedValueOnce(new Response('not-json'));
      await expect(generate()).rejects.toThrow('返回格式不正确');
    });

    it('口播素材包、流式读取、媒体适配与发布文件接口', async () => {
      const eng = adapter();
      const packPayload = {
        title: 't', topic: 'tp', coverTitle: 'ct', coverSubtitle: 'cs', trimSilence: false,
        segments: [{ id: 's1', role: 'hook', label: '开场', narration: 'hi', visualType: 'avatar' }],
      };
      fetchMock.mockResolvedValueOnce(json({ packDir: '/tmp/p', assetCount: 2 }));
      await expect(eng.exportExplainerPack('local', 'p1', packPayload)).resolves.toMatchObject({ assetCount: 2 });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.exportExplainerPack('local', 'p1', packPayload)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockResolvedValueOnce(json({}, 400));
      await expect(eng.exportExplainerPack('local', 'p1', packPayload)).rejects.toBeInstanceOf(BadRequestException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.exportExplainerPack('local', 'p1', packPayload)).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({}, 206));
      await expect(eng.explainerMedia('local', 'p1', 'aroll_merged.mp4', signal, 'bytes=0-1')).resolves.toHaveProperty('status', 206);
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.explainerMedia('local', 'p1', 'aroll_merged.mp4', signal)).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.explainerMedia('local', 'p1', 'aroll_merged.mp4', signal)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.explainerMedia('local', 'p1', 'aroll_merged.mp4', signal)).rejects.toBeInstanceOf(BadGatewayException);

      // media probe / check / adapt / transcode / bundle / publishFile
      fetchMock.mockResolvedValueOnce(json({ sizeBytes: 100 }));
      await expect(eng.probeMedia('a.mp4')).resolves.toEqual({ sizeBytes: 100 });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.probeMedia('a.mp4')).resolves.toBeNull();
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.probeMedia('a.mp4')).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({ passed: true }));
      await expect(eng.checkMediaSpec('a.mp4', {})).resolves.toEqual({ passed: true });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.checkMediaSpec('a.mp4', {})).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.checkMediaSpec('a.mp4', {})).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({ relPath: 'c.png' }));
      await expect(eng.adaptMediaCover({ sourceRelPath: 's.png', outputRelPath: 'c.png' })).resolves.toEqual({ relPath: 'c.png' });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.adaptMediaCover({ sourceRelPath: 's.png', outputRelPath: 'c.png' })).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({ error: '比例错' }, 400));
      await expect(eng.adaptMediaCover({ sourceRelPath: 's.png', outputRelPath: 'c.png' })).rejects.toThrow('比例错');
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.adaptMediaCover({ sourceRelPath: 's.png', outputRelPath: 'c.png' })).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({ id: 'tj1', status: 'queued', outputRelPath: 'out.mp4' }));
      await expect(eng.transcodeMediaSpec({ sourceRelPath: 'a.mp4', outputRelPath: 'fallback.mp4', spec: {}, requestId: 'r1' })).resolves.toMatchObject({ outputRelPath: 'out.mp4' });
      fetchMock.mockResolvedValueOnce(json({ id: 'tj2', status: 'queued' }));
      await expect(eng.transcodeMediaSpec({ sourceRelPath: 'a.mp4', outputRelPath: 'fallback.mp4', spec: {} })).resolves.toMatchObject({ outputRelPath: 'fallback.mp4' });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.transcodeMediaSpec({ sourceRelPath: 'a.mp4', outputRelPath: 'o.mp4', spec: {} })).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 400));
      await expect(eng.transcodeMediaSpec({ sourceRelPath: 'a.mp4', outputRelPath: 'o.mp4', spec: {} })).rejects.toBeInstanceOf(BadRequestException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.transcodeMediaSpec({ sourceRelPath: 'a.mp4', outputRelPath: 'o.mp4', spec: {} })).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({ bundleRelDir: 'b', files: [] }));
      await expect(eng.buildMediaBundle({})).resolves.toEqual({ bundleRelDir: 'b', files: [] });
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.buildMediaBundle({})).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.buildMediaBundle({})).rejects.toBeInstanceOf(EngineError);

      await expect(eng.publishFile('../secret', signal)).rejects.toBeInstanceOf(BadRequestException);
      fetchMock.mockResolvedValueOnce(json({}, 200));
      await expect(eng.publishFile('/vlog/a b.mp4', signal, 'bytes=0-1')).resolves.toHaveProperty('status', 200);
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.publishFile('vlog/a.mp4', signal)).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.publishFile('vlog/a.mp4', signal)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.publishFile('vlog/a.mp4', signal)).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('外部任务与动作复刻/选材池/Vlog 扩展接口', async () => {
      const eng = adapter();
      fetchMock.mockResolvedValueOnce(json({ id: 'ext-1' }));
      await expect(eng.startExternalJob({ kind: 'explainer-voice', title: 't', argv: [], project: 'p' })).resolves.toEqual({ id: 'ext-1' });
      fetchMock.mockResolvedValueOnce(json({ id: '' }));
      await expect(eng.startExternalJob({ kind: 'explainer-voice', title: 't', argv: [], project: 'p' })).resolves.toBeNull();
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.startExternalJob({ kind: 'explainer-voice', title: 't', argv: [], project: 'p' })).resolves.toBeNull();
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.startExternalJob({ kind: 'explainer-voice', title: 't', argv: [], project: 'p' })).resolves.toBeNull();

      await expect(eng.updateExternalJob('', { stage: 's' })).resolves.toBeUndefined();
      fetchMock.mockResolvedValueOnce(json({}));
      await expect(eng.updateExternalJob('ext-1', { status: 'succeeded' })).resolves.toBeUndefined();
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.updateExternalJob('ext-1', { status: 'failed' })).resolves.toBeUndefined();

      // dance frame & pool upload & media & outfit
      fetchMock.mockResolvedValueOnce(json({ ok: true }));
      await expect(eng.uploadDanceFrame('local', 'd1', 'a', buf, 'image/png')).resolves.toEqual({ ok: true });
      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(eng.uploadDanceFrame('local', 'd1', 'a', buf, 'image/png')).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({ error: '图太大' }, 400));
      await expect(eng.uploadDanceFrame('local', 'd1', 'a', buf, 'image/png')).rejects.toThrow('图太大');
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.uploadDanceFrame('local', 'd1', 'a', buf, 'image/png')).rejects.toBeInstanceOf(BadGatewayException);

      fetchMock.mockResolvedValueOnce(json({ id: 'p1', title: 't', verdict: 'pass', score: 90, warnings: [], metrics: {} }));
      await expect(eng.uploadDancePoolVideo('local', 'p1', buf, 'video/mp4', '标题')).resolves.toMatchObject({ id: 'p1' });
      fetchMock.mockResolvedValueOnce(json({ error: '解码失败' }, 400));
      await expect(eng.uploadDancePoolVideo('local', 'p1', buf, 'video/mp4')).rejects.toThrow('解码失败');
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.uploadDancePoolVideo('local', 'p1', buf, 'video/mp4')).rejects.toBeInstanceOf(BadGatewayException);

      fetchMock.mockResolvedValueOnce(json({}, 200));
      await expect(eng.danceOutfitImage('o1', true, signal)).resolves.toHaveProperty('status', 200);
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.danceOutfitImage('o1', false, signal)).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.danceOutfitImage('o1', false, signal)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.danceOutfitImage('o1', false, signal)).rejects.toBeInstanceOf(BadGatewayException);

      fetchMock.mockResolvedValueOnce(json({}, 416));
      await expect(eng.danceMedia('local', 'd1', 'final.mp4', signal, 'bytes=0-1')).resolves.toHaveProperty('status', 416);
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.danceMedia('local', 'd1', 'final.mp4', signal)).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.danceMedia('local', 'd1', 'final.mp4', signal)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.danceMedia('local', 'd1', 'final.mp4', signal)).rejects.toBeInstanceOf(BadGatewayException);

      fetchMock.mockResolvedValueOnce(json({}, 200));
      await expect(eng.dancePoolMedia('local', 'p1', 'thumb.jpg', signal, 'bytes=0-1')).resolves.toHaveProperty('status', 200);
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.dancePoolMedia('local', 'p1', 'thumb.jpg', signal)).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.dancePoolMedia('local', 'p1', 'thumb.jpg', signal)).rejects.toBeInstanceOf(BadGatewayException);
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.dancePoolMedia('local', 'p1', 'thumb.jpg', signal)).rejects.toBeInstanceOf(BadGatewayException);

      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.deleteDancePoolWorkspace('local', 'p1')).resolves.toBeUndefined();
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.deleteDancePoolWorkspace('local', 'p1')).rejects.toBeInstanceOf(EngineError);

      // opening, removeRole, replaceVlogShot, updateVlogOrder
      fetchMock.mockResolvedValueOnce(json({ image: 'open.png' }));
      await expect(eng.opening('a.json', 'POST', 'local', { generate: true })).resolves.toEqual({ image: 'open.png' });
      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(eng.opening('a.json', 'PUT', 'local', buf, 'image/png')).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({ error: '图片错' }, 400));
      await expect(eng.opening('a.json', 'DELETE', 'local')).rejects.toThrow('图片错');
      fetchMock.mockRejectedValueOnce(new Error('net'));
      await expect(eng.opening('a.json', 'GET', 'local')).rejects.toBeInstanceOf(BadGatewayException);

      fetchMock.mockResolvedValueOnce(json({}, 200));
      await expect(eng.removeRole('local', 'c1')).resolves.toBeUndefined();
      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(eng.removeRole('local', 'c1')).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({}, 404));
      await expect(eng.removeRole('local', 'c1')).rejects.toBeInstanceOf(NotFoundException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.removeRole('local', 'c1')).rejects.toBeInstanceOf(BadGatewayException);

      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(eng.replaceVlogShot('a.json', storyboard.shots[0], signal)).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.replaceVlogShot('a.json', storyboard.shots[0], signal)).rejects.toBeInstanceOf(EngineError);

      fetchMock.mockResolvedValueOnce(json({}, 409));
      await expect(eng.updateVlogOrder('a.json', storyboard)).rejects.toBeInstanceOf(ConflictException);
      fetchMock.mockResolvedValueOnce(json({}, 500));
      await expect(eng.updateVlogOrder('a.json', storyboard)).rejects.toBeInstanceOf(BadGatewayException);
    });
  });
});

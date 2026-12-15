import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RunStore } from './run-store';
import { StudioEngineAdapter } from './studio-engine.adapter';
import { WorkspaceController } from './workspace.controller';

describe('WorkspaceController 实验室本地代理', () => {
  const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  const prevManaged = process.env.STUDIO_MANAGED;

  function createController() {
    const adapter = new StudioEngineAdapter(
      new ConfigService({ ENGINE_BASE_URL: 'http://engine.test' }),
      {
        grant: (_owner: string, kind: string) => {
          if (kind === 'video') return 'video-grant';
          if (kind === 'text') return 'text-grant';
          if (kind === 'image') return 'image-grant';
          return undefined;
        },
      } as never,
    );
    return new WorkspaceController({} as RunStore, new ConfigService({ ENGINE_BASE_URL: 'http://engine.test' }), adapter);
  }

  beforeEach(() => {
    delete process.env.STUDIO_MANAGED;
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    if (prevManaged === undefined) delete process.env.STUDIO_MANAGED;
    else process.env.STUDIO_MANAGED = prevManaged;
  });

  it('为 video 附加视频授权，为带看图质检的 qa-check 附加文字授权', async () => {
    const ctrl = createController();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'job-v', status: 'queued' }), { status: 201 }));
    await ctrl.submitLocal({ kind: 'video', options: { prompt: 'wind' } as never });
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual(expect.objectContaining({
      'x-studio-video-grant': 'video-grant',
    }));

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'job-t', status: 'queued' }), { status: 201 }));
    await ctrl.submitLocal({ kind: 'tts', options: { text: '你好' } as never });
    const ttsHeaders = fetchMock.mock.calls[1][1]?.headers as Record<string, string>;
    expect(ttsHeaders['x-studio-video-grant']).toBeUndefined();
    expect(ttsHeaders['x-studio-text-grant']).toBeUndefined();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'job-qa1', status: 'queued' }), { status: 201 }));
    await ctrl.submitLocal({ kind: 'qa-check', options: { with_vision: false } });
    const qaPlainHeaders = fetchMock.mock.calls[2][1]?.headers as Record<string, string>;
    expect(qaPlainHeaders['x-studio-text-grant']).toBeUndefined();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'job-qa2', status: 'queued' }), { status: 201 }));
    await ctrl.submitLocal({ kind: 'qa-check', options: { with_vision: true } });
    expect(fetchMock.mock.calls[3][1]?.headers).toEqual(expect.objectContaining({
      'x-studio-text-grant': 'text-grant',
    }));
  });

  it('原样透传引擎对实验室参数的 400 校验错误并在托管模式拒绝访问', async () => {
    const ctrl = createController();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: '角色参考生视频需要先选择一张图' }), { status: 400 }));
    await expect(ctrl.submitLocal({ kind: 'video', options: {} })).rejects.toThrow(
      new BadRequestException('角色参考生视频需要先选择一张图'),
    );

    process.env.STUDIO_MANAGED = '1';
    await expect(ctrl.submitLocal({ kind: 'video', options: {} })).rejects.toThrow(NotFoundException);
  });
});

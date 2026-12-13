import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VolcengineTtsService } from './volcengine-tts.service';

describe('VolcengineTtsService', () => {
  const envKeys = [
    'VOLCENGINE_VOICE_DIR',
    'VOLCENGINE_TTS_APP_ID',
    'VOLCENGINE_TTS_ACCESS_TOKEN',
    'VOLCENGINE_TTS_CLUSTER',
    'VOLCENGINE_TTS_SPEAKER_ID',
  ] as const;
  const savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};
  let dir: string;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    dir = mkdtempSync(join(tmpdir(), 'volcengine-tts-test-'));
    process.env.VOLCENGINE_VOICE_DIR = dir;
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test('未配置与环境变量兜底状态查询（绝不返回 accessToken 明文）', () => {
    const svc = new VolcengineTtsService();
    expect(svc.status('local')).toEqual({
      configured: false,
      source: 'none',
      cluster: 'volcano_icl',
    });

    process.env.VOLCENGINE_TTS_APP_ID = '1234567890';
    process.env.VOLCENGINE_TTS_ACCESS_TOKEN = 'secret-env-token';
    process.env.VOLCENGINE_TTS_SPEAKER_ID = 'S_env_speaker';
    process.env.VOLCENGINE_TTS_CLUSTER = 'volcano_icl_custom';

    const status = svc.status('local');
    expect(status).toEqual({
      configured: true,
      source: 'env',
      appIdMasked: '123***890',
      cluster: 'volcano_icl_custom',
      speakerId: 'S_env_speaker',
    });
    expect(JSON.stringify(status)).not.toContain('secret-env-token');
  });

  test('每账号 AES-256-GCM 加密持久化、0o600 权限、账号隔离与删除回退', () => {
    const svc = new VolcengineTtsService();
    const userB = 'b'.repeat(64);

    const saved = svc.save('local', {
      appId: 'app_987654321',
      accessToken: 'super-secret-token-abc',
      cluster: 'volcano_icl',
      speakerId: 'S_user_001',
    });
    expect(saved).toEqual({
      configured: true,
      source: 'user',
      appIdMasked: 'app***321',
      cluster: 'volcano_icl',
      speakerId: 'S_user_001',
    });
    expect(JSON.stringify(saved)).not.toContain('super-secret-token-abc');

    const storedRaw = readFileSync(join(dir, 'local.json'), 'utf8');
    expect(storedRaw).not.toContain('super-secret-token-abc');
    expect(statSync(join(dir, 'local.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, '.key')).mode & 0o777).toBe(0o600);

    // 另一账号不可见
    expect(svc.status(userB)).toEqual({
      configured: false,
      source: 'none',
      cluster: 'volcano_icl',
    });

    // 参数校验
    expect(() => svc.save('local', { appId: '', accessToken: 'tok', speakerId: 'S_1' })).toThrow(BadRequestException);
    expect(() => svc.save('local', { appId: 'app', accessToken: '', speakerId: 'S_1' })).toThrow(BadRequestException);
    expect(() => svc.save('local', { appId: 'app', accessToken: 'tok', speakerId: '' })).toThrow(BadRequestException);

    // 删除后回退到 env（若有）或 none
    process.env.VOLCENGINE_TTS_APP_ID = 'env_app_12345';
    process.env.VOLCENGINE_TTS_ACCESS_TOKEN = 'env_tok';
    process.env.VOLCENGINE_TTS_SPEAKER_ID = 'S_env';
    expect(svc.remove('local')).toMatchObject({ configured: true, source: 'env', speakerId: 'S_env' });
  });

  test('synthesize 调用火山引擎 TTS v1 接口并解码 base64 WAV，异常时安全报错', async () => {
    const svc = new VolcengineTtsService();
    await expect(svc.synthesize('local', '你好世界')).rejects.toThrow(BadRequestException);

    svc.save('local', {
      appId: 'app-001',
      accessToken: 'tok-xyz-123',
      speakerId: 'S_clone_88',
    });

    const fakeWav = Buffer.from('RIFF....WAVEfmt ');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 3000, message: 'Success', data: fakeWav.toString('base64') }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const out = await svc.synthesize('local', '今天拆解 3 个要点', { speedRatio: 1.1 });
    expect(out.equals(fakeWav)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://openspeech.bytedance.com/api/v1/tts');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer;tok-xyz-123');
    const reqBody = JSON.parse(String(init.body));
    expect(reqBody.app).toEqual({ appid: 'app-001', token: 'tok-xyz-123', cluster: 'volcano_icl' });
    expect(reqBody.user).toEqual({ uid: 'local' });
    expect(reqBody.audio).toEqual({ voice_type: 'S_clone_88', encoding: 'wav', speed_ratio: 1.1 });
    expect(reqBody.request).toMatchObject({
      text: '今天拆解 3 个要点',
      text_type: 'plain',
      operation: 'query',
    });

    // 非 3000 业务码
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 3010, message: 'quota exceeded' }), { status: 200 }),
    );
    await expect(svc.synthesize('local', '测试失败')).rejects.toThrow(BadGatewayException);

    // HTTP 非 200
    fetchMock.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }));
    await expect(svc.synthesize('local', '测试 HTTP 502')).rejects.toThrow(BadGatewayException);

    // 网络错误
    fetchMock.mockRejectedValueOnce(new Error('network error'));
    await expect(svc.synthesize('local', '测试网络异常')).rejects.toThrow(BadGatewayException);
  });
});

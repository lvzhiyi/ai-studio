import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelSettings } from '../llm/model-settings';
import { VolcengineTtsService } from './volcengine-tts.service';

describe('VolcengineTtsService', () => {
  const envKeys = [
    'MODEL_DATA_DIR',
    'VOLCENGINE_VOICE_DIR',
    'VOLCENGINE_TTS_APP_ID',
    'VOLCENGINE_TTS_ACCESS_TOKEN',
    'VOLCENGINE_TTS_CLUSTER',
    'VOLCENGINE_TTS_RESOURCE_ID',
    'VOLCENGINE_TTS_API_VERSION',
    'VOLCENGINE_TTS_SPEAKER_ID',
  ] as const;
  const savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};
  let dir: string;
  let modelDir: string;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    dir = mkdtempSync(join(tmpdir(), 'volcengine-tts-test-'));
    modelDir = mkdtempSync(join(tmpdir(), 'volcengine-model-test-'));
    process.env.VOLCENGINE_VOICE_DIR = dir;
    process.env.MODEL_DATA_DIR = modelDir;
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(modelDir, { recursive: true, force: true });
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

  test('通过 ModelSettings 管理声音复刻 2.0（v3），脱敏展示并拼装 PCM 为标准 WAV', async () => {
    const models = new ModelSettings();

    // 校验缺失或非法字段：v1 必须填 appId，v3 可留空 appId，两者均校验 speakerId 与 speedRatio
    expect(() =>
      models.add('local', {
        provider: 'volcengineVoice1',
        model: 'volcano_icl',
        name: '旧版音色',
        apiKey: 'tok-v1-secret',
        appId: '',
        speakerId: 'S_5YSOBVvj2',
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      models.add('local', {
        provider: 'volcengineVoice2',
        model: 'seed-icl-2.0',
        name: '我的音色',
        apiKey: 'tok-v3-secret',
        appId: '',
        speakerId: '',
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      models.add('local', {
        provider: 'volcengineVoice2',
        model: 'seed-icl-2.0',
        name: '我的音色',
        apiKey: 'tok-v3-secret',
        appId: 'app-987654321',
        speakerId: 'S_5YSOBVvj2',
        speedRatio: 2.5,
      }),
    ).toThrow(BadRequestException);

    // v3 不填 appId 也可保存并使用 X-Api-Key 鉴权
    const noAppAdded = models.add('local', {
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '仅 Key 音色',
      apiKey: 'tok-v3-key-only',
      appId: '',
      speakerId: 'S_5YSOBVvj2',
    });
    const noAppProfile = noAppAdded.profiles.find((p) => p.name === '仅 Key 音色')!;
    expect(noAppProfile.appIdMasked).toBeUndefined();

    const added = models.add('local', {
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '科技口播',
      apiKey: 'tok-v3-secret-999',
      appId: 'app-987654321',
      speakerId: 'S_5YSOBVvj2',
      speedRatio: 1.15,
    });
    const profile = added.profiles.find((p) => p.name === '科技口播')!;
    expect(profile).toMatchObject({
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '科技口播',
      speakerId: 'S_5YSOBVvj2',
      appIdMasked: 'app***321',
      speedRatio: 1.15,
    });
    expect(JSON.stringify(added)).not.toContain('tok-v3-secret-999');
    expect(JSON.stringify(added)).not.toContain('app-987654321');

    models.select('local', 'voice', profile.id);
    const svc = new VolcengineTtsService(models);
    expect(svc.status('local')).toEqual({
      configured: true,
      source: 'user',
      appIdMasked: 'app***321',
      cluster: 'seed-icl-2.0',
      speakerId: 'S_5YSOBVvj2',
    });

    const pcmA = Buffer.from([1, 2, 3, 4]);
    const pcmB = Buffer.from([5, 6, 7, 8]);
    const ndjson = [
      JSON.stringify({ code: 0, data: pcmA.toString('base64') }),
      JSON.stringify({ code: 0, data: pcmB.toString('base64') }),
      JSON.stringify({ code: 20000000, message: 'ok' }),
    ].join('\n');
    fetchMock.mockResolvedValueOnce(new Response(ndjson, { status: 200 }));

    const wav = await svc.synthesize('local', '你敢信吗？这个引擎只有一点二兆。');
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.subarray(36, 40).toString('ascii')).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(8);
    expect(wav.subarray(44).equals(Buffer.concat([pcmA, pcmB]))).toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://openspeech.bytedance.com/api/v3/tts/unidirectional');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Api-Key']).toBe('tok-v3-secret-999');
    expect(headers['X-Api-Resource-Id']).toBe('seed-icl-2.0');
    expect(headers['X-Api-Request-Id']).toBeTruthy();
    expect(headers['X-Api-App-Id']).toBeUndefined();
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      user: { uid: 'local' },
      req_params: {
        text: '你敢信吗？这个引擎只有一点二兆。',
        speaker: 'S_5YSOBVvj2',
        audio_params: {
          format: 'pcm',
          sample_rate: 24000,
          speech_rate: 15,
        },
      },
    });

    // 若 X-Api-Key 返回 401 且配置了 appId，自动回退 X-Api-App-Key + X-Api-Access-Key 重试成功
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ header: { code: 45000010, message: 'grant not found' } }), { status: 401 }),
      )
      .mockResolvedValueOnce(new Response(ndjson, { status: 200 }));
    const fallbackWav = await svc.synthesize('local', '旧版双头回退测试', {
      sectionId: 'group-id', direction: '自然提问',
    });
    const fallbackParams = JSON.parse(String((fetchMock.mock.calls[2][1] as RequestInit).body)).req_params;
    expect(fallbackParams.section_id).toBe('group-id');
    expect(fallbackParams).not.toHaveProperty('context_texts');
    expect(fallbackWav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    const fallbackHeaders = (fetchMock.mock.calls[2][1] as RequestInit).headers as Record<string, string>;
    expect(fallbackHeaders['X-Api-App-Key']).toBe('app-987654321');
    expect(fallbackHeaders['X-Api-Access-Key']).toBe('tok-v3-secret-999');

    // v3 返回 HTTP 401 + 45000010 时，返回清晰中文排查提示且不泄露密钥或台词
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ header: { code: 45000010, message: 'load grant: requested grant not found in SaaS storage' } }),
          { status: 401 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ header: { code: 45000010, message: 'load grant: requested grant not found in SaaS storage' } }),
          { status: 401 },
        ),
      );
    const authErrTask = svc.synthesize('local', '敏感台词鉴权测试');
    await expect(authErrTask).rejects.toThrow(/HTTP 401.*code=45000010.*鉴权失败/);
    await expect(authErrTask).rejects.not.toThrow(/tok-v3-secret-999|app-987654321|敏感台词鉴权测试/);

    // v3 返回业务错误码时安全报错且不泄露密钥或台词
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 55000000, message: 'resource mismatch' }), { status: 200 }),
    );
    const errTask = svc.synthesize('local', '敏感台词内容');
    await expect(errTask).rejects.toThrow(/code=55000000/);
    await expect(errTask).rejects.not.toThrow(/tok-v3-secret-999|敏感台词内容/);
  });

  test('ModelSettings.update 免重填密钥更新名称与语速，并支持按指定 profileId 覆盖语速合成', async () => {
    const models = new ModelSettings();
    const addedA = models.add('local', {
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '音色 A',
      apiKey: 'tok-a-secret',
      speakerId: 'S_voice_a',
      speedRatio: 1.0,
    });
    const profileA = addedA.profiles.find((p) => p.name === '音色 A')!;

    const addedB = models.add('local', {
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '音色 B',
      apiKey: 'tok-b-secret',
      speakerId: 'S_voice_b',
      speedRatio: 1.05,
    });
    const profileB = addedB.profiles.find((p) => p.name === '音色 B')!;

    // 激活的是 A，但更新并试听未激活的 B
    models.select('local', 'voice', profileA.id);

    expect(() => models.update('local', profileB.id, { speedRatio: 2.5 })).toThrow(BadRequestException);
    expect(() => models.update('local', profileB.id, { name: '   ' })).toThrow(BadRequestException);

    const updatedView = models.update('local', profileB.id, {
      name: '音色 B（快语速）',
      speedRatio: 1.2,
      speakerId: 'S_voice_b_v2',
      model: 'seed-icl-2.0',
    });
    const updatedB = updatedView.profiles.find((p) => p.id === profileB.id)!;
    expect(updatedB).toMatchObject({
      name: '音色 B（快语速）',
      speedRatio: 1.2,
      speakerId: 'S_voice_b_v2',
      model: 'seed-icl-2.0',
    });
    // 返回视图不泄露密钥
    expect(JSON.stringify(updatedView)).not.toContain('tok-b-secret');

    const pcm = Buffer.from([9, 8, 7, 6]);
    const ndjson = [
      JSON.stringify({ code: 0, data: pcm.toString('base64') }),
      JSON.stringify({ code: 20000000, message: 'ok' }),
    ].join('\n');
    fetchMock.mockResolvedValueOnce(new Response(ndjson, { status: 200 }));

    const svc = new VolcengineTtsService(models);
    const wav = await svc.synthesize('local', '试听语速覆盖', { profileId: profileB.id, speedRatio: 1.3 });
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://openspeech.bytedance.com/api/v3/tts/unidirectional');
    expect((init.headers as Record<string, string>)['X-Api-Key']).toBe('tok-b-secret');
    expect(JSON.parse(String(init.body)).req_params).toMatchObject({
      speaker: 'S_voice_b_v2',
      audio_params: { speech_rate: 30 },
    });
  });
});

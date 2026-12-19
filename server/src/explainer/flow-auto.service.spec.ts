import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import type { ExplainerPackSummary, ExplainerProject, ExplainerSegment, SpeechBeat, SpeechCue } from './explainer.types';
import { planAutoShots } from './flow-auto-plan';
import {
  FlowAutoService,
  parseFlowAutoStartInput,
  sanitizeFlowAutoError,
  scopedFlowCacheHash,
  validateFlowProjectUrl,
  validateMaxShots,
  validateReferenceName,
} from './flow-auto.service';
import { FlowBrowser } from './flow-browser';
import { FLOW_STUDIO_PREVIEW_ASSET, flowShotAssetName, flowVoiceFingerprint, planSegmentFlowShots } from './flow-studio';

const FLOW_UUID = '11111111-2222-3333-4444-555555555555';
const FLOW_UUID_2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FLOW_URL = `https://flow.google.com/project/${FLOW_UUID}`;
const FLOW_URL_2 = `https://flow.google.com/project/${FLOW_UUID_2}`;
const LEGACY_FLOW_URL = `https://labs.google/fx/zh-cn/tools/flow/project/${FLOW_UUID}`;
const CLONE_ID = '1'.repeat(32);
const LOCAL_CLONE_MODEL_KEY = createHash('sha256').update(JSON.stringify(['asset', CLONE_ID])).digest('hex');

interface GenerateCallInput {
  projectUrl: string;
  referenceName: string;
  key: string;
  prompt: string;
  durationSec: number;
  recoverOnly: boolean;
  signal: AbortSignal;
  beforeSubmit: () => Promise<void>;
}

function makeBeats(texts: string[]): { narration: string; speechBeats: SpeechBeat[]; speechCues: SpeechCue[] } {
  const speechBeats: SpeechBeat[] = texts.map((text, idx) => ({
    text,
    tone: idx === 0 ? 'question' : 'explain',
    pauseAfterMs: 300,
  }));
  let cursor = 0.1;
  const speechCues: SpeechCue[] = speechBeats.map((b) => {
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + 1.8).toFixed(2));
    cursor = endSec + 0.3;
    return { text: b.text, tone: b.tone, startSec, endSec };
  });
  return {
    narration: texts.join(''),
    speechBeats,
    speechCues,
  };
}

function makeReadySegment(id: string, label: string, texts: string[], extra: Partial<ExplainerSegment> = {}): ExplainerSegment {
  const { narration, speechBeats, speechCues } = makeBeats(texts);
  const lastEnd = speechCues[speechCues.length - 1].endSec;
  return {
    id,
    role: 'hook',
    label,
    narration,
    visualType: 'talking_full',
    speechBeats,
    speechCues,
    recordingAsset: `seg_${id}_rec.wav`,
    recordingHasVideo: false,
    recordingDurationSec: Number((lastEnd + 0.3).toFixed(2)),
    voiceProvider: 'local',
    voiceModelKey: LOCAL_CLONE_MODEL_KEY,
    ...extra,
  };
}

function attachReadyClip(seg: ExplainerSegment, segIndex: number, shotId = 's1'): ExplainerSegment {
  const planned = planSegmentFlowShots(seg, segIndex);
  const shot = planned.find((s) => s.shotId === shotId)!;
  const clip = {
    shotId: shot.shotId,
    shotIndex: shot.shotIndex,
    beatStart: shot.beatStart,
    beatEnd: shot.beatEnd,
    asset: flowShotAssetName(seg.id, shot.shotId),
    durationSec: shot.targetDurationSec,
    width: 1920,
    height: 1080,
    voiceFingerprint: flowVoiceFingerprint(seg),
    outdated: false,
    importedAt: new Date().toISOString(),
  };
  return {
    ...seg,
    flowClips: [...(seg.flowClips ?? []).filter((c) => c.shotId !== shotId), clip],
  };
}

function makeFlowProject(
  store: ExplainerStore,
  segments: ExplainerSegment[],
  overrides: Partial<ExplainerProject> = {},
  owner = 'local',
): ExplainerProject {
  const now = new Date().toISOString();
  const project: ExplainerProject = {
    id: overrides.id ?? randomUUID(),
    owner,
    title: 'Flow 自动测试项目',
    topic: '自动化流程',
    productionMode: 'avatar',
    mode: 'voice_clone',
    formatPreset: 'tutorial_16_9',
    aspectRatio: '16:9',
    presentationStyle: 'guided',
    flowStudio: true,
    targetDuration: 180,
    voiceId: CLONE_ID,
    builtinVoice: 'Vivian',
    trimSilence: false,
    coverTitle: '封面',
    coverSubtitle: '副标题',
    segments,
    scriptSource: 'ai',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  return store.save(owner, project);
}

async function waitForNotRunning(service: FlowAutoService, id: string, owner = 'local', maxTries = 200) {
  for (let i = 0; i < maxTries; i++) {
    const st = service.status(owner, id);
    if (st.state !== 'running') return st;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for FlowAutoService task to leave running state');
}

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('FlowAutoService 校验与脱敏纯函数', () => {
  test('Google Flow URL 校验：优先支持 flow.google.com，同时严格兼容 labs.google', () => {
    expect(validateFlowProjectUrl(FLOW_URL)).toBe(FLOW_URL);
    expect(validateFlowProjectUrl(`  ${FLOW_URL}/  `)).toBe(FLOW_URL);
    expect(validateFlowProjectUrl(`HTTPS://FLOW.GOOGLE.COM/project/${FLOW_UUID}/`)).toBe(FLOW_URL);

    expect(validateFlowProjectUrl(`https://labs.google/fx/tools/flow/project/${FLOW_UUID}`)).toBe(
      `https://labs.google/fx/tools/flow/project/${FLOW_UUID}`,
    );
    expect(validateFlowProjectUrl(`${LEGACY_FLOW_URL}/`)).toBe(LEGACY_FLOW_URL);
    expect(validateFlowProjectUrl(`https://labs.google/fx/en-US/tools/flow/project/${FLOW_UUID}`)).toBe(
      `https://labs.google/fx/en-US/tools/flow/project/${FLOW_UUID}`,
    );
    expect(validateFlowProjectUrl(`https://labs.google/fx/zh-Hans/tools/flow/project/${FLOW_UUID}`)).toBe(
      `https://labs.google/fx/zh-Hans/tools/flow/project/${FLOW_UUID}`,
    );
    expect(validateFlowProjectUrl(`https://labs.google/fx/en/tools/flow/project/${FLOW_UUID}`)).toBe(
      `https://labs.google/fx/en/tools/flow/project/${FLOW_UUID}`,
    );

    const invalidUrls: unknown[] = [
      undefined,
      null,
      123,
      '',
      '   ',
      `http://flow.google.com/project/${FLOW_UUID}`,
      `https://flow.google.com:443/project/${FLOW_UUID}`,
      `https://labs.google:443/fx/tools/flow/project/${FLOW_UUID}`,
      `https://flow.google.com:8443/project/${FLOW_UUID}`,
      `https://user:pass@flow.google.com/project/${FLOW_UUID}`,
      `https://@flow.google.com/project/${FLOW_UUID}`,
      `https://sub.flow.google.com/project/${FLOW_UUID}`,
      `https://flow.google.com.evil.com/project/${FLOW_UUID}`,
      `https://evil.com/project/${FLOW_UUID}`,
      `https://flow.google.com/project/${FLOW_UUID}?a=1`,
      `https://flow.google.com/project/${FLOW_UUID}?`,
      `https://flow.google.com/project/${FLOW_UUID}#frag`,
      `https://flow.google.com/project/${FLOW_UUID}#`,
      `https://flow.google.com/project/../project/${FLOW_UUID}`,
      `https://flow.google.com\\project\\${FLOW_UUID}`,
      `https://flow.google.com/project/${FLOW_UUID}//`,
      `https://flow.google.com/project/${FLOW_UUID}/edit`,
      `https://flow.google.com/project/not-a-uuid`,
      `https://labs.google/fx/zh-12345/tools/flow/project/${FLOW_UUID}`,
      `https://labs.google/fx/a/b/tools/flow/project/${FLOW_UUID}`,
      `https://labs.google/fx/tools/flow/project/${FLOW_UUID}/extra`,
      `https://flow.google.com/project/${FLOW_UUID}\n`,
      `https://flow.google.com/project/${'a'.repeat(250)}`,
    ];

    for (const bad of invalidUrls) {
      let caught: unknown;
      try {
        validateFlowProjectUrl(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BadRequestException);
      const msg = (caught as BadRequestException).message;
      expect(msg).toContain('https://flow.google.com/project/<uuid>');
      expect(msg).toContain('labs.google');
    }
  });

  test('referenceName、maxShots 与 start 请求体严格校验', () => {
    expect(validateReferenceName('  主角首帧.png  ')).toBe('主角首帧.png');
    expect(validateReferenceName('a'.repeat(120))).toBe('a'.repeat(120));
    for (const bad of ['', '   ', 'a'.repeat(121), 'abc\ndef', 'abc\rdef', 'abc\tdef', 'abc\u0000', 'a\u2028b', 123, null]) {
      expect(() => validateReferenceName(bad)).toThrow(BadRequestException);
    }

    expect(validateMaxShots(1)).toBe(1);
    expect(validateMaxShots(100)).toBe(100);
    for (const bad of [0, -1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10', null, undefined]) {
      expect(() => validateMaxShots(bad)).toThrow(BadRequestException);
    }

    expect(parseFlowAutoStartInput({ projectUrl: `${FLOW_URL}/`, referenceName: ' 首帧 ', maxShots: 5 })).toEqual({
      projectUrl: FLOW_URL,
      referenceName: '首帧',
      maxShots: 5,
    });
    expect(() => parseFlowAutoStartInput(null)).toThrow(BadRequestException);
    expect(() => parseFlowAutoStartInput([])).toThrow(BadRequestException);
    expect(() =>
      parseFlowAutoStartInput({ projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5, cookie: 'secret' }),
    ).toThrow(BadRequestException);
  });

  test('错误脱敏：屏蔽 Cookie / Token / 路径 / 堆栈 / 英文底层异常，保留安全中文提示', () => {
    const fb = '默认安全提示';
    expect(sanitizeFlowAutoError(new Error('请先在专用 Chrome 中登录 Google 账号'), fb)).toBe(
      '请先在专用 Chrome 中登录 Google 账号',
    );
    expect(sanitizeFlowAutoError(new BadRequestException('配音配置无效'), fb)).toBe('配音配置无效');
    expect(sanitizeFlowAutoError(new Error('失败 Cookie=SID=secret123'), fb)).toBe(fb);
    expect(sanitizeFlowAutoError(new Error('请求失败 Authorization: Bearer eyJhbGciOiJI'), fb)).toBe(fb);
    expect(sanitizeFlowAutoError(new Error('读取 /Users/demo/work/secret.ts:42 失败'), fb)).toBe(fb);
    expect(sanitizeFlowAutoError(new Error('异常 at FlowBrowser.generate (/app/browser.ts:10:2)'), fb)).toBe(fb);
    expect(sanitizeFlowAutoError(new Error('访问 https://flow.google.com/project/1?token=abc 失败'), fb)).toBe(fb);
    expect(sanitizeFlowAutoError(new Error('ENOENT: no such file or directory'), fb)).toBe(fb);
    expect(sanitizeFlowAutoError('non-error', fb)).toBe(fb);
  });

  test('scopedFlowCacheHash 隔离 projectUrl、referenceName 与 shotKey', () => {
    const k1 = 'a'.repeat(20);
    const k2 = 'b'.repeat(20);
    const h1 = scopedFlowCacheHash(FLOW_URL, '参考图A', k1);
    expect(h1).toMatch(/^[0-9a-f]{32}$/);
    expect(scopedFlowCacheHash(FLOW_URL, '参考图A', k1)).toBe(h1);
    expect(scopedFlowCacheHash(FLOW_URL_2, '参考图A', k1)).not.toBe(h1);
    expect(scopedFlowCacheHash(FLOW_URL, '参考图B', k1)).not.toBe(h1);
    expect(scopedFlowCacheHash(FLOW_URL, '参考图A', k2)).not.toBe(h1);
  });
});

describe('FlowAutoService 编排、隔离与断点恢复', () => {
  const prevExplainerDir = process.env.EXPLAINER_DATA_DIR;
  const prevFlowAutoDir = process.env.FLOW_AUTO_DATA_DIR;
  const prevManaged = process.env.STUDIO_MANAGED;

  let tempRoot: string;
  let explainerDir: string;
  let flowAutoDir: string;
  let store: ExplainerStore;
  let engineMock: {
    localFlowCloneVersion: jest.Mock;
    synthesizeExplainerSegmentLocalTts: jest.Mock;
    uploadExplainerFlowShot: jest.Mock;
    deleteExplainerFlowShot: jest.Mock;
    exportExplainerPack: jest.Mock;
    startExternalJob: jest.Mock;
    updateExternalJob: jest.Mock;
  };
  let explainerService: ExplainerService;
  let browserMock: {
    open: jest.Mock<Promise<void>, [string?]>;
    generate: jest.Mock<Promise<Buffer>, [GenerateCallInput]>;
  };
  let service: FlowAutoService;

  beforeEach(() => {
    delete process.env.STUDIO_MANAGED;
    tempRoot = mkdtempSync(join(tmpdir(), 'studio-flow-auto-'));
    explainerDir = join(tempRoot, 'explainer');
    flowAutoDir = join(tempRoot, 'flow-auto');
    process.env.EXPLAINER_DATA_DIR = explainerDir;
    process.env.FLOW_AUTO_DATA_DIR = flowAutoDir;

    store = new ExplainerStore();
    engineMock = {
      localFlowCloneVersion: jest.fn().mockResolvedValue('e'.repeat(64)),
      synthesizeExplainerSegmentLocalTts: jest.fn(async (_owner: string, _id: string, segId: string, body: { speechBeats?: SpeechBeat[] }) => {
        const beats = body.speechBeats ?? [];
        let cursor = 0.1;
        const speechCues: SpeechCue[] = beats.map((b) => {
          const startSec = Number(cursor.toFixed(2));
          const endSec = Number((cursor + 1.8).toFixed(2));
          cursor = endSec + 0.3;
          return { text: b.text, tone: b.tone, startSec, endSec };
        });
        return {
          asset: `seg_${segId}_rec.wav`,
          hasVideo: false,
          durationSec: Number((cursor + 0.1).toFixed(2)),
          speechCues,
        };
      }),
      deleteExplainerFlowShot: jest.fn(async () => ({ deleted: true })),
      uploadExplainerFlowShot: jest.fn(async (_owner: string, _id: string, segId: string, shotId: string) => ({
        asset: flowShotAssetName(segId, shotId),
        durationSec: 2.2,
        width: 1920,
        height: 1080,
      })),
      exportExplainerPack: jest.fn(async (): Promise<ExplainerPackSummary> => ({
        presentationStyle: 'guided',
        flowStudio: true,
        previewAsset: FLOW_STUDIO_PREVIEW_ASSET,
        packDir: '/tmp/mock-pack',
        zipAsset: 'chatcut_pack.zip',
        arollAsset: null,
        srtPath: 'captions.srt',
        scriptPath: 'script.md',
        promptPath: 'prompt.txt',
        prompt: '',
        cover6x7Path: null,
        totalDurationSec: 5,
        recordedCount: 1,
        segmentCount: 1,
        clips: [],
        files: [],
      })),
      startExternalJob: jest.fn(async () => ({ id: 'job-1' })),
      updateExternalJob: jest.fn(async () => undefined),
    };
    explainerService = new ExplainerService(store, engineMock as unknown as StudioEngineAdapter);
    browserMock = {
      open: jest.fn(async () => undefined),
      generate: jest.fn(async (input: GenerateCallInput) => {
        if (!input.recoverOnly) {
          await input.beforeSubmit();
        }
        return Buffer.from(`mp4-${input.key}`);
      }),
    };
    service = new FlowAutoService(store, explainerService, browserMock as unknown as FlowBrowser);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    if (prevExplainerDir === undefined) delete process.env.EXPLAINER_DATA_DIR;
    else process.env.EXPLAINER_DATA_DIR = prevExplainerDir;
    if (prevFlowAutoDir === undefined) delete process.env.FLOW_AUTO_DATA_DIR;
    else process.env.FLOW_AUTO_DATA_DIR = prevFlowAutoDir;
    if (prevManaged === undefined) delete process.env.STUDIO_MANAGED;
    else process.env.STUDIO_MANAGED = prevManaged;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('长片脚本缺少开场问题时，启动和恢复都在补配音或提交之前停止', async () => {
    const project = makeFlowProject(store, [
      makeReadySegment('hook', '开场', ['你好。'], { recordingAsset: undefined, flowLayout: 'presenter' }),
    ], { longForm: true });
    const options = { projectUrl: FLOW_URL, referenceName: '本人正式首帧', maxShots: 1 };
    service.start('local', project.id, options);
    expect(await waitForNotRunning(service, project.id)).toMatchObject({
      state: 'failed', submitted: 0, message: expect.stringContaining('第一段'),
    });
    service.resume('local', project.id);
    expect((await waitForNotRunning(service, project.id)).submitted).toBe(0);
    expect(engineMock.synthesizeExplainerSegmentLocalTts).not.toHaveBeenCalled();
    expect(browserMock.generate).not.toHaveBeenCalled();

    // 升级前的任务没有绑定已经确认的本人首帧，不能直接恢复提交。
    const stateFile = join(flowAutoDir, 'local', project.id + '.json');
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    delete state.longForm;
    writeFileSync(stateFile, JSON.stringify(state));
    expect(() => service.resume('local', project.id)).toThrow(/首帧/);
  });

  test('长片自动任务强制按同一首帧提交，计入预算，恢复时实测不足不补拍', async () => {
    const segments = Array.from({ length: 28 }, (_, i) => {
      const id = 's' + i;
      const host = i < 8 || i === 27;
      const text = i === 0 ? '自动化流程能让剪辑更快吗？跟我看实际操作。'
        : i === 27 ? '实测节省了手动切换的时间。请试试你的工作流。'
        : `这是第${i}步的操作，我们观察调整前后画面和时间的变化。`;
      const seg = makeReadySegment(id, '分镜', [text], {
        role: i === 0 ? 'hook' : i === 27 ? 'cta' : host ? 'value' : 'demo',
        recordingDurationSec: 6.8, flowLayout: host ? 'presenter' : 'demo',
        ...(!host && { brollAsset: `seg_${id}_broll.mp4` }),
      });
      if (i === 27) seg.speechBeats![0].pauseAfterMs = 1200;
      return seg;
    });
    const project = makeFlowProject(store, segments, { longForm: true });
    const options = { projectUrl: FLOW_URL, referenceName: '本人正式首帧', maxShots: 1 };
    service.start('local', project.id, options);
    expect(await waitForNotRunning(service, project.id)).toMatchObject({
      state: 'paused', stage: 'limit_reached', submitted: 1, total: 9,
    });
    expect(browserMock.generate).toHaveBeenCalledWith(expect.objectContaining({
      strictFirstFrame: true, referenceName: options.referenceName,
    }));
    expect(() => service.start('local', project.id, { ...options, referenceName: '另一张图' })).toThrow(/首帧/);
    const revised = store.get('local', project.id);
    for (const seg of revised.segments) seg.recordingDurationSec = 5;
    store.save('local', revised);
    service.resume('local', project.id);
    expect(await waitForNotRunning(service, project.id)).toMatchObject({
      state: 'failed', submitted: 1, message: expect.stringContaining('180'),
    });
    expect(browserMock.generate).toHaveBeenCalledTimes(1);
  });

  test('权限、跨 owner 隔离、项目前置校验与私有目录权限', async () => {
    const project = makeFlowProject(store, [makeReadySegment('hook', '开场', ['你好世界。'])]);

    // 托管模式与非 local owner 均拒绝
    process.env.STUDIO_MANAGED = '1';
    expect(() => service.status('local', project.id)).toThrow(ForbiddenException);
    expect(() => service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 3 })).toThrow(
      ForbiddenException,
    );
    await expect(service.open('local', project.id)).rejects.toThrow(ForbiddenException);
    await expect(service.open('local')).rejects.toThrow(ForbiddenException);
    delete process.env.STUDIO_MANAGED;

    const otherOwner = 'a'.repeat(64);
    expect(() => service.status(otherOwner, project.id)).toThrow(ForbiddenException);

    // 跨 owner 项目隔离：属于 otherOwner 的项目 local 无法访问
    const otherProj = makeFlowProject(store, [makeReadySegment('hook', '开场', ['测试。'])], {}, otherOwner);
    expect(() => service.status('local', otherProj.id)).toThrow(NotFoundException);
    expect(() => service.status('local', '../etc/passwd')).toThrow(NotFoundException);

    // 非 16:9 Flow 讲解项目拒绝
    const liveProj = makeFlowProject(store, [makeReadySegment('hook', '开场', ['测试。'])], { productionMode: 'live' });
    const classicProj = makeFlowProject(store, [makeReadySegment('hook', '开场', ['测试。'])], { presentationStyle: 'classic' });
    const shortProj = makeFlowProject(store, [makeReadySegment('hook', '开场', ['测试。'])], {
      formatPreset: 'short_9_16',
      aspectRatio: '9:16',
    });
    const nonFlowProj = makeFlowProject(store, [makeReadySegment('hook', '开场', ['测试。'])], { flowStudio: false });
    const emptySegProj = makeFlowProject(store, []);

    for (const badProj of [liveProj, classicProj, shortProj, nonFlowProj, emptySegProj]) {
      expect(() =>
        service.start('local', badProj.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 3 }),
      ).toThrow(BadRequestException);
    }

    // 正常完成后校验私有文件与目录权限（0o700 / 0o600）
    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5 });
    const done = await waitForNotRunning(service, project.id);
    expect(done.state).toBe('completed');
    const stateFile = join(flowAutoDir, 'local', `${project.id}.json`);
    expect(statSync(join(flowAutoDir, 'local')).mode & 0o777).toBe(0o700);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
  });

  test('全局单浏览器互斥锁：open（含全局新建前 open）、start、resume 跨项目互斥并在 finally 释放', async () => {
    const projA = makeFlowProject(store, [makeReadySegment('hook', '开场', ['第一句。'])]);
    const projB = makeFlowProject(store, [makeReadySegment('hook', '开场', ['第二句。'])]);

    // 1. 全局 open（无项目 ID）占锁
    const openGate = deferred<void>();
    browserMock.open.mockImplementationOnce(() => openGate.promise);
    const openPromise = service.open('local');
    await expect(service.open('local', projA.id)).rejects.toThrow(ConflictException);
    expect(() =>
      service.start('local', projA.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5 }),
    ).toThrow(ConflictException);
    openGate.resolve();
    const openRes = await openPromise;
    expect(openRes).toMatchObject({ state: 'idle', stage: 'browser_open' });
    expect(browserMock.open).toHaveBeenCalledWith(undefined);

    // 2. open 报错脱敏并释放锁
    browserMock.open.mockRejectedValueOnce(new Error('Cookie=abc failed /Users/demo/chrome.ts:9'));
    await expect(service.open('local', projA.id)).rejects.toThrow(BadGatewayException);
    browserMock.open.mockResolvedValueOnce(undefined);
    await expect(service.open('local', projA.id)).resolves.toMatchObject({ stage: 'browser_open' });

    // 3. 项目 A 运行中，项目 B 的 start / resume / open 及全局 open 均 409
    const genGate = deferred<Buffer>();
    browserMock.generate.mockImplementationOnce(async (input) => {
      await input.beforeSubmit();
      return genGate.promise;
    });
    const started = service.start('local', projA.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5 });
    expect(started.state).toBe('running');

    expect(() =>
      service.start('local', projB.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5 }),
    ).toThrow(ConflictException);
    expect(() => service.resume('local', projB.id)).toThrow(ConflictException);
    await expect(service.open('local', projB.id)).rejects.toThrow(ConflictException);
    await expect(service.open('local')).rejects.toThrow(ConflictException);

    genGate.resolve(Buffer.from('mp4-ok'));
    const finalA = await waitForNotRunning(service, projA.id);
    expect(finalA.state).toBe('completed');

    // 锁释放后可再次 open（带上保存的 projectUrl）并可启动项目 B
    await expect(service.open('local', projA.id)).resolves.toMatchObject({
      state: 'completed',
      stage: 'browser_open',
      projectUrl: FLOW_URL,
    });
    expect(browserMock.open).toHaveBeenLastCalledWith(FLOW_URL);
  });

  test('没有选克隆音色时不自动使用内置音色，损坏的任务记录也不能放行付费提交', async () => {
    const segment = makeReadySegment('hook', '演示', ['你好。'], { recordingAsset: undefined, voiceProvider: undefined });
    const project = makeFlowProject(store, [segment], { voiceId: undefined });
    const input = { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 2 };
    service.start('local', project.id, input);
    expect(await waitForNotRunning(service, project.id)).toMatchObject({ state: 'paused', submitted: 0 });
    expect(engineMock.synthesizeExplainerSegmentLocalTts).not.toHaveBeenCalled();
    const file = join(flowAutoDir, 'local', project.id + '.json');
    for (const data of ['{', '[]', '{"pending":[{}],"state":"paused","submitted":1}']) {
      writeFileSync(file, data);
      expect(() => service.start('local', project.id, input)).toThrow(/本机生成记录不完整/);
      expect(() => service.resume('local', project.id)).toThrow(/本机生成记录不完整/);
    }
    expect(browserMock.generate).not.toHaveBeenCalled();
  });

  test('配音检查与实录保护：严禁静默覆盖实录，保留有效配音，仅逐段补齐缺配音与错配克隆配音', async () => {
    // 1. 含真人视频实录 -> 立即报错且绝不调用 synthesizeVoice
    const synthSpy = jest.spyOn(explainerService, 'synthesizeVoice');
    const checkSpy = jest.spyOn(explainerService, 'checkVoice');

    const videoSeg: ExplainerSegment = {
      ...makeReadySegment('hook', '实录段', ['这是真人出镜。']),
      recordingAsset: 'seg_hook_rec.mp4',
      recordingHasVideo: true,
    };
    const videoProj = makeFlowProject(store, [videoSeg]);
    service.start('local', videoProj.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5 });
    const videoRes = await waitForNotRunning(service, videoProj.id);
    expect(videoRes.state).toBe('failed');
    expect(videoRes.message).toContain('实录');
    expect(synthSpy).not.toHaveBeenCalled();

    // 2. 含手工上传外部音频（无 voiceProvider）-> 立即报错且绝不覆盖
    const manualAudioSeg: ExplainerSegment = {
      ...makeReadySegment('hook', '外录音频', ['手工录音。']),
      voiceProvider: undefined,
    };
    const manualProj = makeFlowProject(store, [manualAudioSeg]);
    service.start('local', manualProj.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5 });
    const manualRes = await waitForNotRunning(service, manualProj.id);
    expect(manualRes.state).toBe('failed');
    expect(manualRes.message).toContain('实录');
    expect(synthSpy).not.toHaveBeenCalled();

    // 3. seg1 有效且匹配（保留绝不重配），seg2 缺配音（不传 overwrite），seg3 过期克隆配音（传 overwrite: true）
    const seg1 = makeReadySegment('seg1', '已配好段', ['第一段已经配好。']);
    const { narration: n2, speechBeats: b2 } = makeBeats(['第二段缺少配音。']);
    const seg2: ExplainerSegment = {
      id: 'seg2',
      role: 'value',
      label: '缺配音段',
      narration: n2,
      visualType: 'talking_full',
      speechBeats: b2,
    };
    const seg3: ExplainerSegment = {
      ...makeReadySegment('seg3', '过期克隆段', ['第三段台词改了。']),
      recordingOutdated: true,
    };
    const mixedProj = makeFlowProject(store, [seg1, seg2, seg3]);
    service.start('local', mixedProj.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 10 });
    const mixedDone = await waitForNotRunning(service, mixedProj.id);

    expect(mixedDone.state).toBe('completed');
    expect(checkSpy).toHaveBeenCalledWith('local', mixedProj.id, {
      segIds: ['seg1', 'seg2', 'seg3'],
      updatedAt: mixedProj.updatedAt,
      voiceId: CLONE_ID,
      builtinVoice: 'Vivian',
    });
    expect(synthSpy).toHaveBeenCalledTimes(2);
    // seg1 绝不重配
    const calledSegIds = synthSpy.mock.calls.map((c) => (c[2] as { segIds: string[] }).segIds);
    expect(calledSegIds).toEqual([['seg2'], ['seg3']]);
    // 每次仅 1 段，必传 expectedUpdatedAt 与 expectedVoiceKey，不传 strategy/speedRatio
    const call1Body = synthSpy.mock.calls[0][2] as Record<string, unknown>;
    const call2Body = synthSpy.mock.calls[1][2] as Record<string, unknown>;
    expect(call1Body.expectedUpdatedAt).toBe(mixedProj.updatedAt);
    expect(typeof call1Body.expectedVoiceKey).toBe('string');
    expect(call1Body.overwrite).toBeUndefined();
    expect(call1Body.strategy).toBeUndefined();
    expect(call1Body.speedRatio).toBeUndefined();
    expect(call2Body.overwrite).toBe(true);
    expect(call2Body.expectedVoiceKey).toBe(call1Body.expectedVoiceKey);
    expect(call2Body.expectedUpdatedAt).not.toBe(call1Body.expectedUpdatedAt);
  });

  test('原声项目仅在上传时携带固定的本地音色，导出保留同期声，拍摄前发现素材替换不扣点', async () => {
    const version = 'e'.repeat(64);
    const voiceModelKey = createHash('sha256').update(JSON.stringify(['asset', CLONE_ID, version])).digest('hex');
    const segment = makeReadySegment('hook', '开头', ['Watch this test.'], { voiceModelKey });
    const options = { flowNativeVoice: true, flowVoiceVersion: version };
    const start = { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 3 };
    const project = makeFlowProject(store, [segment], options);
    const clips = [{ segId: 'hook', audioSource: 'flow', flowTimeline: [{ mode: 'presenter', startSec: 0, endSec: 2.2 }] }];
    engineMock.exportExplainerPack.mockResolvedValueOnce({ previewAsset: FLOW_STUDIO_PREVIEW_ASSET, clips });
    const prompt = planAutoShots(project)[0].prompt;
    expect(prompt).toContain('现场原声');
    expect(prompt).toContain('自然英语');
    expect(prompt).not.toContain(CLONE_ID);
    service.start('local', project.id, start);
    expect(await waitForNotRunning(service, project.id)).toMatchObject({ state: 'completed', submitted: 1 });
    expect(engineMock.uploadExplainerFlowShot.mock.calls[0][4]).toMatchObject({
      flowNativeVoice: true, voiceId: CLONE_ID,
    });
    const pack = engineMock.exportExplainerPack.mock.calls[0][2];
    expect(pack.flowNativeVoice).toBe(true);
    expect(pack.preserveMix).toBeUndefined();
    expect(engineMock.synthesizeExplainerSegmentLocalTts).not.toHaveBeenCalled();
    engineMock.exportExplainerPack.mockResolvedValueOnce({ previewAsset: FLOW_STUDIO_PREVIEW_ASSET,
      clips: [{ ...clips[0], audioSource: 'recording' }] });
    await expect(explainerService.exportPack('local', project.id)).rejects.toThrow('保留 Flow 原声');

    const stale = makeFlowProject(store, [segment], options);
    engineMock.localFlowCloneVersion.mockResolvedValueOnce(version).mockResolvedValueOnce('d'.repeat(64));
    service.start('local', stale.id, start);
    expect(await waitForNotRunning(service, stale.id)).toMatchObject({
      state: 'failed', submitted: 0, message: expect.stringContaining('重新固定'),
    });
    expect(engineMock.uploadExplainerFlowShot).toHaveBeenCalledTimes(1);
    engineMock.localFlowCloneVersion.mockResolvedValueOnce(null);
    service.resume('local', stale.id);
    expect(await waitForNotRunning(service, stale.id)).toMatchObject({
      state: 'failed', submitted: 0, stage: 'synthesizing_voice',
    });
  });

  test('双语同步项目的原声和 8 秒镜头不受克隆模型变更或生成字数限制影响', async () => {
    const en = 'Watch the counter. Notice how long it takes before the first word appears.';
    const seg = attachReadyClip(makeReadySegment('hook', '读数', [en], {
      recordingDurationSec: 8, flowLayout: 'pip', brollAsset: 'seg_hook_broll.mp4',
      subtitles: [{ startSec: .1, endSec: 7.6, en, zh: '看计时器。第一个字要等多久？' }],
      voiceModelKey: 'older-model',
    }), 0);
    const project = makeFlowProject(store, [seg], {
      delivery: { sourceKey: 'a'.repeat(64), revision: 'b'.repeat(64), durationSec: 8, importedAt: new Date().toISOString() },
    });
    const synth = jest.spyOn(explainerService, 'synthesizeVoice');
    expect(planAutoShots(project)[0].prompt).toContain('自然英语');
    expect(() => planAutoShots({ ...project, segments: [{ ...seg, flowClips: [] }] })).toThrow('过长');
    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 5 });
    expect(await waitForNotRunning(service, project.id)).toMatchObject({ state: 'completed', submitted: 0 });
    expect(synth).not.toHaveBeenCalled();
    expect(browserMock.generate).not.toHaveBeenCalled();
    expect(store.get('local', project.id).segments[0]).toEqual(seg);
  });

  test('全部镜头已就绪（含演示豁免段）时跳过浏览器生成，直接自动导出成片', async () => {
    const seg1 = attachReadyClip(makeReadySegment('hook', '开场', ['开场已就绪。']), 0);
    const demoSeg = makeReadySegment('demo1', '演示段', ['纯演示画面。'], {
      flowLayout: 'demo',
      brollAsset: 'seg_demo1_broll.mp4',
      brollKind: 'video',
    });
    const project = makeFlowProject(store, [seg1, demoSeg]);
    const uploadSpy = jest.spyOn(explainerService, 'uploadFlowShot');
    const exportSpy = jest.spyOn(explainerService, 'exportPack');

    service.start('local', project.id, { projectUrl: LEGACY_FLOW_URL, referenceName: '首帧', maxShots: 5 });
    const done = await waitForNotRunning(service, project.id);

    expect(done).toMatchObject({
      state: 'completed',
      stage: 'completed',
      completed: 1,
      total: 1,
      submitted: 0,
      projectUrl: LEGACY_FLOW_URL,
    });
    expect(browserMock.generate).not.toHaveBeenCalled();
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(exportSpy).toHaveBeenCalledWith('local', project.id);
  });

  test('保护已完成 ready 镜头不被覆盖，仅生成缺失镜头', async () => {
    const seg1 = attachReadyClip(makeReadySegment('seg1', '第一段', ['第一段已完成。']), 0);
    const seg2 = makeReadySegment('seg2', '第二段', ['第二段待生成。']);
    const project = makeFlowProject(store, [seg1, seg2]);
    const uploadSpy = jest.spyOn(explainerService, 'uploadFlowShot');

    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '主角A', maxShots: 5 });
    const done = await waitForNotRunning(service, project.id);

    expect(done).toMatchObject({ state: 'completed', completed: 2, total: 2, submitted: 1 });
    expect(browserMock.generate).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0][2]).toBe('seg2');
  });

  test('beforeSubmit 落盘 pending 后崩溃/失败：start 更改地址或首帧或绕过均 409 阻拦，resume 强制 recoverOnly=true 不重发；手工补齐后可重新 start', async () => {
    const seg1 = makeReadySegment('seg1', '第一段', ['第一句内容。']);
    const project = makeFlowProject(store, [seg1]);
    const planned = planAutoShots(project);
    expect(planned).toHaveLength(1);

    // 第一次运行：beforeSubmit 成功落盘 pending，随后 browser.generate 抛异常（模拟网络中断/崩溃）
    browserMock.generate.mockImplementationOnce(async (input) => {
      await input.beforeSubmit();
      throw new Error('Google Flow 生成超时，请稍后重试');
    });
    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 1 });
    const failed = await waitForNotRunning(service, project.id);
    expect(failed).toMatchObject({
      state: 'failed',
      submitted: 1,
      completed: 0,
      total: 1,
    });

    // 验证新实例读取磁盘状态，且各种 start（改地址 / 改首帧 / 同参数）全部 409 阻拦，绝不清 pending
    const restartedService = new FlowAutoService(store, explainerService, browserMock as unknown as FlowBrowser);
    expect(() =>
      restartedService.start('local', project.id, { projectUrl: FLOW_URL_2, referenceName: '首帧A', maxShots: 5 }),
    ).toThrow(ConflictException);
    expect(() =>
      restartedService.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧B', maxShots: 5 }),
    ).toThrow(ConflictException);
    expect(() =>
      restartedService.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 5 }),
    ).toThrow(ConflictException);

    // 验证 recoverOnly 模式下若 browser 误调用 beforeSubmit 也会被坚决阻止
    browserMock.generate.mockImplementationOnce(async (input) => {
      expect(input.recoverOnly).toBe(true);
      await input.beforeSubmit();
      return Buffer.from('should-not-reach');
    });
    restartedService.resume('local', project.id);
    const blockedRes = await waitForNotRunning(restartedService, project.id);
    expect(blockedRes.state).toBe('failed');
    expect(blockedRes.submitted).toBe(1);

    // 正常 resume：即使 submitted === maxShots === 1，仍以 recoverOnly=true 查找下载，绝不重发、不递增 submitted
    browserMock.generate.mockImplementationOnce(async (input) => {
      expect(input.recoverOnly).toBe(true);
      expect(input.projectUrl).toBe(FLOW_URL);
      expect(input.referenceName).toBe('首帧A');
      expect(input.key).toBe(planned[0].key);
      return Buffer.from('recovered-mp4-data');
    });
    restartedService.resume('local', project.id);
    const recovered = await waitForNotRunning(restartedService, project.id);
    expect(recovered).toMatchObject({
      state: 'completed',
      completed: 1,
      total: 1,
      submitted: 1,
    });
    await restartedService.onModuleDestroy();

    // 另测：pending 镜头若被用户手工回填就绪（ready === true），则允许用新地址/新首帧重新 start
    const project2 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['手工补齐测试。'])]);
    browserMock.generate.mockImplementationOnce(async (input) => {
      await input.beforeSubmit();
      throw new Error('页面断开');
    });
    service.start('local', project2.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 2 });
    await waitForNotRunning(service, project2.id);
    expect(() =>
      service.start('local', project2.id, { projectUrl: FLOW_URL_2, referenceName: '首帧B', maxShots: 2 }),
    ).toThrow(ConflictException);

    // 手工回填该镜头 -> ready === true
    await explainerService.uploadFlowShot('local', project2.id, 'seg1', 's1', Buffer.from('manual-mp4'), 'video/mp4');
    const startedAfterManual = service.start('local', project2.id, {
      projectUrl: FLOW_URL_2,
      referenceName: '首帧B',
      maxShots: 2,
    });
    expect(startedAfterManual.state).toBe('running');
    const done2 = await waitForNotRunning(service, project2.id);
    expect(done2).toMatchObject({ state: 'completed', submitted: 0, projectUrl: FLOW_URL_2, referenceName: '首帧B' });
  });

  test('缓存按 projectUrl + referenceName + shot.key 隔离：同配置命中不调浏览器，改地址或首帧不误用旧缓存', async () => {
    const project = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['缓存隔离测试。'])]);
    const planned = planAutoShots(project);
    const key = planned[0].key;

    // 写入 (FLOW_URL, 首帧A, key) 的缓存
    const cacheFileA = join(flowAutoDir, 'local', project.id, `${scopedFlowCacheHash(FLOW_URL, '首帧A', key)}.mp4`);
    mkdirSync(join(flowAutoDir, 'local', project.id), { recursive: true, mode: 0o700 });
    writeFileSync(cacheFileA, Buffer.from('cached-mp4-A'), { mode: 0o600 });

    // 同地址同首帧 -> 直接命中缓存，0 次调浏览器
    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 5 });
    const doneA = await waitForNotRunning(service, project.id);
    expect(doneA).toMatchObject({ state: 'completed', submitted: 0, completed: 1, total: 1 });
    expect(browserMock.generate).not.toHaveBeenCalled();

    // 删除项目镜头后，改首帧为 首帧B -> 缓存未命中，必须重新生成
    await explainerService.deleteFlowShot('local', project.id, 'seg1', 's1');
    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧B', maxShots: 5 });
    const doneB = await waitForNotRunning(service, project.id);
    expect(doneB).toMatchObject({ state: 'completed', submitted: 1 });
    expect(browserMock.generate).toHaveBeenCalledTimes(1);
    expect(browserMock.generate.mock.calls[0][0].referenceName).toBe('首帧B');

    // 再删除镜头后，改项目网址为 FLOW_URL_2 -> 缓存未命中，必须重新生成
    await explainerService.deleteFlowShot('local', project.id, 'seg1', 's1');
    service.start('local', project.id, { projectUrl: FLOW_URL_2, referenceName: '首帧A', maxShots: 5 });
    const doneC = await waitForNotRunning(service, project.id);
    expect(doneC).toMatchObject({ state: 'completed', submitted: 1 });
    expect(browserMock.generate).toHaveBeenCalledTimes(2);
    expect(browserMock.generate.mock.calls[1][0].projectUrl).toBe(FLOW_URL_2);
  });

  test('maxShots 上限熔断：达到上限立即 paused 且不再继续提交或导出', async () => {
    const project = makeFlowProject(store, [
      makeReadySegment('seg1', '第一段', ['第一段内容。']),
      makeReadySegment('seg2', '第二段', ['第二段内容。']),
    ]);
    const exportSpy = jest.spyOn(explainerService, 'exportPack');

    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 1 });
    const paused = await waitForNotRunning(service, project.id);

    expect(paused).toMatchObject({
      state: 'paused',
      stage: 'limit_reached',
      completed: 1,
      total: 2,
      submitted: 1,
      maxShots: 1,
    });
    expect(browserMock.generate).toHaveBeenCalledTimes(1);
    expect(exportSpy).not.toHaveBeenCalled();
  });

  test('stop 暂停与稿件变更防误写：保留本地缓存，绝不覆盖变更后的项目', async () => {
    // 1. 生成返回期间调用 stop：写入本地缓存并清 pending，但绝不调用 uploadFlowShot
    const project = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['防误写测试。'])]);
    const planned = planAutoShots(project);
    const genGate = deferred<Buffer>();
    const uploadSpy = jest.spyOn(explainerService, 'uploadFlowShot');

    browserMock.generate.mockImplementationOnce(async (input) => {
      await input.beforeSubmit();
      return genGate.promise;
    });
    service.start('local', project.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 5 });
    // 等到 beforeSubmit 执行完毕
    for (let i = 0; i < 50 && service.status('local', project.id).submitted < 1; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const stopped = service.stop('local', project.id);
    expect(stopped.state).toBe('paused');

    // 即使 generate 随后返回了 mp4，也不能误写项目，但缓存必须已落盘
    genGate.resolve(Buffer.from('downloaded-after-stop'));
    await new Promise((r) => setTimeout(r, 30));
    expect(uploadSpy).not.toHaveBeenCalled();
    const cacheFile = join(flowAutoDir, 'local', project.id, `${scopedFlowCacheHash(FLOW_URL, '首帧A', planned[0].key)}.mp4`);
    expect(existsSync(cacheFile)).toBe(true);

    // 后续 resume 直接复用本地缓存回填，不调浏览器
    browserMock.generate.mockClear();
    service.resume('local', project.id);
    const doneAfterStop = await waitForNotRunning(service, project.id);
    expect(doneAfterStop.state).toBe('completed');
    expect(browserMock.generate).not.toHaveBeenCalled();
    expect(uploadSpy).toHaveBeenCalledTimes(1);

    // 2. 生成期间用户修改项目脚本 -> 保留缓存，绝不误写，转 paused
    const project2 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['旧台词。'])]);
    uploadSpy.mockClear();
    browserMock.generate.mockImplementationOnce(async (input) => {
      await input.beforeSubmit();
      // 模拟用户在生成过程中修改了项目并保存（推进 updatedAt）
      await new Promise((r) => setTimeout(r, 5));
      explainerService.update('local', project2.id, { title: '用户刚改了标题' });
      return Buffer.from('stale-mp4');
    });
    service.start('local', project2.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 5 });
    const pausedChanged = await waitForNotRunning(service, project2.id);
    expect(pausedChanged.state).toBe('paused');
    expect(pausedChanged.message).toContain('变更');
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  test('服务重启状态归一化（遗留 running -> paused）、无配置 resume 报错与 onModuleDestroy 清理', async () => {
    const project = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['重启恢复测试。'])]);

    // 无配置时 resume 报 400
    expect(() => service.resume('local', project.id)).toThrow(BadRequestException);
    expect(service.status('local', project.id)).toMatchObject({ state: 'idle', completed: 0, total: 0, submitted: 0 });
    expect(service.stop('local', project.id)).toMatchObject({ state: 'idle' });

    // 模拟崩溃遗留磁盘 state = 'running'（含旧版 pendingKeys 字段兼容读取）
    const planned = planAutoShots(project);
    const stateFile = join(flowAutoDir, 'local', `${project.id}.json`);
    mkdirSync(join(flowAutoDir, 'local'), { recursive: true, mode: 0o700 });
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        state: 'running',
        stage: 'generating',
        message: '正在生成',
        completed: 0,
        total: 1,
        submitted: 1,
        projectUrl: FLOW_URL,
        referenceName: '首帧A',
        maxShots: 5,
        pendingKeys: [planned[0].key],
        updatedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    const normalized = service.status('local', project.id);
    expect(normalized.state).toBe('paused');
    const savedAfterNormalize = JSON.parse(readFileSync(stateFile, 'utf8')) as { state: string; pending: Array<{ key: string }> };
    expect(savedAfterNormalize.state).toBe('paused');
    expect(savedAfterNormalize.pending).toEqual([{ key: planned[0].key, projectUrl: FLOW_URL, referenceName: '首帧A' }]);

    // onModuleDestroy 优雅中止运行中的任务并持久化 paused
    const genGate = deferred<Buffer>();
    browserMock.generate.mockImplementationOnce(async (input) => {
      input.signal.addEventListener('abort', () => genGate.reject(new Error('已中止')));
      return genGate.promise;
    });
    service.resume('local', project.id);
    await new Promise((r) => setTimeout(r, 15));
    await service.onModuleDestroy();
    const afterDestroy = JSON.parse(readFileSync(stateFile, 'utf8')) as { state: string };
    expect(afterDestroy.state).toBe('paused');
  });

  test('配音失败、规划超长报错、导出失败与敏感错误脱敏', async () => {
    // 1. 配音失败标 failed
    const { narration, speechBeats } = makeBeats(['缺少配音。']);
    const noVoiceProj = makeFlowProject(store, [
      { id: 'seg1', role: 'hook', label: '第一段', narration, visualType: 'talking_full', speechBeats },
    ]);
    engineMock.synthesizeExplainerSegmentLocalTts.mockRejectedValueOnce(
      new Error('Authorization: Bearer secret-token-123'),
    );
    service.start('local', noVoiceProj.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 3 });
    const voiceFailed = await waitForNotRunning(service, noVoiceProj.id);
    expect(voiceFailed.state).toBe('failed');
    expect(voiceFailed.stage).toBe('synthesizing_voice');
    expect(voiceFailed.message).not.toContain('Bearer');
    expect(voiceFailed.message).not.toContain('secret-token');

    // 2. 导出失败标 failed 且脱敏
    const readySeg = attachReadyClip(makeReadySegment('seg1', '第一段', ['导出失败测试。']), 0);
    const exportFailProj = makeFlowProject(store, [readySeg]);
    engineMock.exportExplainerPack.mockRejectedValueOnce(new Error('ENOENT /Users/demo/private/x.mp4'));
    service.start('local', exportFailProj.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 3 });
    const exportFailed = await waitForNotRunning(service, exportFailProj.id);
    expect(exportFailed.state).toBe('failed');
    expect(exportFailed.stage).toBe('exporting');
    expect(exportFailed.message).not.toContain('/Users/demo');

    // 3. 规划超长单句报错标 failed（不泄漏台词原文）
    const longLine = '这是一句专门用来验证超过三十八个汉字上限时会自动中止规划并提示用户拆分句子的超长口播内容。';
    const oversizedProj = makeFlowProject(store, [makeReadySegment('seg1', '超长段', [longLine])]);
    service.start('local', oversizedProj.id, { projectUrl: FLOW_URL, referenceName: '首帧', maxShots: 3 });
    const planFailed = await waitForNotRunning(service, oversizedProj.id);
    expect(planFailed.state).toBe('failed');
    expect(planFailed.stage).toBe('planning');
    expect(planFailed.message).toContain('过长');
    expect(planFailed.message).not.toContain(longLine);
  });

  test('beforeSubmit 内部防护：停止、项目变更、重复调用与空视频返回均安全拦截', async () => {
    // 1. start 后立即同步 stop，首微任务即暂停，不调浏览器
    const p0 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['立即暂停。'])]);
    service.start('local', p0.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    service.stop('local', p0.id);
    const immediatePaused = await waitForNotRunning(service, p0.id);
    expect(immediatePaused.state).toBe('paused');
    expect(browserMock.generate).not.toHaveBeenCalled();

    // 2. beforeSubmit 时已停止 -> 阻止提交，submitted 保持 0
    const p1 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['提交前暂停。'])]);
    browserMock.generate.mockImplementationOnce(async (input) => {
      service.stop('local', p1.id);
      await input.beforeSubmit();
      return Buffer.from('unreachable');
    });
    service.start('local', p1.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const beforeStopRes = await waitForNotRunning(service, p1.id);
    expect(beforeStopRes).toMatchObject({ state: 'paused', submitted: 0 });

    // 3. beforeSubmit 时项目已变更 -> 阻止提交并暂停，submitted 保持 0
    const p2 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['提交前改稿。'])]);
    browserMock.generate.mockImplementationOnce(async (input) => {
      await new Promise((r) => setTimeout(r, 5));
      explainerService.update('local', p2.id, { title: '已改标题' });
      await input.beforeSubmit();
      return Buffer.from('unreachable');
    });
    service.start('local', p2.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const beforeChangeRes = await waitForNotRunning(service, p2.id);
    expect(beforeChangeRes).toMatchObject({ state: 'paused', submitted: 0 });
    expect(beforeChangeRes.message).toContain('变更');

    // 4. 同一镜头重复调用 beforeSubmit -> 阻止第二次提交，submitted 仅计 1
    const p3 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['防重入。'])]);
    browserMock.generate.mockImplementationOnce(async (input) => {
      await input.beforeSubmit();
      await input.beforeSubmit();
      return Buffer.from('unreachable');
    });
    service.start('local', p3.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const dupRes = await waitForNotRunning(service, p3.id);
    expect(dupRes).toMatchObject({ state: 'failed', submitted: 1 });

    // 5. browser.generate 返回空 Buffer -> 标 failed 且保留 pending 以便恢复
    const p4 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['空视频测试。'])]);
    browserMock.generate.mockImplementationOnce(async (input) => {
      await input.beforeSubmit();
      return Buffer.alloc(0);
    });
    service.start('local', p4.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const emptyRes = await waitForNotRunning(service, p4.id);
    expect(emptyRes).toMatchObject({ state: 'failed', submitted: 1 });
    expect(emptyRes.message).toContain('MP4');
  });

  test('缓存命中清理 pending、回填/导出冲突暂停与失败分支', async () => {
    // 1. 磁盘同时存在 pending 与对应缓存 -> resume 命中缓存并清理 pending，不调浏览器
    const p1 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['缓存清 pending。'])]);
    const key1 = planAutoShots(p1)[0].key;
    const stateFile1 = join(flowAutoDir, 'local', `${p1.id}.json`);
    const cacheDir1 = join(flowAutoDir, 'local', p1.id);
    mkdirSync(cacheDir1, { recursive: true, mode: 0o700 });
    writeFileSync(join(cacheDir1, `${scopedFlowCacheHash(FLOW_URL, '首帧A', key1)}.mp4`), Buffer.from('mp4-cached'), {
      mode: 0o600,
    });
    writeFileSync(
      stateFile1,
      JSON.stringify({
        version: 1,
        state: 'paused',
        stage: 'paused',
        message: '已暂停',
        completed: 0,
        total: 1,
        submitted: 1,
        projectUrl: FLOW_URL,
        referenceName: '首帧A',
        maxShots: 3,
        pending: [{ key: key1, projectUrl: FLOW_URL, referenceName: '首帧A' }],
        updatedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    // 缓存回填遇 ConflictException -> 转 paused
    const uploadSpy = jest.spyOn(explainerService, 'uploadFlowShot');
    uploadSpy.mockRejectedValueOnce(new ConflictException('导入期间已变更'));
    service.resume('local', p1.id);
    const cacheConflict = await waitForNotRunning(service, p1.id);
    expect(cacheConflict.state).toBe('paused');
    expect(browserMock.generate).not.toHaveBeenCalled();

    // 缓存回填遇普通错误 -> 转 failed
    uploadSpy.mockRejectedValueOnce(new Error('引擎写入失败'));
    service.resume('local', p1.id);
    const cacheFailed = await waitForNotRunning(service, p1.id);
    expect(cacheFailed.state).toBe('failed');
    expect(cacheFailed.stage).toBe('uploading');

    // 恢复正常回填 -> 成功，且在导出阶段遇 ConflictException 转 paused
    const exportSpy = jest.spyOn(explainerService, 'exportPack');
    exportSpy.mockRejectedValueOnce(new ConflictException('导出期间项目已更新'));
    service.resume('local', p1.id);
    const exportConflict = await waitForNotRunning(service, p1.id);
    expect(exportConflict.state).toBe('paused');
    expect(exportConflict.message).toContain('变更');

    // 2. 新生成镜头回填阶段遇 ConflictException 与普通错误
    const p2 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['上传异常测试。'])]);
    uploadSpy.mockRejectedValueOnce(new ConflictException('导入期间变更'));
    service.start('local', p2.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const genUploadConflict = await waitForNotRunning(service, p2.id);
    expect(genUploadConflict.state).toBe('paused');

    // 缓存已保留，继续恢复但上传再遇普通错误 -> 标 failed 且不调浏览器
    browserMock.generate.mockClear();
    uploadSpy.mockRejectedValueOnce(new Error('磁盘不可写'));
    service.resume('local', p2.id);
    const genUploadFail = await waitForNotRunning(service, p2.id);
    expect(genUploadFail.state).toBe('failed');
    expect(browserMock.generate).not.toHaveBeenCalled();

    // 3. 回填后但在 exportPack 前被修改 -> 阻止自动导出并转 paused
    const p3 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['导出前改稿。'])]);
    const origUpload = explainerService.uploadFlowShot.bind(explainerService);
    uploadSpy.mockImplementationOnce(async (owner, id, segId, shotId, buf, mime) => {
      const res = await origUpload(owner, id, segId, shotId, buf, mime);
      await new Promise((r) => setTimeout(r, 5));
      explainerService.update(owner, id, { title: '导出前改标题' });
      return res;
    });
    exportSpy.mockClear();
    service.start('local', p3.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const preExportPaused = await waitForNotRunning(service, p3.id);
    expect(preExportPaused.state).toBe('paused');
    expect(exportSpy).not.toHaveBeenCalled();
  });

  test('配音检查异常、配音过程暂停/改稿、损坏磁盘与遗留 running 的 stop/open 边界', async () => {
    // 1. checkVoice 抛出异常 -> 标 failed
    const p1 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['检查异常。'])]);
    const checkSpy = jest.spyOn(explainerService, 'checkVoice');
    checkSpy.mockImplementationOnce(() => {
      throw new BadRequestException('项目已更新，请刷新后重新检查配音');
    });
    service.start('local', p1.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const checkFailed = await waitForNotRunning(service, p1.id);
    expect(checkFailed.state).toBe('failed');
    expect(checkFailed.stage).toBe('synthesizing_voice');

    // 2. synthesizeVoice 抛出异常与中途停止 / 改稿
    const { narration: n2, speechBeats: b2 } = makeBeats(['待配音第一段。']);
    const { narration: n3, speechBeats: b3 } = makeBeats(['待配音第二段。']);
    const p2 = makeFlowProject(store, [
      { id: 's1', role: 'hook', label: '第一段', narration: n2, visualType: 'talking_full', speechBeats: b2 },
      { id: 's2', role: 'value', label: '第二段', narration: n3, visualType: 'talking_full', speechBeats: b3 },
    ]);
    const synthSpy = jest.spyOn(explainerService, 'synthesizeVoice');
    synthSpy.mockRejectedValueOnce(new BadRequestException('配音服务暂不可用'));
    service.start('local', p2.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const synthThrowRes = await waitForNotRunning(service, p2.id);
    expect(synthThrowRes.state).toBe('failed');
    expect(synthThrowRes.message).toContain('配音服务暂不可用');

    // 配音进行中点击 stop -> 暂停
    const synthGate = deferred<Awaited<ReturnType<ExplainerService['synthesizeVoice']>>>();
    synthSpy.mockImplementationOnce(() => synthGate.promise);
    service.start('local', p2.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    await new Promise((r) => setTimeout(r, 15));
    service.stop('local', p2.id);
    synthGate.reject(new Error('aborted'));
    const stoppedDuringSynth = await waitForNotRunning(service, p2.id);
    expect(stoppedDuringSynth.state).toBe('paused');

    // 第一段配音结束后被外部改稿 -> 第二段前暂停
    const origSynth = explainerService.synthesizeVoice.bind(explainerService);
    synthSpy.mockImplementationOnce(async (owner, id, body) => {
      const res = await origSynth(owner, id, body);
      await new Promise((r) => setTimeout(r, 5));
      explainerService.update(owner, id, { title: '配音中途改标题' });
      return res;
    });
    service.start('local', p2.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const changedDuringSynth = await waitForNotRunning(service, p2.id);
    expect(changedDuringSynth.state).toBe('paused');
    expect(changedDuringSynth.message).toContain('变更');

    // 3. 遗留 running 状态调用 stop 和 open（含非法 projectUrl 与损坏 JSON 对 status 的容错）
    const p3 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['遗留状态。'])]);
    const stateFile3 = join(flowAutoDir, 'local', `${p3.id}.json`);
    mkdirSync(join(flowAutoDir, 'local'), { recursive: true, mode: 0o700 });
    writeFileSync(
      stateFile3,
      JSON.stringify({
        version: 1,
        state: 'running',
        stage: 'generating',
        message: '运行中',
        completed: 0,
        total: 1,
        submitted: 0,
        projectUrl: 'http://invalid.example.com/bad',
        pending: [{ key: 'a'.repeat(20), projectUrl: 'http://bad', referenceName: 'x' }],
        updatedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const openStale = await service.open('local', p3.id);
    expect(openStale).toMatchObject({ state: 'paused', stage: 'browser_open' });
    expect(browserMock.open).toHaveBeenLastCalledWith(undefined);

    const stopStale = service.stop('local', p3.id);
    expect(stopStale.state).toBe('paused');

    // status 读取损坏 JSON 不崩溃，降级为 idle
    writeFileSync(stateFile3, '{corrupted', { mode: 0o600 });
    expect(service.status('local', p3.id)).toMatchObject({ state: 'idle', completed: 0, total: 0 });

    // 4. 存在未解决 pending 且 planAutoShots 无法规划（缺配音）时，start 仍必须 409 拒绝
    const p4 = makeFlowProject(store, [
      { id: 's1', role: 'hook', label: '缺配音', narration: n2, visualType: 'talking_full', speechBeats: b2 },
    ]);
    const stateFile4 = join(flowAutoDir, 'local', `${p4.id}.json`);
    writeFileSync(
      stateFile4,
      JSON.stringify({
        version: 1,
        state: 'paused',
        stage: 'paused',
        message: '已暂停',
        completed: 0,
        total: 1,
        submitted: 1,
        projectUrl: FLOW_URL,
        referenceName: '首帧A',
        maxShots: 3,
        pending: [{ key: 'a'.repeat(20), projectUrl: FLOW_URL, referenceName: '首帧A' }],
        updatedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    expect(() =>
      service.start('local', p4.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 }),
    ).toThrow(ConflictException);

    // 5. sanitizeFlowAutoError 补充数组 message 与空对象 HttpException
    expect(sanitizeFlowAutoError(new BadRequestException(['数组中文提示']), '兜底')).toBe('数组中文提示');
    expect(sanitizeFlowAutoError(new BadRequestException('a'.repeat(190) + '中文'), '兜底')).toHaveLength(180);

    // 6. resume 时自动清理已手工回填就绪的 pending 记录，并在最后镜头回填期间 stop 阻止自动导出
    const p5 = makeFlowProject(store, [
      attachReadyClip(makeReadySegment('seg1', '第一段', ['已手工回填。']), 0),
      makeReadySegment('seg2', '第二段', ['待生成第二段。']),
    ]);
    const planned5 = planAutoShots(p5);
    const stateFile5 = join(flowAutoDir, 'local', `${p5.id}.json`);
    writeFileSync(
      stateFile5,
      JSON.stringify({
        version: 1,
        state: 'paused',
        stage: 'paused',
        message: '已暂停',
        completed: 0,
        total: 2,
        submitted: 1,
        projectUrl: FLOW_URL,
        referenceName: '首帧A',
        maxShots: 5,
        pending: [{ key: planned5[0].key, projectUrl: FLOW_URL, referenceName: '首帧A' }],
        updatedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const origUpload5 = explainerService.uploadFlowShot.bind(explainerService);
    const uploadSpy5 = jest.spyOn(explainerService, 'uploadFlowShot');
    const exportSpy5 = jest.spyOn(explainerService, 'exportPack');
    exportSpy5.mockClear();
    uploadSpy5.mockImplementationOnce(async (owner, id, segId, shotId, buf, mime) => {
      const res = await origUpload5(owner, id, segId, shotId, buf, mime);
      service.stop(owner, id);
      return res;
    });
    service.resume('local', p5.id);
    const pausedBeforeExport = await waitForNotRunning(service, p5.id);
    expect(pausedBeforeExport.state).toBe('paused');
    expect(exportSpy5).not.toHaveBeenCalled();
    const persisted5 = JSON.parse(readFileSync(stateFile5, 'utf8')) as { pending: unknown[] };
    expect(persisted5.pending).toEqual([]);

    // 7. synthesizeVoice 返回 skipped 但段落仍未就绪 -> 标 failed；新生成镜头回填遇普通错误 -> 标 failed 且保留缓存
    const p6 = makeFlowProject(store, [
      { id: 's1', role: 'hook', label: '第一段', narration: n2, visualType: 'talking_full', speechBeats: b2 },
    ]);
    synthSpy.mockResolvedValueOnce({ project: p6, results: [{ segId: 's1', status: 'skipped', message: '跳过' }] });
    service.start('local', p6.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const stillMissingRes = await waitForNotRunning(service, p6.id);
    expect(stillMissingRes.state).toBe('failed');
    expect(stillMissingRes.message).toContain('未就绪');

    const p7 = makeFlowProject(store, [makeReadySegment('seg1', '第一段', ['上传报错保缓存。'])]);
    uploadSpy5.mockRejectedValueOnce(new Error('引擎保存镜头失败'));
    service.start('local', p7.id, { projectUrl: FLOW_URL, referenceName: '首帧A', maxShots: 3 });
    const uploadErrRes = await waitForNotRunning(service, p7.id);
    expect(uploadErrRes.state).toBe('failed');
    expect(uploadErrRes.stage).toBe('uploading');
  });
});

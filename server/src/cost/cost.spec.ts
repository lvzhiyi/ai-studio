import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { BatchService } from '../batch/batch.service';
import { LlmService } from '../llm/llm.service';
import { ModelSettings } from '../llm/model-settings';
import { AutopilotService } from '../vlog/autopilot.service';
import { VlogStore, type Character } from '../vlog/vlog.store';
import { CostService } from './cost.service';
import { BudgetExceededException, type BudgetConfig, type CostPricingResponse, type CostSummaryResponse } from './cost.types';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const FAKE_MP4 = Buffer.from('00000018667479706d703432', 'hex');

function makeWav(): Buffer {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(0, 40);
  return buf;
}

describe('CostModule（P0-4 成本计量与预算熔断）', () => {
  let dir: string;
  let engine: Server;
  let app: NestExpressApplication;
  let base: string;
  let costService: CostService;
  let models: ModelSettings;
  let llm: LlmService;
  let vlogStore: VlogStore;
  let autopilot: AutopilotService;
  let batchService: BatchService;

  const aliceScope = createHash('sha256').update('alice-cost').digest('hex');
  const charId = 'a'.repeat(32);

  const call = (path: string, method = 'GET', data?: unknown, token = 'alice-cost-secret') =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(data !== undefined && { 'content-type': 'application/json' }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-cost-'));
    process.env.STUDIO_MANAGED = '1';
    process.env.ACCOUNT_DATA_DIR = dir;
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.DANCE_DATA_DIR = join(dir, 'dance');
    process.env.BATCH_DATA_DIR = join(dir, 'batches');
    process.env.COST_DATA_DIR = join(dir, 'cost');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '300';
    process.env.AUTOPILOT_POLL_MS = '60000';
    process.env.AUTOPILOT_RETRY_BASE_MS = '5';
    process.env.AUTOPILOT_RETRY_JITTER_RATIO = '0';
    process.env.BATCH_POLL_MS = '60000';
    process.env.STUDIO_API_TOKENS = 'alice-cost:alice-cost-secret,bob-cost:bob-cost-secret';
    process.env.STUDIO_MODEL_PRICING_JSON = JSON.stringify([
      { provider: 'gptImage', model: 'gpt-image-2.5-sunburst', kind: 'image', perImage: 0.05 },
    ]);

    let portraitPollCount = 0;
    engine = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '';
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && path.includes('/jobs/portrait-pending')) {
        portraitPollCount += 1;
        res.end(JSON.stringify({ id: 'portrait-pending', status: portraitPollCount <= 1 ? 'queued' : 'succeeded' }));
        return;
      }
      if (req.method === 'GET' && path.startsWith('/api/characters/')) {
        res.end(JSON.stringify([{ id: charId, name: '林夏', look: 'short hair', voice: 'Vivian', emotion: 'calm', portrait: null }]));
        return;
      }
      if (req.method === 'GET' && path === '/api/storyboards') {
        res.end('[]');
        return;
      }
      if (req.method === 'POST' && path === '/api/storyboards') {
        res.statusCode = 201;
        res.end(JSON.stringify({ file: 'agent-run.json' }));
        return;
      }
      if (req.method === 'POST' && path === '/api/jobs') {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 'job-cost-1', status: 'queued', stage: null, progress: null }));
        return;
      }
      res.end('{}');
    });
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    process.env.ENGINE_BASE_URL = `http://127.0.0.1:${(engine.address() as { port: number }).port}`;

    const rateLimits = new ThrottlerStorageService();
    const increment = rateLimits.increment.bind(rateLimits);
    rateLimits.increment = (key, ...options) => increment(`${expect.getState().currentTestName}:${key}`, ...options);
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getStorageToken()).useValue(rateLimits).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();

    costService = app.get(CostService);
    models = app.get(ModelSettings);
    llm = app.get(LlmService);
    vlogStore = app.get(VlogStore);
    autopilot = app.get(AutopilotService);
    batchService = app.get(BatchService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => engine?.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    delete process.env.STUDIO_MANAGED;
    delete process.env.ACCOUNT_DATA_DIR;
    delete process.env.VLOG_DATA_DIR;
    delete process.env.DANCE_DATA_DIR;
    delete process.env.BATCH_DATA_DIR;
    delete process.env.COST_DATA_DIR;
    delete process.env.MODEL_DATA_DIR;
    delete process.env.LLM_DEMO_MODE;
    delete process.env.RATE_LIMIT_PER_MINUTE;
    delete process.env.AUTOPILOT_POLL_MS;
    delete process.env.AUTOPILOT_RETRY_BASE_MS;
    delete process.env.AUTOPILOT_RETRY_JITTER_RATIO;
    delete process.env.BATCH_POLL_MS;
    delete process.env.STUDIO_API_TOKENS;
    delete process.env.STUDIO_MODEL_PRICING_JSON;
    delete process.env.ENGINE_BASE_URL;
  });

  it('单价表支持环境变量与自定义覆盖，预算配置支持读写校验', async () => {
    const pricingRes = await call('/api/cost/pricing');
    expect(pricingRes.status).toBe(200);
    const pricing = await pricingRes.json() as CostPricingResponse;
    expect(pricing.items.find((i) => i.provider === 'gptImage')?.perImage).toBe(0.05);
    expect(pricing.items.find((i) => i.provider === 'gptImage')?.source).toBe('env');

    const updatePrice = await call('/api/cost/pricing', 'PUT', {
      overrides: [{ provider: 'gptImage', model: 'gpt-image-2.5-sunburst', kind: 'image', perImage: 0.08 }],
    });
    expect(updatePrice.status).toBe(200);
    const updatedPricing = await updatePrice.json() as CostPricingResponse;
    expect(updatedPricing.items.find((i) => i.provider === 'gptImage')?.perImage).toBe(0.08);
    expect(updatedPricing.items.find((i) => i.provider === 'gptImage')?.source).toBe('custom');

    const badBudget = await call('/api/cost/budget', 'PUT', { warningRatio: 2 });
    expect(badBudget.status).toBe(400);

    const budgetRes = await call('/api/cost/budget', 'PUT', {
      dailyLimitUsd: 1.5,
      perBatchLimitUsd: 0.5,
      perTaskLimitUsd: 0.25,
      warningRatio: 0.75,
    });
    expect(budgetRes.status).toBe(200);
    const budget = await budgetRes.json() as BudgetConfig;
    expect(budget).toMatchObject({
      dailyLimitUsd: 1.5,
      perBatchLimitUsd: 0.5,
      perTaskLimitUsd: 0.25,
      warningRatio: 0.75,
    });
    const fetchedBudget = await (await call('/api/cost/budget')).json() as BudgetConfig;
    expect(fetchedBudget.dailyLimitUsd).toBe(1.5);
  });

  it('拦截 LlmService 与 ModelMediaController 计量入账并计算单片平均成本与预算熔断', async () => {
    const scope = createHash('sha256').update('bob-cost').digest('hex');
    const token = 'bob-cost-secret';

    // 创建 1 个已完成 Vlog 成片，验证单片平均成本计算
    const role: Character = { id: charId, name: '橘座', look: 'cat', voice: 'Dylan', emotion: 'lazy', portrait: null };
    const vlogProj = vlogStore.create(scope, '橘猫频道', role);
    const beat = { type: 'selfie' as const, seconds: 4, transition: 'cut' as const, scene: '阳台', detail: '', action: '打盹', line: '早安', sound: '风声', continuity: '' };
    vlogStore.addEpisode(scope, vlogProj.id, {
      topic: '第一期', beats: [beat], event: '', source: 'demo',
      snapshot: { character: role, diary: { version: 0, entries: [] } },
      render: { shots: {}, export: { requestId: 'req-exp-1', jobId: 'exp-1', succeeded: true, settledAt: new Date().toISOString() } },
    });

    // 配置远端 text / image / video 模型
    const textId = models.add(scope, { provider: 'deepseek', apiKey: 'sk-text' }).profiles.at(-1)!.id;
    models.select(scope, 'text', textId);
    const imgId = models.add(scope, { provider: 'gptImage', apiKey: 'sk-img' }).profiles.at(-1)!.id;
    models.select(scope, 'image', imgId);
    const vidId = models.add(scope, { provider: 'kling', apiKey: 'fal-vid' }).profiles.at(-1)!.id;
    models.select(scope, 'video', vidId);

    const textGrant = models.grant(scope, 'text', { projectId: vlogProj.id, taskId: 'task-text-1' })!;
    const imageGrant = models.grant(scope, 'image', { projectId: vlogProj.id, batchId: 'batch-1' })!;
    const videoGrant = models.grant(scope, 'video', { projectId: vlogProj.id, batchId: 'batch-1', taskId: 'task-vid-1' })!;

    const realFetch = global.fetch;
    const engineBase = process.env.ENGINE_BASE_URL!;
    const mockFetch = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith(base) || url.startsWith(engineBase)) return realFetch(input, init);
      if (url === 'https://api.deepseek.com/v1/chat/completions') {
        const parsed = JSON.parse(String(init?.body)) as { stream?: boolean };
        if (parsed.stream) {
          const encoder = new TextEncoder();
          const body = new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"分镜结果"}}],"usage":{"prompt_tokens":10000,"completion_tokens":5000}}\n\n'));
              c.enqueue(encoder.encode('data: [DONE]\n\n'));
              c.close();
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 20000, completion_tokens: 10000 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://api.openai.com/v1/images/generations') {
        return new Response(JSON.stringify({ data: [{ b64_json: PNG_1X1.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.startsWith('https://queue.fal.run/fal-ai/kling-video/') && init?.method === 'POST') {
        return new Response(JSON.stringify({ request_id: 'fal-req-1' }), { status: 200 });
      }
      if (url.endsWith('/requests/fal-req-1/status')) {
        return new Response(JSON.stringify({ status: 'COMPLETED' }), { status: 200 });
      }
      if (url.endsWith('/requests/fal-req-1')) {
        return new Response(JSON.stringify({ video: { url: 'https://cdn.fal.media/out.mp4' } }), { status: 200 });
      }
      if (url === 'https://cdn.fal.media/out.mp4') {
        return new Response(new Uint8Array(FAKE_MP4), { status: 200 });
      }
      if (url === 'https://queue.fal.run/resemble-ai/chatterboxhd/speech-to-speech') {
        return new Response(JSON.stringify({ request_id: 'vc-req-1' }), { status: 200 });
      }
      if (url.endsWith('/resemble-ai/chatterboxhd/requests/vc-req-1/status')) {
        return new Response(JSON.stringify({ status: 'COMPLETED' }), { status: 200 });
      }
      if (url.endsWith('/resemble-ai/chatterboxhd/requests/vc-req-1')) {
        return new Response(JSON.stringify({ audio: { url: 'https://cdn.fal.media/vc.wav' } }), { status: 200 });
      }
      if (url === 'https://cdn.fal.media/vc.wav') {
        return new Response(new Uint8Array(makeWav()), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    try {
      // 1. LlmService 流式文本调用（10k in + 5k out）
      const chunks: string[] = [];
      for await (const chunk of llm.streamVlog([{ role: 'user', content: '测试分镜' }], new AbortController().signal, scope, { projectId: vlogProj.id })!) {
        chunks.push(chunk);
      }
      expect(chunks.join('')).toBe('分镜结果');

      // 2. /internal/model-media/text（20k in + 10k out）
      const mmText = await realFetch(`${base}/internal/model-media/text`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': textGrant },
        body: JSON.stringify({ messages: [{ role: 'user', content: '质检' }] }),
      });
      expect(mmText.status).toBe(201);

      // 3. /internal/model-media/image（1 张，env 覆盖单价 $0.05）
      const mmImage = await realFetch(`${base}/internal/model-media/image`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': imageGrant },
        body: JSON.stringify({ prompt: 'sunny room' }),
      });
      expect(mmImage.status).toBe(201);

      // 4. /internal/model-media/video（kling 5s -> 5 * $0.07 = $0.35）
      const mmVideo = await realFetch(`${base}/internal/model-media/video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': videoGrant },
        body: JSON.stringify({ prompt: 'cat walking', duration: 4 }),
      });
      expect(mmVideo.status).toBe(201);

      // 5. /internal/model-media/voice-convert（1 次 $0.02）
      const wavB64 = makeWav().toString('base64');
      const mmVc = await realFetch(`${base}/internal/model-media/voice-convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': videoGrant },
        body: JSON.stringify({ sourceAudio: wavB64, targetAudio: wavB64 }),
      });
      expect(mmVc.status).toBe(201);

      // 查询 /api/cost/summary 核对明细与单片平均成本
      const summaryRes = await call('/api/cost/summary?days=7', 'GET', undefined, token);
      expect(summaryRes.status).toBe(200);
      const summary = await summaryRes.json() as CostSummaryResponse;
      expect(summary.today.calls).toBe(5);
      expect(summary.today.totalTokens).toBe(45000);
      expect(summary.today.imageCount).toBe(1);
      expect(summary.today.videoSec).toBe(5);
      expect(summary.completedFilms).toEqual({ total: 1, vlog: 1, dance: 0 });
      expect(summary.today.costUsd).toBeGreaterThan(0.42);
      expect(summary.avgCostPerFilmUsd).toBe(summary.today.costUsd);
      expect(summary.byProject.find((p) => p.projectId === vlogProj.id)?.completedFilms).toBe(1);
      expect(summary.byProvider.length).toBeGreaterThanOrEqual(4);

      // 设置单批熔断上限 $0.10（batch-1 已花 $0.42），拦截继续通过 batch-1 提交的视频请求
      await call('/api/cost/budget', 'PUT', { perBatchLimitUsd: 0.1 }, token);
      const batchBlocked = await realFetch(`${base}/internal/model-media/video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': videoGrant },
        body: JSON.stringify({ prompt: 'blocked by batch budget', duration: 4 }),
      });
      expect(batchBlocked.status).toBe(402);
      expect((await batchBlocked.json()) as { code: string }).toMatchObject({ code: 'budget_exceeded' });

      // 设置日预算上限 $0.20（今日已超），拦截 LlmService、AutopilotService 与 BatchService
      await call('/api/cost/budget', 'PUT', { dailyLimitUsd: 0.2, perBatchLimitUsd: null }, token);
      expect(() => costService.assertWithinBudget(scope)).toThrow(BudgetExceededException);

      const blockedBatch = await call('/api/batches', 'POST', {
        kind: 'vlog_topics',
        projectId: vlogProj.id,
        topics: [{ topic: '超预算测试' }],
      }, token);
      expect(blockedBatch.status).toBe(402);

      // 放开日预算创建任务（带 portraitJobId），再拉低日预算触发 Autopilot 推进熔断
      await call('/api/cost/budget', 'PUT', { dailyLimitUsd: 10 }, token);
      const ep2 = vlogStore.addEpisode(scope, vlogProj.id, {
        topic: '第二期', beats: [beat], event: '', source: 'demo',
        snapshot: { character: role, diary: { version: 0, entries: [] } },
      });
      const ap = autopilot.start({ owner: scope, projectId: vlogProj.id, episodeId: ep2.id, portraitJobId: 'portrait-pending' });
      await autopilot.advance(scope, ap.id);
      expect(ap.phase).toBe('waiting_portrait');
      await call('/api/cost/budget', 'PUT', { dailyLimitUsd: 0.2 }, token);
      const failedByBudget = await autopilot.advance(scope, ap.id);
      expect(failedByBudget.phase).toBe('failed');
      expect(failedByBudget.error).toContain('日预算熔断');
      expect(() => autopilot.start({ owner: scope, projectId: vlogProj.id, episodeId: ep2.id })).toThrow(BudgetExceededException);

      // alice 账号台账与 bob 完全隔离
      const aliceSummary = await (await call('/api/cost/summary')).json() as CostSummaryResponse;
      expect(aliceSummary.today.calls).toBe(0);
    } finally {
      mockFetch.mockRestore();
      models.remove(scope, textId);
      models.remove(scope, imgId);
      models.remove(scope, vidId);
    }
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AuthModule } from '../auth/auth.module';
import { StudioRequest } from '../auth/session';
import { IntelligenceController } from './intelligence.controller';
import { IntelligenceModule } from './intelligence.module';
import { IntelligenceSchedulerService } from './intelligence-scheduler.service';
import { OwnerLock } from './owner-lock';
import { RadarService } from './radar.service';

const prevDataDir = process.env.INTELLIGENCE_DATA_DIR;
const prevNodeEnv = process.env.NODE_ENV;
const prevDisabled = process.env.INTELLIGENCE_SCHEDULER_DISABLED;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-intel-sched-'));
  process.env.INTELLIGENCE_DATA_DIR = dir;
});

afterEach(() => {
  jest.restoreAllMocks();
  if (prevDataDir === undefined) delete process.env.INTELLIGENCE_DATA_DIR;
  else process.env.INTELLIGENCE_DATA_DIR = prevDataDir;
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = prevNodeEnv;
  if (prevDisabled === undefined) delete process.env.INTELLIGENCE_SCHEDULER_DISABLED;
  else process.env.INTELLIGENCE_SCHEDULER_DISABLED = prevDisabled;
  rmSync(dir, { recursive: true, force: true });
});

describe('IntelligenceSchedulerService & IntelligenceModule', () => {
  test('onModuleInit 在测试或禁用环境不启动定时器，开启时注册 15 分钟 unref 定时器并可在销毁时清理', () => {
    const radar = { runDueScheduledRadarForOwner: jest.fn(async () => 0) } as unknown as RadarService;
    const scheduler = new IntelligenceSchedulerService(radar);
    const setIntervalSpy = jest.spyOn(global, 'setInterval');

    // NODE_ENV === 'test'
    process.env.NODE_ENV = 'test';
    delete process.env.INTELLIGENCE_SCHEDULER_DISABLED;
    scheduler.onModuleInit();
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // INTELLIGENCE_SCHEDULER_DISABLED === '1'
    process.env.NODE_ENV = 'production';
    process.env.INTELLIGENCE_SCHEDULER_DISABLED = '1';
    scheduler.onModuleInit();
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // Enabled when NODE_ENV !== 'test' && INTELLIGENCE_SCHEDULER_DISABLED !== '1'
    delete process.env.INTELLIGENCE_SCHEDULER_DISABLED;
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
    try {
      scheduler.onModuleInit();
      scheduler.onModuleInit(); // Idempotent second init
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 15 * 60_000);
    } finally {
      scheduler.onModuleDestroy();
    }
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  test('runCycle 扫描合法 owner（去重、过滤非法/临时文件）、支持缺少目录、异常隔离与 inFlight 防重入', async () => {
    const validHexOwner = 'a'.repeat(64);
    const radar = { runDueScheduledRadarForOwner: jest.fn(async () => 1) } as unknown as RadarService;
    const intel = { runDueScheduledWatchesForOwner: jest.fn(async () => 2) } as unknown as IntelligenceController;
    const scheduler = new IntelligenceSchedulerService(radar, intel);

    // Missing directory returns 0 cleanly
    process.env.INTELLIGENCE_DATA_DIR = join(dir, 'nonexistent');
    expect(await scheduler.runCycle(1000)).toEqual({ radarRuns: 0, watchRuns: 0 });

    // Non-directory path logs warning and returns 0 cleanly
    const notADir = join(dir, 'plain-file');
    writeFileSync(notADir, 'x');
    process.env.INTELLIGENCE_DATA_DIR = notADir;
    expect(await scheduler.runCycle(1000)).toEqual({ radarRuns: 0, watchRuns: 0 });

    // Valid directory with mixed filenames
    process.env.INTELLIGENCE_DATA_DIR = dir;
    writeFileSync(join(dir, 'radar-local.json'), '{}');
    writeFileSync(join(dir, 'local.json'), '{}');
    writeFileSync(join(dir, `${validHexOwner}.json`), '{}');
    writeFileSync(join(dir, 'radar-local.json.tmp'), '{}');
    writeFileSync(join(dir, 'radar-invalid_owner.json'), '{}');
    writeFileSync(join(dir, 'random.json'), '{}');

    const result = await scheduler.runCycle(5000);
    expect(result).toEqual({ radarRuns: 2, watchRuns: 4 });
    expect(radar.runDueScheduledRadarForOwner).toHaveBeenCalledTimes(2);
    expect(radar.runDueScheduledRadarForOwner).toHaveBeenCalledWith(validHexOwner, 5000);
    expect(radar.runDueScheduledRadarForOwner).toHaveBeenCalledWith('local', 5000);
    expect(intel.runDueScheduledWatchesForOwner).toHaveBeenCalledTimes(2);

    // Exception isolation across radar and watches
    (radar.runDueScheduledRadarForOwner as jest.Mock).mockRejectedValueOnce(new Error('radar boom'));
    (intel.runDueScheduledWatchesForOwner as jest.Mock).mockRejectedValueOnce(new Error('watch boom'));
    const partial = await scheduler.runCycle(6000);
    expect(partial).toEqual({ radarRuns: 1, watchRuns: 2 });

    // inFlight re-entrancy guard blocks overlapping runCycle
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    (radar.runDueScheduledRadarForOwner as jest.Mock).mockImplementationOnce(async () => {
      await gate;
      return 1;
    });
    const firstPromise = scheduler.runCycle(7000);
    const secondResult = await scheduler.runCycle(7001);
    expect(secondResult).toEqual({ radarRuns: 0, watchRuns: 0 });
    releaseFirst();
    expect(await firstPromise).toEqual({ radarRuns: 2, watchRuns: 4 });

    // Works without optional IntelligenceController
    const radarOnly = new IntelligenceSchedulerService(radar);
    expect(await radarOnly.runCycle(8000)).toEqual({ radarRuns: 2, watchRuns: 0 });
  });

  test('IntelligenceModule 正确装配 OwnerLock 与 IntelligenceSchedulerService 并联动真实定时巡检', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), AuthModule, IntelligenceModule],
    }).compile();

    try {
      const lock = moduleRef.get(OwnerLock);
      const radar = moduleRef.get(RadarService);
      const controller = moduleRef.get(IntelligenceController);
      const scheduler = moduleRef.get(IntelligenceSchedulerService);

      expect(lock).toBeInstanceOf(OwnerLock);
      expect(scheduler).toBeInstanceOf(IntelligenceSchedulerService);

      await radar.saveSchedule('local', {
        enabled: true,
        intervalHours: 6,
        tracks: ['ai_opensource'],
      });
      const req = {} as StudioRequest;
      await controller.update(req, {
        action: 'watch',
        query: { topic: 'AI Agent', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
        schedule: { enabled: true, intervalHours: 6 },
      });

      const nowIso = new Date().toISOString();
      jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('hn.algolia.com')) {
          return Response.json({
            hits: [
              {
                objectID: '777',
                title: 'AI Agent Scheduled Story',
                author: 'builder',
                created_at: nowIso,
                points: 120,
              },
            ],
          });
        }
        return Response.json({ items: [], code: 0, data: { list: [] } });
      });

      const nowMs = Date.parse(nowIso);
      const cycleResult = await scheduler.runCycle(nowMs);
      expect(cycleResult).toEqual({ radarRuns: 1, watchRuns: 1 });
      expect(radar.getState('local').snapshots.ai_opensource).toBeDefined();
      expect(radar.getState('local').schedule?.lastAutoRunAt).toBe(new Date(nowMs).toISOString());
      expect(controller.get(req).history).toHaveLength(1);
    } finally {
      await moduleRef.close();
    }
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IntelligenceController } from './intelligence.controller';
import { StudioRequest } from '../auth/session';
const controller = new IntelligenceController();
const req = {} as StudioRequest;
const send = (body: object) => controller.update(req, body as Parameters<IntelligenceController['update']>[1]);
const prev = process.env.INTELLIGENCE_DATA_DIR;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-intel-'));
  process.env.INTELLIGENCE_DATA_DIR = dir;
});
afterEach(() => {
  jest.restoreAllMocks();
  if (prev === undefined) delete process.env.INTELLIGENCE_DATA_DIR;
  else process.env.INTELLIGENCE_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});
test('去重、跟踪变化、来源失败、暂停和账号隔离', async () => {
  const query = { topic: 'AI', platforms: ['Hacker News', 'Bluesky'], days: 7 };
  const s = await send({ action: 'watch', query });
  const id = s.tasks[0].id;
  let points = 2;
  jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    if (String(url).includes('bsky')) return new Response('', { status: 403 });
    const hit = { objectID: '1', title: 'AI story', author: 'user', created_at: new Date().toISOString(), points };
    return Response.json({ hits: [hit, hit, { ...hit, objectID: '2', title: 'old', created_at: '2000-01-01' }] });
  });
  const r = (await send({ action: 'run', id })).history[0];
  expect(r.hits).toHaveLength(1);
  expect(r.sources[0].error).toContain('403');
  points = 5;
  expect((await send({ action: 'run', id })).history[0].hits[0]).toMatchObject({ fresh: false, change: 3 });
  expect((await send({ action: 'save', id: r.id, url: r.hits[0].url })).ideas).toHaveLength(1);
  expect(controller.get({ studioUser: 'other' } as StudioRequest).ideas).toHaveLength(0);
  await send({ action: 'toggle', id });
  await expect(send({ action: 'run', id })).rejects.toThrow();
});
test('批量反馈按网址更新、合并计算、拒绝不合法数据', async () => {
  const a = { topic: 'AI', platform: 'X', views: 100, likes: 3, date: '2025-01-01', url: 'https://example.org/1' };
  const b = { ...a, topic: 'Vlog', likes: 5, url: 'https://example.org/2' };
  expect((await send({ action: 'feedback', rows: [a, b] })).review[0].topic).toBe('Vlog');
  const next = await send({ action: 'feedback', rows: [{ ...a, likes: 8 }] });
  expect(next.review[0]).toMatchObject({ topic: 'AI', rate: 0.08, count: 1 });
  await expect(send({ action: 'feedback', rows: [{ ...a, url: 'javascript:alert(1)' }] })).rejects.toThrow();
});

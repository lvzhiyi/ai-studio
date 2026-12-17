import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatCutMcpClient } from './chatcut-mcp.client';
import type { ExplainerPackSummary } from './explainer.types';

describe('ChatCutMcpClient (假 STDIO 启动器测试)', () => {
  const prevLauncher = process.env.CHATCUT_MCP_LAUNCHER;
  let dir: string;
  let launcherPath: string;
  let clipPath: string;
  let brollPath: string;
  let srtPath: string;
  let scriptPath: string;
  let promptPath: string;
  let coverPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chatcut-mcp-test-'));
    launcherPath = join(dir, 'fake-chatcut-mcp.cjs');
    clipPath = join(dir, '01_hook.mp4');
    brollPath = join(dir, '01_hook_broll.png');
    srtPath = join(dir, 'subtitles.srt');
    scriptPath = join(dir, 'script.md');
    promptPath = join(dir, 'chatcut_prompt.txt');
    coverPath = join(dir, 'cover_6_7.png');

    writeFileSync(clipPath, 'fake-mp4');
    writeFileSync(brollPath, 'fake-png');
    writeFileSync(srtPath, '1\n00:00:00,000 --> 00:00:02,000\n你好\n');
    writeFileSync(scriptPath, '# Script\n');
    writeFileSync(promptPath, 'Prompt text\n');
    writeFileSync(coverPath, 'fake-cover');

    const fakeMcpScript = `#!/usr/bin/env node
const readline = require('node:readline');
if (process.env.CHATCUT_MCP_CLIENT === 'ai-studio') {
  process.stderr.write('invalid CHATCUT_MCP_CLIENT\\n');
  process.exit(1);
}
let assetSeq = 0;
const pushedList = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'chatcut_desktop', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'get_active_project' }, { name: 'read_billing' }, { name: 'create_project' },
      { name: 'target_project' }, { name: 'edit_track' }, { name: 'push_asset' },
      { name: 'browse_assets' }, { name: 'edit_item' }, { name: 'manage_markers' }, { name: 'edit_captions' }
    ] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    let payload = {};
    if (name === 'get_active_project') payload = { projectId: null, surface: 'desktop' };
    else if (name === 'read_billing') payload = { availableCredits: 3, membership: null };
    else if (name === 'create_project') payload = { projectId: 'proj-fake-1', timelineId: 'tl-fake-1' };
    else if (name === 'target_project') payload = { projectId: args.projectId, timelineId: 'tl-fake-1', openWindow: true };
    else if (name === 'edit_track' && args.action === 'list') payload = { tracks: [{ id: 'V1', type: 'video', alias: 'V1' }] };
    else if (args.action === 'create' && name === 'edit_track') payload = { trackId: 'V2', type: 'video' };
    else if (name === 'push_asset') {
      const idx = ++assetSeq;
      const fullId = 'full-asset-' + idx;
      const filename = require('node:path').basename(args.filePath || '');
      pushedList.push({
        fullId,
        id: 'short-' + idx,
        folder: args.folder || 'Assets',
        filename,
        ...(filename === '01_hook.mp4' ? { duration: 2433000 } : {}),
      });
      // 模拟真实 ChatCut 不在顶层直出 assetId，验证 browse_assets 兜底与精准微秒帧数计算
      payload = { ok: true };
    }
    else if (name === 'browse_assets') {
      if (typeof args.limit === 'number' && args.limit > 100) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { isError: true, content: [{ type: 'text', text: 'limit must be <= 100' }] }
        }) + '\\n');
        return;
      }
      payload = { assets: pushedList, total: pushedList.length, catalogRevision: 'rev-1' };
    }
    else if (name === 'edit_item') {
      const adds = args.adds || [];
      if (!adds[0] || adds[0].assetId !== 'full-asset-1' || adds[0].durationFrames !== 72) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { isError: true, content: [{ type: 'text', text: 'unexpected adds[0]: ' + JSON.stringify(adds[0]) }] }
        }) + '\\n');
        return;
      }
      payload = { placed: adds.length };
    }
    else if (name === 'manage_markers') payload = { created: (args.markers || []).length };
    else if (name === 'edit_captions') payload = { ok: true };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload
      }
    }) + '\\n');
  }
});
`;
    writeFileSync(launcherPath, fakeMcpScript, 'utf8');
    chmodSync(launcherPath, 0o755);
    process.env.CHATCUT_MCP_LAUNCHER = launcherPath;
  });

  afterEach(() => {
    if (prevLauncher === undefined) delete process.env.CHATCUT_MCP_LAUNCHER;
    else process.env.CHATCUT_MCP_LAUNCHER = prevLauncher;
    rmSync(dir, { recursive: true, force: true });
  });

  test('能够探测就绪状态、创建工程铺轨加标记导入字幕并拉起窗口', async () => {
    const client = new ChatCutMcpClient();
    const status = await client.getStatus();
    expect(status.state).toBe('ready');
    expect(status.installed).toBe(true);
    expect(status.launcherExists).toBe(true);
    expect(status.toolCount).toBe(10);
    expect(status.availableCredits).toBe(3);

    const pack: ExplainerPackSummary = {
      packDir: dir,
      zipAsset: 'chatcut_pack.zip',
      arollAsset: 'aroll_merged.mp4',
      srtPath,
      scriptPath,
      promptPath,
      prompt: 'Prompt text',
      cover6x7Path: coverPath,
      totalDurationSec: 2.5,
      recordedCount: 1,
      segmentCount: 1,
      clips: [
        {
          index: 1,
          segId: 'hook',
          role: 'hook',
          label: '3 秒钩子',
          narration: '第一句话',
          visualType: 'talking_head',
          pipCamera: false,
          callout: '实测结论',
          cardTitle: '',
          cardMetric: '',
          cardItems: [],
          kind: 'video',
          relPath: 'clips/01_hook.mp4',
          absPath: clipPath,
          durationSec: 2.5,
          startSec: 0,
          endSec: 2.5,
          broll: {
            kind: 'image',
            fileName: '01_hook_broll.png',
            relPath: 'broll/01_hook_broll.png',
            absPath: brollPath,
          },
        },
      ],
      files: [],
    };

    const sent = await client.createAndPopulateProject({
      title: 'MCP 实测项目',
      topic: 'AI 剪辑联动',
      pack,
    });
    expect(sent).toEqual({
      chatcutProjectId: 'proj-fake-1',
      timelineId: 'tl-fake-1',
      importedCount: 5,
      placedClips: 2,
      markersAdded: 1,
      captionsImported: true,
      warnings: [],
    });

    const opened = await client.openProject('proj-fake-1');
    expect(opened).toEqual({ opened: true, projectId: 'proj-fake-1' });
  });

  test('16:9 模式自动创建 1920x1080 工程并装配 6 轨秋芝结构（含圆角更新、anchor ducking、SFX 与 16:9 封面）', async () => {
    const logPath = join(dir, 'mcp-calls.json');
    const agendaClip = join(dir, '02_agenda.mp4');
    const agendaMg = join(dir, '02_agenda_mg.mp4');
    const graphAudio = join(dir, '03_graph.wav');
    const graphMg = join(dir, '03_graph_mg.mp4');
    const walkClip = join(dir, '04_walk.mp4');
    const walkScreen = join(dir, '04_walk_screen.mp4');
    const navPng = join(dir, 'nav_ch1.png');
    const calloutPng = join(dir, 'callout_04.png');
    const sfxWav = join(dir, 'sfx_track.wav');
    const cover16x9 = join(dir, 'cover_16_9.png');
    const cover9x16 = join(dir, 'cover.png');
    const cover3x4 = join(dir, 'cover_3_4.png');

    for (const f of [
      agendaClip, agendaMg, graphAudio, graphMg, walkClip, walkScreen, navPng, calloutPng, sfxWav,
      cover16x9, cover9x16, cover3x4,
    ]) {
      writeFileSync(f, 'fake');
    }

    const script16x9 = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const calls = [];
let assetSeq = 0;
let trackVSeq = 1;
let trackASeq = 0;
const pushedList = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    calls.push({ name, args });
    fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(calls, null, 2));
    let payload = {};
    if (name === 'create_project') payload = { projectId: 'proj-16x9', timelineId: 'tl-16x9' };
    else if (name === 'edit_track' && args.action === 'list') payload = { tracks: [{ id: 'V1', type: 'video', alias: 'V1' }] };
    else if (name === 'edit_track' && args.action === 'create') {
      if (args.type === 'video') payload = { trackId: 'V' + (++trackVSeq), type: 'video' };
      else payload = { trackId: 'A' + (++trackASeq), type: 'audio' };
    }
    else if (name === 'edit_track' && args.action === 'update') payload = { ok: true };
    else if (name === 'push_asset') {
      const idx = ++assetSeq;
      const fullId = 'asset-' + idx;
      const filename = require('node:path').basename(args.filePath || '');
      pushedList.push({ fullId, folder: args.folder, filename, duration: 2999999 });
      payload = { fullId };
    }
    else if (name === 'browse_assets') {
      if (typeof args.limit === 'number' && args.limit > 100) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { isError: true, content: [{ type: 'text', text: 'limit must be <= 100' }] }
        }) + '\\n');
        return;
      }
      payload = { assets: pushedList, total: pushedList.length, catalogRevision: 'rev-16x9' };
    }
    else if (name === 'edit_item' && Array.isArray(args.adds)) {
      payload = { adds: args.adds.map((a, i) => ({ id: 'item-' + (i + 1), trackId: a.trackId, startFrame: a.startFrame })) };
    }
    else if (name === 'edit_item' && Array.isArray(args.updates)) {
      payload = { updated: args.updates.length };
    }
    else if (name === 'manage_markers') payload = { created: (args.markers || []).length };
    else if (name === 'edit_captions') payload = { ok: true };
    else if (name === 'target_project') payload = { ok: true };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
    }) + '\\n');
  }
});
`;
    writeFileSync(launcherPath, script16x9, 'utf8');
    chmodSync(launcherPath, 0o755);

    const client = new ChatCutMcpClient();
    const pack16x9: ExplainerPackSummary = {
      packDir: dir,
      presentationStyle: 'guided',
      zipAsset: 'chatcut_pack.zip',
      arollAsset: 'aroll_merged.mp4',
      aspectRatio: '16:9',
      canvasWidth: 1920,
      canvasHeight: 1080,
      sfxPath: sfxWav,
      cover6x7Path: coverPath,
      cover16x9Path: cover16x9,
      cover9x16Path: cover9x16,
      cover3x4Path: cover3x4,
      chapters: [
        { id: 'ch1', badge: '步骤 1', title: '看懂原理' },
        { id: 'ch2', badge: '步骤 2', title: '实操演示' },
      ],
      srtPath,
      scriptPath,
      promptPath,
      prompt: 'Prompt',
      totalDurationSec: 9,
      recordedCount: 3,
      segmentCount: 3,
      clips: [
        {
          index: 1,
          segId: 'agenda',
          role: 'value',
          chapterId: 'ch1',
          label: '今日收获',
          narration: '第一段',
          visualType: 'split_agenda',
          pipCamera: false,
          callout: '',
          cardTitle: '今日收获',
          cardMetric: '',
          cardItems: ['要点1'],
          kind: 'video',
          relPath: 'clips/02_agenda.mp4',
          absPath: agendaClip,
          mgAssetPath: agendaMg,
          navOverlayPath: navPng,
          calloutOverlayPath: null,
          screenFitPath: null,
          durationSec: 3,
          startSec: 0,
          endSec: 3,
          broll: null,
        },
        {
          index: 2,
          segId: 'graph',
          role: 'value',
          chapterId: 'ch1',
          label: '原理对比',
          narration: '第二段',
          visualType: 'knowledge_graph',
          pipCamera: false,
          callout: '',
          cardTitle: '图谱',
          cardMetric: '',
          cardItems: [],
          kind: 'audio',
          relPath: 'clips/03_graph.wav',
          absPath: graphAudio,
          mgAssetPath: graphMg,
          navOverlayPath: navPng,
          calloutOverlayPath: null,
          screenFitPath: null,
          durationSec: 3,
          startSec: 3,
          endSec: 6,
          broll: null,
        },
        {
          index: 3,
          segId: 'walk',
          role: 'demo',
          chapterId: 'ch2',
          label: '实操演示',
          narration: '第三段',
          visualType: 'screen_walkthrough',
          speechCues: [{ startSec: .8, endSec: 2.6, text: '点击这里', tone: 'action' }],
          pipCamera: true,
          callout: '点击这里',
          cardTitle: '',
          cardMetric: '',
          cardItems: [],
          kind: 'video',
          relPath: 'clips/04_walk.mp4',
          absPath: walkClip,
          mgAssetPath: null,
          navOverlayPath: navPng,
          calloutOverlayPath: calloutPng,
          screenFitPath: walkScreen,
          durationSec: 3,
          startSec: 6,
          endSec: 9,
          broll: null,
        },
      ],
      files: [],
    };

    const res = await client.createAndPopulateProject({
      title: '16:9 深度教程',
      topic: '秋芝风工作流',
      pack: pack16x9,
    });

    expect(res.chatcutProjectId).toBe('proj-16x9');
    expect(res.warnings).toEqual([]);
    expect(res.markersAdded).toBe(3);
    expect(res.captionsImported).toBe(true);

    const calls = JSON.parse(require('node:fs').readFileSync(logPath, 'utf8')) as Array<{
      name: string;
      args: Record<string, unknown>;
    }>;

    const createProj = calls.find((c) => c.name === 'create_project');
    expect(createProj?.args.compositionWidth).toBe(1920);
    expect(createProj?.args.compositionHeight).toBe(1080);
    const pushedVoices = calls.filter(c => c.name === 'push_asset' && c.args.folder === 'Assets/A-Roll');
    expect(pushedVoices).toHaveLength(3);
    expect(pushedVoices.every(c => c.args.skipTranscription === true)).toBe(true);

    // nav_ch1.png 去重只推送 1 次，四种画幅的定稿都进入封面素材库。
    const pushedCovers = calls.filter((c) => c.name === 'push_asset' && c.args.folder === 'Assets/Covers');
    expect(pushedCovers.map(c => c.args.filePath).sort()).toEqual([coverPath, cover16x9, cover9x16, cover3x4].sort());
    const pushedNavs = calls.filter((c) => c.name === 'push_asset' && String(c.args.filePath).endsWith('nav_ch1.png'));
    expect(pushedNavs).toHaveLength(1);

    // browse_assets 分页参数合规（limit <= 100）
    const browseCalls = calls.filter((c) => c.name === 'browse_assets');
    expect(browseCalls.length).toBeGreaterThanOrEqual(1);
    for (const c of browseCalls) {
      expect(Number(c.args.limit)).toBeLessThanOrEqual(100);
    }

    // edit_item adds 包含 V1, V2, V3, V4 (media: 'video'), A1 (拆分音轨 + 纯音频), A2
    const editAddsCall = calls.find((c) => c.name === 'edit_item' && Array.isArray(c.args.adds));
    const adds = (editAddsCall?.args.adds ?? []) as Array<Record<string, unknown>>;
    expect(adds.some((a) => a.trackId === 'V1')).toBe(true);
    expect(adds.find((a) => a.trackId === 'V2')).toMatchObject({ startFrame: 204, durationFrames: 66 });
    expect(adds.some((a) => a.trackId === 'V3')).toBe(true);
    expect(
      adds.some(
        (a) =>
          a.trackId === 'V4' && a.media === 'video' && a.left === 48 && a.top === 140 && a.width === 580 && a.height === 800,
      ),
    ).toBe(true);
    expect(
      adds.some(
        (a) =>
          a.trackId === 'V4' && a.media === 'video' && a.left === 28 && a.top === 872 && a.width === 180 && a.height === 180,
      ),
    ).toBe(true);
    expect(adds.some((a) => a.trackId === 'A1' && a.type === 'video' && a.media === 'audio' && a.startFrame === 0)).toBe(true);
    expect(adds.some((a) => a.trackId === 'A1' && a.type === 'audio' && a.startFrame === 90)).toBe(true);
    expect(adds.some((a) => a.trackId === 'A2' && a.type === 'audio' && a.startFrame === 0)).toBe(true);

    // edit_item updates 设置圆角：split_agenda 24，screen_walkthrough 90
    const editUpdatesCall = calls.find((c) => c.name === 'edit_item' && Array.isArray(c.args.updates));
    const updates = (editUpdatesCall?.args.updates ?? []) as Array<{ id: string; borderRadius: number }>;
    expect(updates.map((u) => u.borderRadius)).toEqual([24, 90]);

    // edit_track update 设置 A1 audioDucking anchor
    const duckingCall = calls.find((c) => c.name === 'edit_track' && c.args.action === 'update');
    expect(duckingCall?.args).toMatchObject({ trackId: 'A1', audioDucking: { role: 'anchor' } });
  });

  test('browse_assets 超过 100 条自动分页且 MG 比 A-Roll 短 1 帧时自动对齐以消除黑帧', async () => {
    const logPath = join(dir, 'mcp-calls-paginated.json');
    const arollAudio = join(dir, '01_intro.wav');
    const mgVideo = join(dir, '01_intro_mg.mp4');
    writeFileSync(arollAudio, 'fake');
    writeFileSync(mgVideo, 'fake');

    const fillerAssets = Array.from({ length: 118 }, (_, i) => ({
      fullId: `filler-${i}`,
      folder: 'Assets/Other',
      filename: `filler_${i}.png`,
    }));

    const scriptPaginated = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const calls = [];
let seq = 0;
const fillers = ${JSON.stringify(fillerAssets)};
const pushed = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    calls.push({ name, args });
    fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(calls, null, 2));
    let payload = {};
    if (name === 'create_project') payload = { projectId: 'proj-page', timelineId: 'tl-page' };
    else if (name === 'edit_track' && args.action === 'list') payload = { tracks: [{ id: 'V1', type: 'video', alias: 'V1' }] };
    else if (name === 'edit_track' && args.action === 'create') payload = { trackId: args.type === 'video' ? 'V' + (++seq) : 'A' + (++seq), type: args.type };
    else if (name === 'push_asset') {
      const filename = require('node:path').basename(args.filePath || '');
      const duration = filename.endsWith('.wav') ? 3000000 : 2967000;
      const fullId = 'real-' + filename;
      pushed.push({ fullId, folder: args.folder, filename, duration });
      payload = { fullId };
    } else if (name === 'browse_assets') {
      const all = [...fillers, ...pushed];
      const offset = Number(args.offset || 0);
      const limit = Number(args.limit || 100);
      payload = { assets: all.slice(offset, offset + limit), total: all.length, catalogRevision: 'rev-page' };
    } else if (name === 'edit_item') {
      payload = { adds: (args.adds || []).map((a, i) => ({ id: 'item-' + i, trackId: a.trackId, startFrame: a.startFrame })) };
    } else {
      payload = { ok: true };
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
    }) + '\\n');
  }
});
`;
    writeFileSync(launcherPath, scriptPaginated, 'utf8');
    chmodSync(launcherPath, 0o755);

    const client = new ChatCutMcpClient();
    const res = await client.createAndPopulateProject({
      title: '分页与防黑帧测试',
      topic: '分页测试',
      pack: {
        packDir: dir,
        zipAsset: 'chatcut_pack.zip',
        arollAsset: 'aroll_merged.mp4',
        aspectRatio: '16:9',
        canvasWidth: 1920,
        canvasHeight: 1080,
        cover6x7Path: null,
        srtPath,
        scriptPath,
        promptPath,
        prompt: 'Prompt',
        totalDurationSec: 3,
        recordedCount: 1,
        segmentCount: 1,
        clips: [
          {
            index: 1,
            segId: 'intro',
            role: 'demo',
            label: '开场',
            narration: '测试分页',
            visualType: 'knowledge_graph',
            pipCamera: false,
            callout: '',
            cardTitle: '测试',
            cardMetric: '',
            cardItems: [],
            kind: 'audio',
            relPath: 'clips/01_intro.wav',
            absPath: arollAudio,
            mgAssetPath: mgVideo,
            navOverlayPath: null,
            calloutOverlayPath: null,
            screenFitPath: null,
            durationSec: 3,
            startSec: 0,
            endSec: 3,
            broll: null,
          },
        ],
        files: [],
      },
    });

    expect(res.warnings).toEqual([]);
    expect(res.placedClips).toBe(2);

    const calls = JSON.parse(require('node:fs').readFileSync(logPath, 'utf8')) as Array<{
      name: string;
      args: Record<string, unknown>;
    }>;
    const browseCalls = calls.filter((c) => c.name === 'browse_assets');
    expect(browseCalls).toHaveLength(2);
    expect(browseCalls[0]?.args).toMatchObject({ limit: 100, offset: 0 });
    expect(browseCalls[1]?.args).toMatchObject({ limit: 100, offset: 100, expectedCatalogRevision: 'rev-page' });

    const editAddsCall = calls.find((c) => c.name === 'edit_item' && Array.isArray(c.args.adds));
    const adds = (editAddsCall?.args.adds ?? []) as Array<{ trackId: string; durationFrames: number }>;
    // A-Roll 3.000s (90f) vs MG 2.967s (89f) -> clamped uniformly to 89f across V1 and A1
    expect(adds.every((a) => a.durationFrames === 89)).toBe(true);
  });
});

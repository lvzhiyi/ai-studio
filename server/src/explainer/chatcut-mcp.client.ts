import { BadGatewayException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { ChatCutSendResult, ChatCutStatus, ExplainerPackSummary } from './explainer.types';

export interface ChatCutSyncInput {
  title: string;
  topic: string;
  pack: ExplainerPackSummary;
}

interface McpSession {
  listTools: () => Promise<Array<{ name: string }>>;
  callTool: (name: string, args: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function extractResultPayload(result: unknown): Record<string, unknown> {
  const res = asRecord(result) ?? {};
  const structured = asRecord(res.structuredContent);
  let textObj: Record<string, unknown> = {};
  if (Array.isArray(res.content)) {
    for (const item of res.content) {
      const rec = asRecord(item);
      if (rec?.type === 'text' && typeof rec.text === 'string') {
        const parsed = parseJsonSafe(rec.text);
        if (parsed) {
          textObj = parsed;
          break;
        }
      }
    }
  }
  return { ...textObj, ...structured };
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function extractAssetId(payload: Record<string, unknown>): string | undefined {
  const asset = asRecord(payload.asset);
  const assets = Array.isArray(payload.assets) ? asRecord(payload.assets[0]) : null;
  const imported = Array.isArray(payload.imported) ? asRecord(payload.imported[0]) : null;
  const results = Array.isArray(payload.results) ? asRecord(payload.results[0]) : null;
  const files = Array.isArray(payload.files) ? asRecord(payload.files[0]) : null;
  return firstString(
    payload.fullId,
    payload.assetId,
    payload.id,
    asset?.fullId,
    asset?.assetId,
    asset?.id,
    assets?.fullId,
    assets?.assetId,
    assets?.id,
    imported?.fullId,
    imported?.assetId,
    imported?.id,
    results?.fullId,
    results?.assetId,
    results?.id,
    files?.fullId,
    files?.assetId,
    files?.id,
  );
}

interface BrowsedAsset {
  id: string;
  folder: string;
  filename: string;
  durationUs?: number;
}

function extractBrowsedAssets(payload: Record<string, unknown>): BrowsedAsset[] {
  const raw = Array.isArray(payload.assets) ? payload.assets : Array.isArray(payload.items) ? payload.items : [];
  const out: BrowsedAsset[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = firstString(rec.fullId, rec.assetId, rec.id);
    const filename = firstString(rec.filename, rec.originalFilename, rec.name);
    if (!id || !filename) continue;
    const folder = firstString(rec.folder) ?? '';
    const durationUs = typeof rec.duration === 'number' && rec.duration > 0 ? rec.duration : undefined;
    out.push({ id, folder, filename, durationUs });
  }
  return out;
}

function computeSafeDurationFrames(durationUs: number | undefined, fallbackSec: number): number {
  if (durationUs && durationUs > 0) {
    // 帧边界转整微秒时可能被截断（如 16 帧记作 533333 µs），不能每段都丢一帧。
    return Math.max(1, Math.floor(((durationUs + 1) * 30) / 1_000_000));
  }
  // 留 2 帧安全余量，避免容器估算时长比解码器实测多出 1~2 帧触发超界拒绝
  return Math.max(1, Math.floor(fallbackSec * 30) - 2);
}

function extractTracks(payload: Record<string, unknown>): Array<{ id: string; type: string; alias?: string }> {
  const raw = Array.isArray(payload.tracks) ? payload.tracks : Array.isArray(payload.items) ? payload.items : [];
  const out: Array<{ id: string; type: string; alias?: string }> = [];
  for (const t of raw) {
    const rec = asRecord(t);
    if (!rec) continue;
    const id = firstString(rec.id, rec.trackId, rec.alias);
    const type = firstString(rec.type, rec.kind)?.toLowerCase() ?? '';
    const alias = firstString(rec.alias, rec.name);
    if (id) out.push({ id, type, alias });
  }
  return out;
}

interface AddedItemRef {
  id: string;
  trackId?: string;
  startFrame?: number;
  assetId?: string;
}

function extractAddedItems(payload: Record<string, unknown>): AddedItemRef[] {
  const raw =
    (Array.isArray(payload.adds) && payload.adds) ||
    (Array.isArray(payload.added) && payload.added) ||
    (Array.isArray(payload.items) && payload.items) ||
    (Array.isArray(payload.created) && payload.created) ||
    (Array.isArray(payload.results) && payload.results) ||
    [];
  const out: AddedItemRef[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) {
      out.push({ id: entry.trim() });
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) continue;
    const id = firstString(rec.id, rec.itemId);
    if (!id) continue;
    out.push({
      id,
      trackId: firstString(rec.trackId),
      startFrame: typeof rec.startFrame === 'number' ? rec.startFrame : undefined,
      assetId: firstString(rec.assetId),
    });
  }
  if (!out.length && Array.isArray(payload.itemIds)) {
    for (const entry of payload.itemIds) {
      if (typeof entry === 'string' && entry.trim()) out.push({ id: entry.trim() });
    }
  }
  return out;
}

interface PushedFileRef {
  folder: string;
  filename: string;
  pushedId?: string;
}

@Injectable()
export class ChatCutMcpClient {
  private readonly logger = new Logger(ChatCutMcpClient.name);

  resolveLauncherPath(): string {
    const override = process.env.CHATCUT_MCP_LAUNCHER?.trim();
    if (override) return override;
    if (process.platform === 'darwin') {
      return join(homedir(), 'Library', 'Application Support', 'ChatCut', 'chatcut-mcp');
    }
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
      return join(appData, 'ChatCut', 'chatcut-mcp.cmd');
    }
    const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    return join(xdgConfig, 'ChatCut', 'chatcut-mcp');
  }

  detectAppInstalled(): { installed: boolean; appVersion?: string } {
    if (process.env.CHATCUT_MCP_LAUNCHER?.trim()) {
      return { installed: existsSync(process.env.CHATCUT_MCP_LAUNCHER.trim()) };
    }
    if (process.platform === 'darwin') {
      const plistPaths = [
        '/Applications/ChatCut.app/Contents/Info.plist',
        join(homedir(), 'Applications', 'ChatCut.app', 'Contents/Info.plist'),
      ];
      for (const plist of plistPaths) {
        if (!existsSync(plist)) continue;
        try {
          const text = readFileSync(plist, 'utf8');
          const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text);
          return { installed: true, ...(m?.[1] ? { appVersion: m[1].trim() } : {}) };
        } catch {
          return { installed: true };
        }
      }
      return { installed: false };
    }
    return { installed: existsSync(this.resolveLauncherPath()) };
  }

  private async withSession<T>(fn: (session: McpSession) => Promise<T>, timeoutMs = 45_000): Promise<T> {
    const launcher = this.resolveLauncherPath();
    if (!existsSync(launcher)) {
      throw new ServiceUnavailableException('未找到 ChatCut Desktop MCP 启动器，请先安装并打开一次 ChatCut Desktop');
    }

    const env = { ...process.env };
    // 禁止传递非官方白名单的 CHATCUT_MCP_CLIENT，避免 chatcut-mcp 拒绝启动
    delete env.CHATCUT_MCP_CLIENT;

    const child = spawn(launcher, [], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let buffer = '';
    let nextId = 1;
    let settled = false;
    const pending = new Map<
      number,
      {
        resolve: (value: unknown) => void;
        reject: (reason: Error) => void;
        timer: NodeJS.Timeout;
      }
    >();

    const rejectAll = (err: Error) => {
      if (settled) return;
      settled = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const sendRpc = (method: string, params: Record<string, unknown>, reqTimeoutMs: number): Promise<unknown> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        if (child.killed || !child.stdin.writable) {
          reject(new Error('ChatCut MCP 进程通道不可用'));
          return;
        }
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`ChatCut MCP 调用超时（${method}）`));
        }, reqTimeoutMs);
        pending.set(id, { resolve, reject, timer });
        const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        child.stdin.write(line, 'utf8', (err) => {
          if (err) {
            clearTimeout(timer);
            pending.delete(id);
            reject(err);
          }
        });
      });
    };

    child.stdout.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString('utf8');
      let nlIdx = buffer.indexOf('\n');
      while (nlIdx >= 0) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (line) {
          const msg = parseJsonSafe(line);
          const id = typeof msg?.id === 'number' ? msg.id : null;
          if (msg && id !== null && pending.has(id)) {
            const wait = pending.get(id)!;
            pending.delete(id);
            clearTimeout(wait.timer);
            const rpcErr = asRecord(msg.error);
            if (rpcErr) {
              const code = rpcErr.code !== undefined ? String(rpcErr.code) : 'unknown';
              wait.reject(new Error(`ChatCut MCP 返回错误（code=${code}）`));
            } else {
              wait.resolve(msg.result);
            }
          }
        }
        nlIdx = buffer.indexOf('\n');
      }
    });

    child.stderr.on('data', () => {
      // 不向日志输出原始 stderr 内容，防止泄露上下文
    });

    child.on('error', (err) => {
      rejectAll(new Error(`无法启动 ChatCut MCP 启动器：${err.message}`));
    });

    child.on('exit', (code) => {
      rejectAll(new Error(`ChatCut MCP 连接已关闭（exit=${code ?? 'null'}）`));
    });

    try {
      await sendRpc(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'ai-studio', version: '1.0.0' },
        },
        Math.min(12_000, timeoutMs),
      );
      if (child.stdin.writable) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      }

      const session: McpSession = {
        listTools: async () => {
          const res = asRecord(await sendRpc('tools/list', {}, Math.min(12_000, timeoutMs)));
          const tools = Array.isArray(res?.tools) ? res.tools : [];
          return tools
            .map((t) => asRecord(t))
            .filter((t): t is Record<string, unknown> => Boolean(t && typeof t.name === 'string'))
            .map((t) => ({ name: String(t.name) }));
        },
        callTool: async (name, args, callTimeoutMs = timeoutMs) => {
          const raw = asRecord(
            await sendRpc('tools/call', { name, arguments: args }, callTimeoutMs),
          );
          if (raw?.isError === true) {
            this.logger.warn(`ChatCut MCP 工具执行失败：${name}`);
            throw new BadGatewayException(`ChatCut 工具 ${name} 调用失败，请确认 ChatCut Desktop 已运行并登录`);
          }
          return extractResultPayload(raw);
        },
      };

      return await fn(session);
    } finally {
      settled = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
      }
      pending.clear();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    }
  }

  async getStatus(): Promise<ChatCutStatus> {
    const app = this.detectAppInstalled();
    const launcher = this.resolveLauncherPath();
    const launcherExists = existsSync(launcher);

    if (!app.installed) {
      return {
        state: 'not_installed',
        installed: false,
        launcherExists,
        message: '本机尚未安装 ChatCut Desktop，可先使用下方“导出素材包（ZIP）”。',
      };
    }

    if (!launcherExists) {
      return {
        state: 'not_initialized',
        installed: true,
        launcherExists: false,
        ...(app.appVersion && { appVersion: app.appVersion }),
        message: '已安装 ChatCut Desktop，请先打开一次应用以初始化本地 MCP 服务。',
      };
    }

    try {
      return await this.withSession(async (session) => {
        const tools = await session.listTools();
        const active = await session.callTool('get_active_project', {}, 8_000).catch(() => ({}));
        const billing = await session.callTool('read_billing', {}, 8_000).catch(() => null);

        const activeRec = asRecord(active) ?? {};
        const activeProjectId = typeof activeRec.projectId === 'string' ? activeRec.projectId : null;
        const signedInFlag = activeRec.signedIn;
        const credits =
          billing && typeof billing.availableCredits === 'number' ? billing.availableCredits : null;

        if (signedInFlag === false) {
          return {
            state: 'signed_out' as const,
            installed: true,
            launcherExists: true,
            ...(app.appVersion && { appVersion: app.appVersion }),
            activeProjectId,
            availableCredits: credits,
            toolCount: tools.length,
            message: 'ChatCut Desktop 已启动但尚未登录，请在 ChatCut 窗口登录后重试。',
          };
        }

        return {
          state: 'ready' as const,
          installed: true,
          launcherExists: true,
          ...(app.appVersion && { appVersion: app.appVersion }),
          activeProjectId,
          availableCredits: credits,
          toolCount: tools.length,
          message: `ChatCut Desktop 已就绪（${tools.length} 个工具可用）。`,
        };
      }, 15_000);
    } catch {
      return {
        state: 'not_running',
        installed: true,
        launcherExists: true,
        ...(app.appVersion && { appVersion: app.appVersion }),
        message: 'ChatCut Desktop 尚未运行或本地 MCP 未响应，请先打开 ChatCut Desktop。',
      };
    }
  }

  async createAndPopulateProject(input: ChatCutSyncInput): Promise<ChatCutSendResult> {
    return this.withSession(async (session) => {
      const warnings: string[] = [];
      const is16x9 = input.pack.aspectRatio === '16:9';
      const canvasWidth = input.pack.canvasWidth ?? (is16x9 ? 1920 : 1080);
      const canvasHeight = input.pack.canvasHeight ?? (is16x9 ? 1080 : 1920);

      const created = await session.callTool(
        'create_project',
        {
          name: `口播｜${input.title}`.slice(0, 80),
          description: input.topic.slice(0, 240),
          compositionWidth: canvasWidth,
          compositionHeight: canvasHeight,
          openWindow: true,
        },
        20_000,
      );

      const chatcutProjectId = firstString(created.projectId, created.id);
      if (!chatcutProjectId) {
        throw new BadGatewayException('ChatCut 创建工程成功但未返回 projectId');
      }

      let timelineId = firstString(created.timelineId, created.activeTimelineId);
      if (!timelineId) {
        const targeted = await session.callTool('target_project', {
          projectId: chatcutProjectId,
          openWindow: true,
        });
        timelineId = firstString(targeted.timelineId, targeted.activeTimelineId);
      }

      const trackListRes = await session.callTool('edit_track', {
        action: 'list',
        projectId: chatcutProjectId,
        ...(timelineId && { timelineId }),
      });
      const existingTracks = extractTracks(trackListRes);
      const existingVideoTracks = existingTracks.filter((t) => t.type === 'video' || /^V\d+$/.test(t.alias ?? ''));
      const existingAudioTracks = existingTracks.filter((t) => t.type === 'audio' || /^A\d+$/.test(t.alias ?? ''));

      const ensureTrack = async (
        type: 'video' | 'audio',
        index: number,
        name: string,
        fallbackId: string,
      ): Promise<string> => {
        const pool = type === 'video' ? existingVideoTracks : existingAudioTracks;
        if (pool[index]?.id) return pool[index].id;
        const createdTrack = await session.callTool('edit_track', {
          action: 'create',
          type,
          name,
          projectId: chatcutProjectId,
          ...(timelineId && { timelineId }),
        });
        const tracksAfter = extractTracks(createdTrack);
        return (
          firstString(createdTrack.trackId, createdTrack.id, tracksAfter[tracksAfter.length - 1]?.id) ?? fallbackId
        );
      };

      let v1TrackId: string;
      let v2TrackId: string | undefined;
      let v3TrackId: string | undefined;
      let v4TrackId: string | undefined;
      let a1TrackId: string | undefined;
      let a2TrackId: string | undefined;

      if (is16x9) {
        v1TrackId = await ensureTrack('video', 0, '主画面', 'V1');
        v2TrackId = await ensureTrack('video', 1, '标注叠加', 'V2');
        v3TrackId = await ensureTrack('video', 2, '章节导航', 'V3');
        v4TrackId = await ensureTrack('video', 3, '人像层', 'V4');
        a1TrackId = await ensureTrack('audio', 0, '人声', 'A1');
        a2TrackId = await ensureTrack('audio', 1, '卡点音效', 'A2');
      } else {
        v1TrackId = await ensureTrack('video', 0, 'A-Roll', 'V1');
        const hasBroll = input.pack.clips.some((c) => Boolean(c.broll?.absPath));
        if (hasBroll) {
          v2TrackId = await ensureTrack('video', 1, 'B-Roll', 'V2');
        }
        const hasAudioOnly = input.pack.clips.some((c) => c.kind === 'audio');
        if (hasAudioOnly) {
          a1TrackId = await ensureTrack('audio', 0, 'Voiceover', 'A1');
        }
      }

      let importedCount = 0;
      const pushedByPath = new Map<string, PushedFileRef>();
      const pushUniqueAsset = async (
        filePath: string,
        folder: string,
        skipTranscription: boolean,
        fileNameOverride?: string,
      ): Promise<PushedFileRef> => {
        const key = `${folder}::${filePath}`;
        const cached = pushedByPath.get(key);
        if (cached) return cached;
        const res = await session.callTool(
          'push_asset',
          {
            projectId: chatcutProjectId,
            filePath,
            folder,
            skipTranscription,
          },
          30_000,
        );
        const pushedId = extractAssetId(res);
        const ref: PushedFileRef = {
          folder,
          filename: fileNameOverride || basename(filePath),
          ...(pushedId && { pushedId }),
        };
        pushedByPath.set(key, ref);
        importedCount += 1;
        return ref;
      };

      const pushedAroll = new Map<string, PushedFileRef>();
      const pushedBroll = new Map<string, PushedFileRef>();
      const pushedMg = new Map<string, PushedFileRef>();
      const pushedScreenFit = new Map<string, PushedFileRef>();
      const pushedCalloutOverlay = new Map<string, PushedFileRef>();
      const pushedNavOverlay = new Map<string, PushedFileRef>();

      for (const clip of input.pack.clips) {
        if (clip.absPath && clip.kind !== 'none') {
          // 讲解模式直接导入同一时间轴上的 SRT，不额外提交云端转写。
          pushedAroll.set(clip.segId, await pushUniqueAsset(
            clip.absPath, 'Assets/A-Roll', input.pack.presentationStyle === 'guided',
          ));
        }

        if (is16x9) {
          if (clip.mgAssetPath && existsSync(clip.mgAssetPath)) {
            pushedMg.set(clip.segId, await pushUniqueAsset(clip.mgAssetPath, 'Assets/MG', true));
          }
          if (clip.screenFitPath && existsSync(clip.screenFitPath)) {
            pushedScreenFit.set(clip.segId, await pushUniqueAsset(clip.screenFitPath, 'Assets/Screen', true));
          }
          if (clip.calloutOverlayPath && existsSync(clip.calloutOverlayPath)) {
            pushedCalloutOverlay.set(
              clip.segId,
              await pushUniqueAsset(clip.calloutOverlayPath, 'Assets/Overlays', true),
            );
          }
          if (clip.navOverlayPath && existsSync(clip.navOverlayPath)) {
            pushedNavOverlay.set(clip.segId, await pushUniqueAsset(clip.navOverlayPath, 'Assets/Overlays', true));
          }
        }

        if (clip.broll?.absPath && (!is16x9 || (!clip.mgAssetPath && !clip.screenFitPath))) {
          pushedBroll.set(
            clip.segId,
            await pushUniqueAsset(clip.broll.absPath, 'Assets/B-Roll', true, clip.broll.fileName),
          );
        }
      }

      let pushedSfx: PushedFileRef | undefined;
      if (is16x9 && input.pack.sfxPath && existsSync(input.pack.sfxPath)) {
        pushedSfx = await pushUniqueAsset(input.pack.sfxPath, 'Assets/SFX', true);
      }

      // 通过 browse_assets 分页获取 ChatCut 实际登记的 fullId 与微秒精确时长（limit 最大 100），避免超限或铺轨缺 ID
      const browsedAssets: BrowsedAsset[] = [];
      try {
        let offset = 0;
        let expectedCatalogRevision: string | undefined;
        while (offset < 1000) {
          const pageRes = await session.callTool('browse_assets', {
            projectId: chatcutProjectId,
            recursive: true,
            limit: 100,
            offset,
            ...(expectedCatalogRevision && { expectedCatalogRevision }),
          });
          if (!expectedCatalogRevision && typeof pageRes.catalogRevision === 'string' && pageRes.catalogRevision.trim()) {
            expectedCatalogRevision = pageRes.catalogRevision.trim();
          }
          const pageItems = extractBrowsedAssets(pageRes);
          browsedAssets.push(...pageItems);
          const rawTotal = typeof pageRes.total === 'number' ? pageRes.total : undefined;
          const hasMore = rawTotal !== undefined ? offset + pageItems.length < rawTotal : pageItems.length === 100;
          if (!hasMore || pageItems.length === 0) break;
          offset += pageItems.length;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`ChatCut browse_assets 查询失败: ${msg}`);
        warnings.push(`资产目录读取失败，已按推送返回值回退（${msg}）`);
      }
      const findBrowsed = (ref: PushedFileRef): BrowsedAsset | undefined => {
        if (ref.pushedId) {
          const byId = browsedAssets.find((a) => a.id === ref.pushedId || a.id.startsWith(ref.pushedId!));
          if (byId) return byId;
        }
        return (
          browsedAssets.find((a) => a.folder === ref.folder && a.filename === ref.filename) ??
          browsedAssets.find((a) => a.filename === ref.filename)
        );
      };

      const chapterMap = new Map((input.pack.chapters ?? []).map((ch) => [ch.id, ch]));
      const seenChapters = new Set<string>();

      let cursorFrame = 0;
      const adds: Array<Record<string, unknown>> = [];
      const pendingBorderUpdates: Array<{
        addIndex: number;
        trackId: string;
        startFrame: number;
        borderRadius: number;
      }> = [];
      const markers: Array<{ startFrame: number; durationFrames: number; note: string }> = [];
      let hasA1Clips = false;

      for (const clip of input.pack.clips) {
        const pushedA = pushedAroll.get(clip.segId);
        const pushedM = pushedMg.get(clip.segId);
        const pushedS = pushedScreenFit.get(clip.segId);

        if (!is16x9 && !pushedA) continue;
        if (is16x9 && !pushedA && !pushedM && !pushedS) continue;

        const arollMeta = pushedA ? findBrowsed(pushedA) : undefined;
        const arollAssetId = arollMeta?.id ?? pushedA?.pushedId;
        const mgMeta = pushedM ? findBrowsed(pushedM) : undefined;
        const mgAssetId = mgMeta?.id ?? pushedM?.pushedId;
        const screenMeta = pushedS ? findBrowsed(pushedS) : undefined;
        const screenAssetId = screenMeta?.id ?? pushedS?.pushedId;

        const arollFrames = computeSafeDurationFrames(
          arollMeta?.durationUs ?? mgMeta?.durationUs ?? screenMeta?.durationUs,
          clip.durationSec || 1.5,
        );
        let durationFrames = arollFrames;
        if (is16x9) {
          const primaryVisualUs = mgAssetId ? mgMeta?.durationUs : screenAssetId ? screenMeta?.durationUs : undefined;
          if (primaryVisualUs && primaryVisualUs > 0) {
            durationFrames = Math.min(arollFrames, computeSafeDurationFrames(primaryVisualUs, clip.durationSec || 1.5));
          }
        }
        const startFrame = cursorFrame;
        cursorFrame += durationFrames;

        if (!is16x9) {
          if (arollAssetId) {
            if (clip.kind === 'video') {
              adds.push({
                type: 'video',
                assetId: arollAssetId,
                trackId: v1TrackId,
                startFrame,
                durationFrames,
                fit: 'cover',
              });
            } else {
              hasA1Clips = true;
              adds.push({
                type: 'audio',
                assetId: arollAssetId,
                trackId: a1TrackId ?? 'A1',
                startFrame,
                durationFrames,
              });
            }
          } else {
            warnings.push(`第 ${clip.index} 段口播素材未能自动识别 assetId，请在 Assets/A-Roll 查看`);
          }

          const pushedB = pushedBroll.get(clip.segId);
          if (clip.broll && pushedB) {
            const brollMeta = findBrowsed(pushedB);
            const brollAssetId = brollMeta?.id ?? pushedB.pushedId;
            const brollDurFrames =
              clip.broll.kind === 'video'
                ? Math.min(durationFrames, computeSafeDurationFrames(brollMeta?.durationUs, clip.durationSec))
                : durationFrames;
            if (brollAssetId) {
              adds.push({
                type: clip.broll.kind === 'video' ? 'video' : 'image',
                assetId: brollAssetId,
                trackId: v2TrackId ?? 'V2',
                startFrame,
                durationFrames: brollDurFrames,
                fit: clip.broll.kind === 'video' ? 'cover' : 'contain',
              });
            } else {
              warnings.push(`第 ${clip.index} 段 B-roll 未能自动铺轨，可在 Assets/B-Roll 手动拖入`);
            }
          }
        } else {
          // 16:9 6 轨秋芝结构：V1 主画面 -> V2 标注 -> V3 导航 -> V4 圆形/分屏人像 -> A1 人声 -> A2 卡点音效
          let arollPlacedOnVideo = false;
          if (mgAssetId) {
            const mgDur = Math.min(
              durationFrames,
              computeSafeDurationFrames(mgMeta?.durationUs, clip.durationSec || 1.5),
            );
            adds.push({
              type: 'video',
              assetId: mgAssetId,
              trackId: v1TrackId,
              startFrame,
              durationFrames: mgDur,
              fit: 'cover',
            });
          } else if (screenAssetId) {
            const scrDur = Math.min(
              durationFrames,
              computeSafeDurationFrames(screenMeta?.durationUs, clip.durationSec || 1.5),
            );
            adds.push({
              type: 'video',
              assetId: screenAssetId,
              trackId: v1TrackId,
              startFrame,
              durationFrames: scrDur,
              fit: 'cover',
            });
          } else if (clip.kind === 'video' && arollAssetId) {
            adds.push({
              type: 'video',
              assetId: arollAssetId,
              trackId: v1TrackId,
              startFrame,
              durationFrames,
              fit: 'cover',
            });
            arollPlacedOnVideo = true;
          } else {
            const pushedB = pushedBroll.get(clip.segId);
            if (clip.broll && pushedB) {
              const brollMeta = findBrowsed(pushedB);
              const brollAssetId = brollMeta?.id ?? pushedB.pushedId;
              if (brollAssetId) {
                adds.push({
                  type: clip.broll.kind === 'video' ? 'video' : 'image',
                  assetId: brollAssetId,
                  trackId: v1TrackId,
                  startFrame,
                  durationFrames:
                    clip.broll.kind === 'video'
                      ? Math.min(durationFrames, computeSafeDurationFrames(brollMeta?.durationUs, clip.durationSec))
                      : durationFrames,
                  fit: clip.broll.kind === 'video' ? 'cover' : 'contain',
                });
              }
            }
          }

          // V2 标注叠加层
          const pushedCallout = pushedCalloutOverlay.get(clip.segId);
          if (pushedCallout && v2TrackId) {
            const calloutId = findBrowsed(pushedCallout)?.id ?? pushedCallout.pushedId;
            if (calloutId) {
              // 与本地预览相同，讲到操作时再出现标注，保留到结果展示结束。
              const action = clip.speechCues?.find(cue => cue.tone === 'action');
              const offset = Math.max(0, Math.min(durationFrames - 1, Math.round((action?.startSec ?? 0) * 30)));
              adds.push({
                type: 'image',
                assetId: calloutId,
                trackId: v2TrackId,
                startFrame: startFrame + offset,
                durationFrames: durationFrames - offset,
                fit: 'contain',
                left: 0,
                top: 0,
                width: canvasWidth,
                height: canvasHeight,
              });
            }
          }

          // V3 左侧知识解锁导航栏
          const pushedNav = pushedNavOverlay.get(clip.segId);
          if (pushedNav && v3TrackId) {
            const navId = findBrowsed(pushedNav)?.id ?? pushedNav.pushedId;
            if (navId) {
              adds.push({
                type: 'image',
                assetId: navId,
                trackId: v3TrackId,
                startFrame,
                durationFrames,
                fit: 'contain',
                left: 0,
                top: 0,
                width: canvasWidth,
                height: canvasHeight,
              });
            }
          }

          // V4 圆形/分屏人像层（视频流与人声音轨显式拆分，避免生成未设闪避锚点的游离音轨）
          let v4VideoPlaced = false;
          if (clip.kind === 'video' && arollAssetId && v4TrackId && !arollPlacedOnVideo &&
              (input.pack.presentationStyle !== 'guided' || clip.pipCamera || clip.visualType === 'split_agenda')) {
            if (
              clip.visualType === 'knowledge_graph' ||
              clip.visualType === 'screen_walkthrough' ||
              clip.visualType === 'screen_demo' ||
              clip.visualType === 'concept_visual'
            ) {
              const addIndex = adds.length;
              adds.push({
                type: 'video',
                media: 'video',
                assetId: arollAssetId,
                trackId: v4TrackId,
                startFrame,
                durationFrames,
                fit: 'cover',
                left: 28,
                top: 872,
                width: 180,
                height: 180,
              });
              pendingBorderUpdates.push({
                addIndex,
                trackId: v4TrackId,
                startFrame,
                borderRadius: 90,
              });
              arollPlacedOnVideo = true;
              v4VideoPlaced = true;
            } else if (clip.visualType === 'split_agenda') {
              const addIndex = adds.length;
              adds.push({
                type: 'video',
                media: 'video',
                assetId: arollAssetId,
                trackId: v4TrackId,
                startFrame,
                durationFrames,
                fit: 'cover',
                left: 48,
                top: 140,
                width: 580,
                height: 800,
              });
              pendingBorderUpdates.push({
                addIndex,
                trackId: v4TrackId,
                startFrame,
                borderRadius: 24,
              });
              arollPlacedOnVideo = true;
              v4VideoPlaced = true;
            }
          }

          // A1 人声
          if (pushedA) {
            if (arollAssetId) {
              if (v4VideoPlaced) {
                hasA1Clips = true;
                adds.push({
                  type: 'video',
                  media: 'audio',
                  assetId: arollAssetId,
                  trackId: a1TrackId ?? 'A1',
                  startFrame,
                  durationFrames,
                });
              } else if (clip.kind === 'audio' || !arollPlacedOnVideo) {
                hasA1Clips = true;
                adds.push({
                  type: clip.kind === 'video' ? 'video' : 'audio',
                  ...(clip.kind === 'video' && { media: 'audio' }),
                  assetId: arollAssetId,
                  trackId: a1TrackId ?? 'A1',
                  startFrame,
                  durationFrames,
                });
              }
            } else {
              warnings.push(`第 ${clip.index} 段口播素材未能自动识别 assetId，请在 Assets/A-Roll 查看`);
            }
          }
        }

        const chapter = clip.chapterId ? chapterMap.get(clip.chapterId) : undefined;
        let headLabel = `#${clip.index} ${clip.label}`;
        if (chapter) {
          if (!seenChapters.has(chapter.id)) {
            seenChapters.add(chapter.id);
            headLabel = `[${chapter.badge} ${chapter.title}] ${headLabel}`;
          } else {
            headLabel = `[${chapter.badge}] ${headLabel}`;
          }
        }
        const noteParts = [headLabel];
        if (clip.callout) noteParts.push(clip.callout);
        markers.push({
          startFrame,
          durationFrames,
          note: noteParts.join('｜').slice(0, 80),
        });
      }

      // A2 卡点音效
      if (is16x9 && pushedSfx && a2TrackId && cursorFrame > 0) {
        const sfxMeta = findBrowsed(pushedSfx);
        const sfxAssetId = sfxMeta?.id ?? pushedSfx.pushedId;
        if (sfxAssetId) {
          const sfxDurFrames = sfxMeta?.durationUs
            ? Math.min(cursorFrame, computeSafeDurationFrames(sfxMeta.durationUs, input.pack.totalDurationSec))
            : cursorFrame;
          adds.push({
            type: 'audio',
            assetId: sfxAssetId,
            trackId: a2TrackId,
            startFrame: 0,
            durationFrames: sfxDurFrames,
          });
        } else {
          warnings.push('卡点音效未能自动铺入 A2，可在 Assets/SFX 手动拖入');
        }
      }

      let placedClips = 0;
      if (adds.length > 0) {
        try {
          const editRes = await session.callTool(
            'edit_item',
            {
              projectId: chatcutProjectId,
              ...(timelineId && { timelineId }),
              adds,
            },
            25_000,
          );
          placedClips = adds.length;

          if (pendingBorderUpdates.length > 0) {
            const addedItems = extractAddedItems(editRes);
            const borderUpdates: Array<{ id: string; borderRadius: number }> = [];
            for (const pending of pendingBorderUpdates) {
              const byPos = addedItems.length === adds.length ? addedItems[pending.addIndex] : undefined;
              const byMatch =
                byPos ??
                addedItems.find(
                  (item) => item.trackId === pending.trackId && item.startFrame === pending.startFrame,
                );
              if (byMatch?.id) {
                borderUpdates.push({ id: byMatch.id, borderRadius: pending.borderRadius });
              }
            }
            if (borderUpdates.length > 0) {
              await session
                .callTool('edit_item', {
                  projectId: chatcutProjectId,
                  ...(timelineId && { timelineId }),
                  updates: borderUpdates,
                })
                .catch(() => {
                  warnings.push('人像层圆角属性未能自动写入，可在右侧面板手动调整圆角');
                });
            }
          }
        } catch {
          this.logger.warn('ChatCut 未能确认时间线写入');
          warnings.push('自动铺轨未完成，素材已保存在 ChatCut 媒体池。');
        }
      }

      if (a1TrackId && (is16x9 || hasA1Clips)) {
        await session
          .callTool('edit_track', {
            action: 'update',
            projectId: chatcutProjectId,
            ...(timelineId && { timelineId }),
            trackId: a1TrackId,
            audioDucking: { role: 'anchor' },
          })
          .catch(() => undefined);
      }

      let markersAdded = 0;
      if (markers.length > 0) {
        try {
          await session.callTool('manage_markers', {
            action: 'batch_create',
            projectId: chatcutProjectId,
            ...(timelineId && { timelineId }),
            markers,
          });
          markersAdded = markers.length;
        } catch {
          warnings.push('时间轴分段标记未能自动写入，不影响剪辑与后续加字幕');
        }
      }

      let captionsImported = false;
      if (input.pack.srtPath && existsSync(input.pack.srtPath)) {
        const srtRaw = readFileSync(input.pack.srtPath, 'utf8').trim();
        if (srtRaw) {
          try {
            await session.callTool('edit_captions', {
              action: 'import_subtitles',
              projectId: chatcutProjectId,
              ...(timelineId && { timelineId }),
              subtitleContent: `@${input.pack.srtPath}`,
              json: JSON.stringify({ format: 'srt' }),
            });
            captionsImported = true;
          } catch {
            try {
              await session.callTool('edit_captions', {
                action: 'import_subtitles',
                projectId: chatcutProjectId,
                ...(timelineId && { timelineId }),
                subtitleContent: srtRaw,
                json: JSON.stringify({ format: 'srt' }),
              });
              captionsImported = true;
            } catch {
              warnings.push('SRT 字幕导入未自动完成，请在 ChatCut 内一键识别人声生成字幕');
            }
          }
        }
      }

      // 最佳努力导入脚本、提示词和封面到资产库，方便在 ChatCut 窗口查看
      for (const extra of [
        { path: input.pack.scriptPath, folder: 'Assets/Script' },
        { path: input.pack.promptPath, folder: 'Assets/Script' },
        { path: input.pack.cover6x7Path, folder: 'Assets/Covers' },
        { path: input.pack.cover16x9Path, folder: 'Assets/Covers' },
        { path: input.pack.cover9x16Path, folder: 'Assets/Covers' },
        { path: input.pack.cover3x4Path, folder: 'Assets/Covers' },
      ]) {
        if (!extra.path || !existsSync(extra.path)) continue;
        try {
          await session.callTool('push_asset', {
            projectId: chatcutProjectId,
            filePath: extra.path,
            folder: extra.folder,
            skipTranscription: true,
          });
          importedCount += 1;
        } catch {
          warnings.push('部分辅助文档/封面未自动写入资产库，可在导出的素材包目录查看');
        }
      }

      await session
        .callTool('target_project', {
          projectId: chatcutProjectId,
          openWindow: true,
        })
        .catch(() => undefined);

      return {
        chatcutProjectId,
        ...(timelineId && { timelineId }),
        importedCount,
        placedClips,
        markersAdded,
        captionsImported,
        warnings,
      };
    }, 90_000);
  }

  async openProject(chatcutProjectId: string): Promise<{ opened: boolean; projectId: string }> {
    return this.withSession(async (session) => {
      await session.callTool(
        'target_project',
        {
          projectId: chatcutProjectId,
          openWindow: true,
        },
        15_000,
      );
      return { opened: true, projectId: chatcutProjectId };
    }, 20_000);
  }
}

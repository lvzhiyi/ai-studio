import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { managedMode } from '../auth/session';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import type { ExplainerProject, ExplainerSegment, SynthesizeVoiceResult } from './explainer.types';
import { planAutoShots, type FlowAutoPlannedShot } from './flow-auto-plan';
import { FlowBrowser } from './flow-browser';
import { hasReadyClonedVoiceForFlow } from './flow-studio';
import { assertLongFormScript } from './long-form';

export type FlowAutoState = 'idle' | 'running' | 'paused' | 'completed' | 'failed';

export interface FlowAutoStatus {
  state: FlowAutoState;
  stage: string;
  message: string;
  completed: number;
  total: number;
  submitted: number;
  current?: string;
  projectUrl?: string;
  referenceName?: string;
  maxShots?: number;
}

export interface FlowAutoStartInput {
  projectUrl: string;
  referenceName: string;
  maxShots: number;
}

interface FlowAutoPendingEntry {
  key: string;
  projectUrl: string;
  referenceName: string;
}

interface FlowAutoPersistedRecord extends FlowAutoStatus {
  version: 1;
  longForm?: true;
  pending: FlowAutoPendingEntry[];
  updatedAt: string;
}

type BrowserRunLock = {
  kind: 'run';
  owner: string;
  projectId: string;
  controller: AbortController;
  record: FlowAutoPersistedRecord;
  done: Promise<void>;
};

type BrowserOpenLock = {
  kind: 'open';
  owner: string;
  projectId?: string;
};

type BrowserLockHolder = BrowserRunLock | BrowserOpenLock;

class FlowAutoGuardError extends Error {
  constructor(
    readonly kind: 'paused' | 'limit_reached' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'FlowAutoGuardError';
  }
}

const SAFE_OWNER_RE = /^(local|[a-f0-9]{64})$/;
const SAFE_PROJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_SHOT_KEY_RE = /^[0-9a-f]{20}$/;
const CONTROL_OR_NEWLINE_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;
const FLOW_NEW_PATH_RE =
  /^\/project\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/?$/;
const FLOW_LEGACY_PATH_RE =
  /^\/fx\/(?:[a-zA-Z]{2}(?:-[a-zA-Z]{2,4})?\/)?tools\/flow\/project\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/?$/;
const START_ALLOWED_KEYS = new Set(['projectUrl', 'referenceName', 'maxShots']);
const URL_FORMAT_ERROR =
  'Google Flow 项目网址格式不正确，请填写 https://flow.google.com/project/<uuid>（同时兼容 https://labs.google/fx/[<lang>/]tools/flow/project/<uuid> 严格格式，不含端口、账号密码、查询参数或后缀）';

const SENSITIVE_TEXT_RE =
  /(?:cookie|set-cookie|authorization|bearer\s+\S+|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|password|passwd|secret|sapisid|__secure-)/i;
const STACK_OR_PATH_RE =
  /(?:\bat\s+\S+\s*\(|\/Users\/|\/home\/|\/var\/|\/tmp\/|\/etc\/|\/private\/|[A-Za-z]:\\|file:\/\/|\.(?:ts|js|mjs|cjs):\d+)/i;
const URL_WITH_QUERY_OR_AUTH_RE = /https?:\/\/[^\s]*[?@]/i;
const CJK_RE = /[\u4e00-\u9fff]/;

export function scopedFlowCacheHash(projectUrl: string, referenceName: string, shotKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ v: 1, projectUrl, referenceName, key: shotKey }))
    .digest('hex')
    .slice(0, 32);
}

export function validateFlowProjectUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }
  if (
    CONTROL_OR_NEWLINE_RE.test(raw) ||
    /[\s\\?#@%]/.test(trimmed) ||
    trimmed.includes('..')
  ) {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }

  const rawMatch = /^https:\/\/([^/]+)(\/.*)$/i.exec(trimmed);
  if (!rawMatch) {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }
  const rawHost = rawMatch[1];
  const rawPath = rawMatch[2];
  // 显式拒绝端口（包括 :443），URL 构造器会规范化掉默认端口，因此必须在原始字符串层校验。
  if (rawHost.includes(':') || rawPath.includes('//')) {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }

  const lowerHost = rawHost.toLowerCase();
  if (lowerHost === 'flow.google.com') {
    if (!FLOW_NEW_PATH_RE.test(rawPath)) {
      throw new BadRequestException(URL_FORMAT_ERROR);
    }
  } else if (lowerHost === 'labs.google') {
    if (!FLOW_LEGACY_PATH_RE.test(rawPath)) {
      throw new BadRequestException(URL_FORMAT_ERROR);
    }
  } else {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.hostname !== 'flow.google.com' && parsed.hostname !== 'labs.google')
  ) {
    throw new BadRequestException(URL_FORMAT_ERROR);
  }

  const normalizedPath = parsed.pathname.endsWith('/')
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;
  return `${parsed.origin}${normalizedPath}`;
}

export function validateReferenceName(raw: unknown): string {
  if (typeof raw !== 'string' || CONTROL_OR_NEWLINE_RE.test(raw)) {
    throw new BadRequestException('参考图素材名须为 1–120 字的非空文本，不能包含换行或控制字符');
  }
  const cleaned = raw.trim();
  if (cleaned.length < 1 || cleaned.length > 120) {
    throw new BadRequestException('参考图素材名须为 1–120 字的非空文本，不能包含换行或控制字符');
  }
  return cleaned;
}

export function validateMaxShots(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1 || raw > 100) {
    throw new BadRequestException('最大生成次数须为 1–100 之间的正整数');
  }
  return raw;
}

export function parseFlowAutoStartInput(body: unknown): FlowAutoStartInput {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) {
    throw new BadRequestException('请求体格式不正确');
  }
  const fields = body as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!START_ALLOWED_KEYS.has(key)) {
      throw new BadRequestException('请求体包含不支持的字段，仅允许配置项目网址、参考图素材名和最大生成次数');
    }
  }
  return {
    projectUrl: validateFlowProjectUrl(fields.projectUrl),
    referenceName: validateReferenceName(fields.referenceName),
    maxShots: validateMaxShots(fields.maxShots),
  };
}

function isProtectedNonClonedRecording(seg: ExplainerSegment): boolean {
  if (seg.recordingHasVideo === true) return true;
  if (!seg.recordingAsset) return false;
  if (!seg.voiceProvider) return true;
  if (seg.recordingAsset !== `seg_${seg.id}_rec.wav`) return true;
  return false;
}

function formatSegTag(seg: Pick<ExplainerSegment, 'id' | 'label'>, index: number): string {
  const label = seg.label?.trim();
  return label ? `第 ${index + 1} 段「${label}」` : `第 ${index + 1} 段（${seg.id}）`;
}

function extractRawErrorMessage(err: unknown): string {
  if (err instanceof HttpException) {
    const resp = err.getResponse();
    if (typeof resp === 'string') return resp;
    if (resp && typeof resp === 'object' && 'message' in resp) {
      const msg = (resp as { message: unknown }).message;
      if (typeof msg === 'string') return msg;
      if (Array.isArray(msg) && typeof msg[0] === 'string') return msg[0];
    }
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return '';
}

export function sanitizeFlowAutoError(err: unknown, fallback: string): string {
  const raw = extractRawErrorMessage(err);
  if (!raw) return fallback;
  const firstLine = raw.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
  if (!firstLine) return fallback;
  if (
    SENSITIVE_TEXT_RE.test(firstLine) ||
    STACK_OR_PATH_RE.test(firstLine) ||
    URL_WITH_QUERY_OR_AUTH_RE.test(firstLine)
  ) {
    return fallback;
  }
  if (!CJK_RE.test(firstLine)) {
    return fallback;
  }
  return firstLine.length > 180 ? `${firstLine.slice(0, 179)}…` : firstLine;
}

function defaultIdleStatus(): FlowAutoStatus {
  return {
    state: 'idle',
    stage: 'idle',
    message: '尚未开始自动制作',
    completed: 0,
    total: 0,
    submitted: 0,
  };
}

function toPublicStatus(record: FlowAutoStatus): FlowAutoStatus {
  return {
    state: record.state,
    stage: record.stage,
    message: record.message,
    completed: record.completed,
    total: record.total,
    submitted: record.submitted,
    ...(record.current !== undefined ? { current: record.current } : {}),
    ...(record.projectUrl !== undefined ? { projectUrl: record.projectUrl } : {}),
    ...(record.referenceName !== undefined ? { referenceName: record.referenceName } : {}),
    ...(record.maxShots !== undefined ? { maxShots: record.maxShots } : {}),
  };
}

function isValidState(value: unknown): value is FlowAutoState {
  return (
    value === 'idle' ||
    value === 'running' ||
    value === 'paused' ||
    value === 'completed' ||
    value === 'failed'
  );
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : 0;
}

function matchesPending(
  entry: FlowAutoPendingEntry,
  projectUrl: string,
  referenceName: string,
  shotKey: string,
): boolean {
  return entry.key === shotKey && entry.projectUrl === projectUrl && entry.referenceName === referenceName;
}

function parsePersistedPending(
  parsed: Record<string, unknown>,
  fallbackProjectUrl?: string,
  fallbackReferenceName?: string,
): FlowAutoPendingEntry[] {
  const out: FlowAutoPendingEntry[] = [];
  const seen = new Set<string>();
  const addEntry = (key: unknown, projectUrl: unknown, referenceName: unknown) => {
    if (typeof key !== 'string' || !SAFE_SHOT_KEY_RE.test(key)) return;
    if (typeof projectUrl !== 'string' || typeof referenceName !== 'string') return;
    let normalizedUrl: string;
    let normalizedRef: string;
    try {
      normalizedUrl = validateFlowProjectUrl(projectUrl);
      normalizedRef = validateReferenceName(referenceName);
    } catch {
      return;
    }
    const id = scopedFlowCacheHash(normalizedUrl, normalizedRef, key);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ key, projectUrl: normalizedUrl, referenceName: normalizedRef });
  };

  if (Array.isArray(parsed.pending)) {
    for (const item of parsed.pending) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const row = item as Record<string, unknown>;
        addEntry(row.key, row.projectUrl, row.referenceName);
      }
    }
  } else if (Array.isArray(parsed.pendingKeys) && fallbackProjectUrl && fallbackReferenceName) {
    for (const key of parsed.pendingKeys) {
      addEntry(key, fallbackProjectUrl, fallbackReferenceName);
    }
  }
  return out;
}

function atomicWriteFile(filePath: string, data: string | Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

@Injectable()
export class FlowAutoService implements OnModuleDestroy {
  private readonly logger = new Logger(FlowAutoService.name);
  private browserLock: BrowserLockHolder | null = null;
  private destroying = false;

  constructor(
    private readonly store: ExplainerStore,
    private readonly explainerService: ExplainerService,
    private readonly browser: FlowBrowser,
  ) {}

  private get dataDir(): string {
    return process.env.FLOW_AUTO_DATA_DIR || join(process.env.EXPLAINER_DATA_DIR || 'data/explainer', 'flow-auto');
  }

  private assertLocalOwner(owner: string): void {
    if (managedMode() || owner !== 'local') {
      throw new ForbiddenException('Google Flow 自动制作仅支持本机单用户模式');
    }
  }

  private assertSafePathIds(owner: string, id: string): void {
    if (!SAFE_OWNER_RE.test(owner) || !SAFE_PROJECT_ID_RE.test(id)) {
      throw new BadRequestException('无效的项目标识');
    }
  }

  private assertFlowAutoProject(project: ExplainerProject): void {
    if (
      project.flowStudio !== true ||
      project.productionMode === 'live' ||
      project.formatPreset !== 'tutorial_16_9' ||
      project.aspectRatio !== '16:9' ||
      project.presentationStyle !== 'guided'
    ) {
      throw new BadRequestException('Google Flow 自动制作仅支持 16:9 边操作边讲解的 Flow 数字人项目');
    }
    if (!Array.isArray(project.segments) || project.segments.length === 0) {
      throw new BadRequestException('当前项目没有可用的口播段落，请先生成或填写脚本');
    }
  }

  private recordPath(owner: string, id: string): string {
    this.assertSafePathIds(owner, id);
    return join(this.dataDir, owner, `${id}.json`);
  }

  private cachePath(
    owner: string,
    id: string,
    projectUrl: string,
    referenceName: string,
    shotKey: string,
  ): string {
    this.assertSafePathIds(owner, id);
    if (!SAFE_SHOT_KEY_RE.test(shotKey)) {
      throw new BadRequestException('无效的镜头指纹');
    }
    const cacheHash = scopedFlowCacheHash(projectUrl, referenceName, shotKey);
    return join(this.dataDir, owner, id, `${cacheHash}.mp4`);
  }

  private readRecord(owner: string, id: string, forSubmission = false): FlowAutoPersistedRecord | null {
    const file = this.recordPath(owner, id);
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid task state');
      const projectUrl = typeof parsed.projectUrl === 'string' && parsed.projectUrl ? parsed.projectUrl : undefined;
      const referenceName =
        typeof parsed.referenceName === 'string' && parsed.referenceName ? parsed.referenceName : undefined;
      const pending = parsePersistedPending(parsed, projectUrl, referenceName);
      const ledger = parsed.pending ?? parsed.pendingKeys;
      if (forSubmission && (!Array.isArray(ledger) || pending.length !== ledger.length ||
          !isValidState(parsed.state) || !Number.isSafeInteger(parsed.submitted) ||
          Number(parsed.submitted) < pending.length)) throw new Error('Invalid submission ledger');
      return {
        version: 1,
        ...(parsed.longForm === true && { longForm: true }),
        state: isValidState(parsed.state) ? parsed.state : 'idle',
        stage: typeof parsed.stage === 'string' && parsed.stage ? parsed.stage : 'idle',
        message: typeof parsed.message === 'string' && parsed.message ? parsed.message : '尚未开始自动制作',
        completed: nonNegInt(parsed.completed),
        total: nonNegInt(parsed.total),
        submitted: nonNegInt(parsed.submitted),
        ...(typeof parsed.current === 'string' && parsed.current ? { current: parsed.current } : {}),
        ...(projectUrl ? { projectUrl } : {}),
        ...(referenceName ? { referenceName } : {}),
        ...(typeof parsed.maxShots === 'number' && Number.isInteger(parsed.maxShots)
          ? { maxShots: parsed.maxShots }
          : {}),
        pending,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    } catch {
      this.logger.warn(`flow-auto state file corrupted for project=${id}`);
      if (forSubmission) throw new ConflictException('本机生成记录不完整。为避免重复扣点，已阻止自动提交，请先核对 Flow 项目和本地任务记录。');
      return null;
    }
  }

  private saveRecord(owner: string, id: string, record: FlowAutoPersistedRecord): void {
    record.updatedAt = new Date().toISOString();
    atomicWriteFile(this.recordPath(owner, id), JSON.stringify(record));
  }

  private hasCachedShot(
    owner: string,
    id: string,
    projectUrl: string,
    referenceName: string,
    shotKey: string,
  ): boolean {
    try {
      const st = statSync(this.cachePath(owner, id, projectUrl, referenceName, shotKey));
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  private readCachedShot(
    owner: string,
    id: string,
    projectUrl: string,
    referenceName: string,
    shotKey: string,
  ): Buffer | null {
    const file = this.cachePath(owner, id, projectUrl, referenceName, shotKey);
    try {
      const buf = readFileSync(file);
      return buf.length > 0 ? buf : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private writeCachedShot(
    owner: string,
    id: string,
    projectUrl: string,
    referenceName: string,
    shotKey: string,
    buf: Buffer,
  ): void {
    atomicWriteFile(this.cachePath(owner, id, projectUrl, referenceName, shotKey), buf);
  }

  private assertBrowserUnlocked(): void {
    if (!this.browserLock) return;
    if (this.browserLock.kind === 'open') {
      throw new ConflictException('专用浏览器正在打开中，请稍候完成后再试');
    }
    throw new ConflictException('当前已有 Google Flow 自动制作任务正在占用浏览器，请等待完成或停止后再试');
  }

  private pruneOrRejectPendingForStart(
    owner: string,
    id: string,
    project: ExplainerProject,
    pending: FlowAutoPendingEntry[],
    nextProjectUrl: string,
    nextReferenceName: string,
  ): FlowAutoPendingEntry[] {
    if (pending.length === 0) return [];

    let plannedByKey: Map<string, FlowAutoPlannedShot> | null = null;
    try {
      const planned = planAutoShots(project);
      plannedByKey = new Map(planned.map((shot) => [shot.key, shot]));
    } catch {
      plannedByKey = null;
    }

    for (const entry of pending) {
      const sameTarget = entry.projectUrl === nextProjectUrl && entry.referenceName === nextReferenceName;
      if (plannedByKey) {
        const shot = plannedByKey.get(entry.key);
        if (!shot || shot.ready) {
          continue;
        }
      }
      if (sameTarget && this.hasCachedShot(owner, id, entry.projectUrl, entry.referenceName, entry.key)) {
        continue;
      }
      if (!sameTarget) {
        throw new ConflictException(
          '当前项目存在尚未回填完成的待恢复 Flow 镜头，请先保持原项目网址与参考图点击「继续恢复」优先查找下载，避免重复提交扣点',
        );
      }
      throw new ConflictException(
        '当前项目存在尚未回填完成的待恢复 Flow 镜头，请先点击「继续恢复」优先查找下载，避免重复提交扣点',
      );
    }

    return [];
  }

  status(owner: string, id: string): FlowAutoStatus {
    this.assertLocalOwner(owner);
    this.store.get(owner, id);
    if (
      this.browserLock?.kind === 'run' &&
      this.browserLock.owner === owner &&
      this.browserLock.projectId === id
    ) {
      return toPublicStatus(this.browserLock.record);
    }
    const existing = this.readRecord(owner, id);
    if (!existing) {
      return defaultIdleStatus();
    }
    if (existing.state === 'running') {
      existing.state = 'paused';
      existing.stage = 'paused';
      existing.message = '上次自动制作任务已中断，可点击继续恢复（已提交镜头将优先查找下载，不会重复扣点）';
      existing.current = undefined;
      this.saveRecord(owner, id, existing);
    }
    return toPublicStatus(existing);
  }

  async open(owner: string, id?: string): Promise<FlowAutoStatus> {
    this.assertLocalOwner(owner);
    if (id !== undefined) {
      const project = this.store.get(owner, id);
      this.assertFlowAutoProject(project);
    }
    this.assertBrowserUnlocked();

    const lock: BrowserOpenLock = { kind: 'open', owner, ...(id !== undefined ? { projectId: id } : {}) };
    this.browserLock = lock;
    try {
      const existing = id !== undefined ? this.readRecord(owner, id) : null;
      let savedUrl: string | undefined;
      if (existing?.projectUrl) {
        try {
          savedUrl = validateFlowProjectUrl(existing.projectUrl);
        } catch {
          savedUrl = undefined;
        }
      }
      try {
        await this.browser.open(savedUrl);
      } catch (err) {
        const safeMsg = sanitizeFlowAutoError(err, '无法打开 Google Flow 专用浏览器，请检查本机 Chrome 环境');
        this.logger.warn(`flow-auto open failed project=${id ?? 'global'}`);
        throw new BadGatewayException(safeMsg);
      }

      const base = existing ? toPublicStatus(existing) : defaultIdleStatus();
      if (base.state === 'running') {
        base.state = 'paused';
      }
      return {
        ...base,
        stage: 'browser_open',
        message: '已打开专用 Chrome，请在浏览器中登录 Google Flow 并确认参考图素材名',
      };
    } finally {
      if (this.browserLock === lock) {
        this.browserLock = null;
      }
    }
  }

  start(owner: string, id: string, body: unknown): FlowAutoStatus {
    this.assertLocalOwner(owner);
    const { projectUrl, referenceName, maxShots } = parseFlowAutoStartInput(body);
    const project = this.store.get(owner, id);
    this.assertFlowAutoProject(project);
    this.assertBrowserUnlocked();

    const existing = this.readRecord(owner, id, true);
    if (project.longForm && existing && (existing.pending.length ||
        (existing.longForm && project.segments.some(s => s.flowClips?.some(c => !c.outdated)))) &&
        (!existing.longForm || existing.projectUrl !== projectUrl || existing.referenceName !== referenceName)) {
      throw new ConflictException('已有出镜素材或待恢复镜头，请使用原 Flow 工程与同一张本人首帧，避免混用不同人物。');
    }
    const resolvedPending = existing?.pending.length
      ? this.pruneOrRejectPendingForStart(owner, id, project, existing.pending, projectUrl, referenceName)
      : [];

    const record: FlowAutoPersistedRecord = {
      version: 1,
      ...(project.longForm && { longForm: true }),
      state: 'running',
      stage: 'preparing',
      message: '已启动自动制作，正在检查项目与配音…',
      completed: 0,
      total: 0,
      submitted: 0,
      projectUrl,
      referenceName,
      maxShots,
      pending: resolvedPending,
      updatedAt: new Date().toISOString(),
    };
    this.saveRecord(owner, id, record);
    this.launchRun(owner, id, record);
    return toPublicStatus(record);
  }

  resume(owner: string, id: string): FlowAutoStatus {
    this.assertLocalOwner(owner);
    const project = this.store.get(owner, id);
    this.assertFlowAutoProject(project);
    this.assertBrowserUnlocked();

    const existing = this.readRecord(owner, id, true);
    if (!existing || !existing.projectUrl || !existing.referenceName || existing.maxShots === undefined) {
      throw new BadRequestException('当前项目尚未保存自动制作配置，请先填写配置并启动自动制作');
    }
    const projectUrl = validateFlowProjectUrl(existing.projectUrl);
    const referenceName = validateReferenceName(existing.referenceName);
    const maxShots = validateMaxShots(existing.maxShots);
    if (project.longForm && (!existing.longForm || existing.pending.some(
      entry => entry.projectUrl !== projectUrl || entry.referenceName !== referenceName,
    ))) {
      throw new ConflictException('恢复记录缺少一致的本人首帧配置，请核对原任务和已提交镜头后再启动。');
    }

    const record: FlowAutoPersistedRecord = {
      version: 1,
      ...(project.longForm && { longForm: true }),
      state: 'running',
      stage: 'resuming',
      message: '正在恢复自动制作，已提交镜头将优先查找下载…',
      completed: existing.completed,
      total: existing.total,
      submitted: existing.submitted,
      projectUrl,
      referenceName,
      maxShots,
      pending: existing.pending.map((entry) => ({ ...entry })),
      updatedAt: new Date().toISOString(),
    };
    this.saveRecord(owner, id, record);
    this.launchRun(owner, id, record);
    return toPublicStatus(record);
  }

  stop(owner: string, id: string): FlowAutoStatus {
    this.assertLocalOwner(owner);
    this.store.get(owner, id);

    if (
      this.browserLock?.kind === 'run' &&
      this.browserLock.owner === owner &&
      this.browserLock.projectId === id
    ) {
      this.browserLock.controller.abort();
      const { record } = this.browserLock;
      record.state = 'paused';
      record.stage = 'paused';
      record.message = '已暂停自动制作';
      record.current = undefined;
      this.saveRecord(owner, id, record);
      return toPublicStatus(record);
    }

    const existing = this.readRecord(owner, id);
    if (!existing) {
      return defaultIdleStatus();
    }
    if (existing.state === 'running') {
      existing.state = 'paused';
      existing.stage = 'paused';
      existing.message = '已暂停自动制作';
      existing.current = undefined;
      this.saveRecord(owner, id, existing);
    }
    return toPublicStatus(existing);
  }

  async onModuleDestroy(): Promise<void> {
    this.destroying = true;
    if (this.browserLock?.kind === 'run') {
      const { owner, projectId, controller, record, done } = this.browserLock;
      controller.abort();
      if (record.state === 'running') {
        record.state = 'paused';
        record.stage = 'paused';
        record.message = '服务正在关闭，任务已暂停，重启后可继续恢复';
        record.current = undefined;
        try {
          this.saveRecord(owner, projectId, record);
        } catch {
          // ignore disk errors during shutdown
        }
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          done.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  private launchRun(owner: string, id: string, record: FlowAutoPersistedRecord): void {
    const controller = new AbortController();
    const lock: BrowserRunLock = {
      kind: 'run',
      owner,
      projectId: id,
      controller,
      record,
      done: Promise.resolve(),
    };
    this.browserLock = lock;
    lock.done = this.runTask(owner, id, record, controller.signal, lock);
  }

  private verifyProjectAndShotUnchanged(
    owner: string,
    id: string,
    expectedUpdatedAt: string,
    shot: FlowAutoPlannedShot,
  ): boolean {
    let latest: ExplainerProject;
    try {
      latest = this.store.get(owner, id);
      this.assertFlowAutoProject(latest);
    } catch {
      return false;
    }
    if (latest.updatedAt !== expectedUpdatedAt) return false;
    let replanned: FlowAutoPlannedShot[];
    try {
      replanned = planAutoShots(latest);
    } catch {
      return false;
    }
    const match = replanned.find((s) => s.segId === shot.segId && s.shotId === shot.shotId);
    return Boolean(match && match.key === shot.key && !match.ready);
  }

  private verifyProjectReadyForExport(
    owner: string,
    id: string,
    expectedUpdatedAt: string,
    expectedPlanKeys: string[],
  ): boolean {
    let latest: ExplainerProject;
    try {
      latest = this.store.get(owner, id);
      this.assertFlowAutoProject(latest);
    } catch {
      return false;
    }
    if (latest.updatedAt !== expectedUpdatedAt) return false;
    let replanned: FlowAutoPlannedShot[];
    try {
      replanned = planAutoShots(latest);
    } catch {
      return false;
    }
    if (replanned.length !== expectedPlanKeys.length) return false;
    for (let i = 0; i < replanned.length; i++) {
      const item = replanned[i];
      if (`${item.segId}:${item.shotId}:${item.key}` !== expectedPlanKeys[i]) return false;
      if (!item.ready) return false;
    }
    return true;
  }

  private async runTask(
    owner: string,
    id: string,
    record: FlowAutoPersistedRecord,
    signal: AbortSignal,
    lock: BrowserRunLock,
  ): Promise<void> {
    const isStopped = () => signal.aborted || this.destroying;
    const finishPaused = (message: string, stage = 'paused') => {
      record.state = 'paused';
      record.stage = stage;
      record.message = message;
      record.current = undefined;
      this.saveRecord(owner, id, record);
    };
    const finishFailed = (stage: string, err: unknown, fallback: string, current?: string) => {
      const safeMsg = sanitizeFlowAutoError(err, fallback);
      this.logger.warn(`flow-auto failed project=${id} stage=${stage}`);
      record.state = 'failed';
      record.stage = stage;
      record.message = safeMsg;
      record.current = current;
      this.saveRecord(owner, id, record);
    };

    try {
      // 让 start/resume 立即返回已落盘的 running 状态
      await Promise.resolve();
      if (isStopped()) {
        finishPaused('已暂停自动制作');
        return;
      }

      // 1. 检查项目与配置
      let project = this.store.get(owner, id);
      this.assertFlowAutoProject(project);
      const projectUrl = validateFlowProjectUrl(record.projectUrl);
      const referenceName = validateReferenceName(record.referenceName);
      const maxShots = validateMaxShots(record.maxShots);
      let expectedUpdatedAt = project.updatedAt;
      if (Boolean(project.longForm) !== Boolean(record.longForm)) {
        finishPaused('制作标准已变更，请核对本人首帧和口播稿后重新启动。');
        return;
      }
      // 缺配音时先用稿件估算拦截明显不足的项目。配音完成后 planAutoShots 会按实测时长复核。
      assertLongFormScript(project);

      // 2. 配音检查与实录保护：严禁静默覆盖实录，保留合适配音，仅补齐缺/错配克隆配音
      const protectedSegIdx = project.segments.findIndex((seg) => isProtectedNonClonedRecording(seg));
      if (protectedSegIdx >= 0) {
        const segTag = formatSegTag(project.segments[protectedSegIdx], protectedSegIdx);
        finishFailed(
          'synthesizing_voice',
          new Error(`${segTag}已有实录或非克隆配音素材，为避免静默覆盖，请先手动确认或删除该段录制后再自动制作`),
          '检测到段落已有实录素材，请先手动确认处理后再启动自动制作',
        );
        return;
      }

      let voiceKey: string | undefined;
      let missingLocalClone = false;
      const mismatchMap = new Map<string, string>();
      try {
        if (project.flowNativeVoice) await this.explainerService.verifyFlowProjectVoice(project);
        const allSegIds = project.segments.map((s) => s.id);
        for (let offset = 0; offset < allSegIds.length; offset += 20) {
          const chunk = allSegIds.slice(offset, offset + 20);
          const checked = this.explainerService.checkVoice(owner, id, {
            segIds: chunk,
            updatedAt: project.updatedAt,
            voiceId: project.voiceId,
            builtinVoice: project.builtinVoice,
          });
          voiceKey = checked.key;
          missingLocalClone = checked.provider === 'local' && !project.voiceId;
          for (const item of checked.mismatches) {
            mismatchMap.set(item.segId, item.reason);
          }
        }
      } catch (err) {
        if (isStopped()) {
          finishPaused('已暂停自动制作');
          return;
        }
        finishFailed('synthesizing_voice', err, '检查段落配音状态失败，请刷新项目后重试');
        return;
      }

      const voiceTargets = project.segments
        .map((seg) => {
          // 同步的母带内含原生对白和演示声。即使工作台切换了音色也不能静默重配。
          if (project.delivery && seg.recordingAsset) return null;
          const hasMismatch = mismatchMap.has(seg.id);
          const voiceReady = hasReadyClonedVoiceForFlow(seg).ok;
          if (voiceReady && !hasMismatch) return null;
          const hasExisting = Boolean(seg.recordingAsset);
          return {
            segId: seg.id,
            overwrite: hasExisting,
            useVoiceKey: Boolean(voiceKey) && (!hasExisting || hasMismatch),
          };
        })
        .filter((item): item is { segId: string; overwrite: boolean; useVoiceKey: boolean } => item !== null);

      if (voiceTargets.length > 0) {
        if (missingLocalClone) {
          finishPaused('请先为这个项目选择本地克隆音色，或在模型管理中配置配音，再继续。');
          return;
        }
        record.stage = 'synthesizing_voice';
        record.message = `正在为 ${voiceTargets.length} 个缺少或需更新的段落补齐克隆配音…`;
        record.current = undefined;
        this.saveRecord(owner, id, record);

        for (let i = 0; i < voiceTargets.length; i++) {
          if (isStopped()) {
            finishPaused('已暂停自动制作');
            return;
          }
          const latestBeforeVoice = this.store.get(owner, id);
          if (latestBeforeVoice.updatedAt !== expectedUpdatedAt) {
            finishPaused('检测到项目或脚本已变更，已自动暂停配音补齐，请核对后重新启动');
            return;
          }
          const target = voiceTargets[i];
          const currentSegIdx = latestBeforeVoice.segments.findIndex((s) => s.id === target.segId);
          if (currentSegIdx < 0) {
            finishPaused('检测到项目段落已变更，已自动暂停配音补齐，请核对后重新启动');
            return;
          }
          if (isProtectedNonClonedRecording(latestBeforeVoice.segments[currentSegIdx])) {
            const segTag = formatSegTag(latestBeforeVoice.segments[currentSegIdx], currentSegIdx);
            finishFailed(
              'synthesizing_voice',
              new Error(`${segTag}已有实录或非克隆配音素材，已停止补齐以避免覆盖`),
              '检测到段落已有实录素材，已停止补齐配音',
            );
            return;
          }

          let voiceRes: SynthesizeVoiceResult;
          try {
            const synthPayload: Record<string, unknown> = {
              segIds: [target.segId],
              expectedUpdatedAt,
              ...(target.useVoiceKey && voiceKey ? { expectedVoiceKey: voiceKey } : {}),
              ...(target.overwrite ? { overwrite: true } : {}),
            };
            voiceRes = await this.explainerService.synthesizeVoice(owner, id, synthPayload);
          } catch (err) {
            if (isStopped()) {
              finishPaused('已暂停自动制作');
              return;
            }
            finishFailed('synthesizing_voice', err, '补齐克隆配音失败，请检查配音配置后重试');
            return;
          }

          if (isStopped()) {
            finishPaused('已暂停自动制作');
            return;
          }

          const failedVoice = voiceRes.results.find((item) => item.status === 'failed');
          if (failedVoice) {
            finishFailed(
              'synthesizing_voice',
              new Error(failedVoice.message || '配音合成失败'),
              '补齐克隆配音失败，请检查配音配置后重试',
            );
            return;
          }

          expectedUpdatedAt = voiceRes.project.updatedAt;
          project = this.store.get(owner, id);
          this.assertFlowAutoProject(project);
          if (project.updatedAt !== expectedUpdatedAt) {
            finishPaused('检测到项目或脚本已变更，已自动暂停配音补齐，请核对后重新启动');
            return;
          }
        }

        const stillMissing = project.segments.find((seg) => !hasReadyClonedVoiceForFlow(seg).ok);
        if (stillMissing) {
          const check = hasReadyClonedVoiceForFlow(stillMissing);
          const reason = check.ok ? '克隆配音未就绪' : check.reason;
          finishFailed(
            'synthesizing_voice',
            new Error(`段落配音仍未就绪：${reason}`),
            '补齐克隆配音后仍有段落未就绪，请检查配音设置',
          );
          return;
        }
      }

      if (isStopped()) {
        finishPaused('已暂停自动制作');
        return;
      }

      // 3. 重新加载项目并规划镜头（自动跳过演示豁免段）
      project = this.store.get(owner, id);
      this.assertFlowAutoProject(project);
      if (project.updatedAt !== expectedUpdatedAt) {
        finishPaused('检测到项目或脚本已变更，已自动暂停，请核对后重新启动');
        return;
      }

      let shots: FlowAutoPlannedShot[];
      try {
        shots = planAutoShots(project);
      } catch (err) {
        finishFailed('planning', err, '规划 Flow 镜头清单失败，请检查脚本与配音');
        return;
      }

      for (const shot of shots) {
        if (!SAFE_SHOT_KEY_RE.test(shot.key)) {
          finishFailed('planning', new Error('镜头指纹格式无效'), '镜头指纹格式无效，已中止自动制作');
          return;
        }
      }

      // 若之前 pending 的镜头已手工回填为 ready，安全清理该 pending 记录
      const readyKeys = new Set(shots.filter((s) => s.ready).map((s) => s.key));
      if (record.pending.some((entry) => readyKeys.has(entry.key))) {
        record.pending = record.pending.filter((entry) => !readyKeys.has(entry.key));
      }

      const total = shots.length;
      let completed = shots.filter((s) => s.ready).length;
      record.total = total;
      record.completed = completed;
      record.stage = 'planning';
      record.current = undefined;
      record.message =
        completed === total
          ? `全部 ${total} 个镜头已就绪，准备自动合成导出…`
          : `已规划 ${total} 个镜头（已就绪 ${completed}/${total}），开始逐镜制作…`;
      this.saveRecord(owner, id, record);

      const expectedPlanKeys = shots.map((s) => `${s.segId}:${s.shotId}:${s.key}`);

      // 4. 逐镜处理未 ready 镜头（保护已完成 ready 镜头绝不覆盖）
      for (const shot of shots) {
        if (shot.ready) continue;

        if (isStopped()) {
          finishPaused('已暂停自动制作');
          return;
        }
        if (!this.verifyProjectAndShotUnchanged(owner, id, expectedUpdatedAt, shot)) {
          finishPaused('检测到项目或脚本已变更，已自动暂停以避免误写，请核对后重新启动');
          return;
        }

        // 4a. 优先检查私有缓存（按 projectUrl + referenceName + shot.key 隔离），命中直接回填不调浏览器
        const cachedBuf = this.readCachedShot(owner, id, projectUrl, referenceName, shot.key);
        if (cachedBuf) {
          if (record.pending.some((entry) => matchesPending(entry, projectUrl, referenceName, shot.key))) {
            record.pending = record.pending.filter(
              (entry) => !matchesPending(entry, projectUrl, referenceName, shot.key),
            );
            this.saveRecord(owner, id, record);
          }

          if (isStopped()) {
            finishPaused('已暂停自动制作');
            return;
          }
          if (!this.verifyProjectAndShotUnchanged(owner, id, expectedUpdatedAt, shot)) {
            finishPaused('检测到项目或脚本已变更，已暂停且未写入旧镜头');
            return;
          }

          record.stage = 'uploading';
          record.current = shot.fileName;
          record.message = `命中本地缓存，正在回填镜头 ${shot.fileName}…`;
          this.saveRecord(owner, id, record);

          try {
            const uploaded = await this.explainerService.uploadFlowShot(
              owner,
              id,
              shot.segId,
              shot.shotId,
              cachedBuf,
              'video/mp4',
            );
            expectedUpdatedAt = uploaded.project.updatedAt;
            completed += 1;
            record.completed = completed;
            record.current = undefined;
            if (!isStopped()) {
              this.saveRecord(owner, id, record);
            }
          } catch (err) {
            if (isStopped()) {
              finishPaused('已暂停自动制作');
              return;
            }
            if (err instanceof ConflictException) {
              finishPaused('检测到项目或脚本已变更，已暂停且未写入旧镜头');
              return;
            }
            finishFailed('uploading', err, '回填缓存镜头失败，请重试', shot.fileName);
            return;
          }
          continue;
        }

        // 4b. 检查持久化 pending（隔离 projectUrl 与 referenceName）与 maxShots 上限
        const recoverOnly = record.pending.some((entry) =>
          matchesPending(entry, projectUrl, referenceName, shot.key),
        );
        if (!recoverOnly && record.submitted >= maxShots) {
          finishPaused(
            `已达到本次最大生成次数上限（${record.submitted}/${maxShots}），已暂停，请调整上限或确认点数后继续`,
            'limit_reached',
          );
          return;
        }

        record.stage = recoverOnly ? 'recovering' : 'generating';
        record.current = shot.fileName;
        record.message = recoverOnly
          ? `正在查找并下载已提交镜头 ${shot.fileName}（不重复扣点）…`
          : `正在生成镜头 ${shot.fileName}（${completed + 1}/${total}）…`;
        this.saveRecord(owner, id, record);

        let submittedInThisCall = false;
        const beforeSubmit = async (): Promise<void> => {
          if (recoverOnly) {
            throw new FlowAutoGuardError('failed', '该镜头处于待恢复状态，禁止重复提交生成');
          }
          // 配音后用户仍可能替换或删除同一 ID 的参考素材。每次实际扣点前再次确认。
          if (project.flowNativeVoice) await this.explainerService.verifyFlowProjectVoice(project);
          if (isStopped()) {
            throw new FlowAutoGuardError('paused', '已暂停自动制作');
          }
          if (!this.verifyProjectAndShotUnchanged(owner, id, expectedUpdatedAt, shot)) {
            throw new FlowAutoGuardError('paused', '检测到项目或脚本已变更，已阻止提交并暂停任务');
          }
          if (
            submittedInThisCall ||
            record.pending.some((entry) => matchesPending(entry, projectUrl, referenceName, shot.key))
          ) {
            throw new FlowAutoGuardError('failed', '该镜头已记录待恢复提交，已阻止重复提交');
          }
          if (record.submitted >= maxShots) {
            throw new FlowAutoGuardError(
              'limit_reached',
              `已达到本次最大生成次数上限（${record.submitted}/${maxShots}），已阻止继续提交`,
            );
          }
          submittedInThisCall = true;
          record.pending = [...record.pending, { key: shot.key, projectUrl, referenceName }];
          record.submitted += 1;
          record.stage = 'generating';
          record.current = shot.fileName;
          record.message = `已提交镜头 ${shot.fileName}（本次已提交 ${record.submitted}/${maxShots}），等待生成与下载…`;
          this.saveRecord(owner, id, record);
        };

        let videoBuf: Buffer;
        try {
          videoBuf = await this.browser.generate({
            projectUrl,
            referenceName,
            ...(project.longForm && { strictFirstFrame: true }),
            key: shot.key,
            prompt: shot.prompt,
            durationSec: shot.durationSec,
            recoverOnly,
            signal,
            beforeSubmit,
          });
        } catch (err) {
          if (err instanceof FlowAutoGuardError) {
            if (err.kind === 'paused') {
              finishPaused(err.message);
            } else if (err.kind === 'limit_reached') {
              finishPaused(err.message, 'limit_reached');
            } else {
              finishFailed(record.stage, err, err.message, shot.fileName);
            }
            return;
          }
          if (isStopped()) {
            finishPaused('已暂停自动制作');
            return;
          }
          finishFailed(
            recoverOnly ? 'recovering' : 'generating',
            err,
            recoverOnly
              ? '未能恢复已提交的镜头，请检查 Google Flow 页面后点击继续恢复'
              : 'Google Flow 镜头生成失败，可点击继续恢复',
            shot.fileName,
          );
          return;
        }

        if (!Buffer.isBuffer(videoBuf) || videoBuf.length === 0) {
          if (isStopped()) {
            finishPaused('已暂停自动制作');
            return;
          }
          finishFailed(
            recoverOnly ? 'recovering' : 'generating',
            new Error('未获取到有效的 MP4 视频数据'),
            '未获取到有效的 MP4 视频数据，请点击继续恢复',
            shot.fileName,
          );
          return;
        }

        // 4c. 先原子写入私有缓存并移除 pending 记录
        this.writeCachedShot(owner, id, projectUrl, referenceName, shot.key, videoBuf);
        if (record.pending.some((entry) => matchesPending(entry, projectUrl, referenceName, shot.key))) {
          record.pending = record.pending.filter(
            (entry) => !matchesPending(entry, projectUrl, referenceName, shot.key),
          );
          this.saveRecord(owner, id, record);
        }

        // 4d. 再次检查未停止且项目/稿件未变更，避免误写
        if (isStopped()) {
          finishPaused('已暂停自动制作（已下载镜头已保留在本地缓存，继续时可直接回填）');
          return;
        }
        if (!this.verifyProjectAndShotUnchanged(owner, id, expectedUpdatedAt, shot)) {
          finishPaused('检测到项目或脚本已变更，已暂停且未写入旧镜头（已下载素材保留在本地缓存）');
          return;
        }

        // 4e. 回填镜头并同步 expectedUpdatedAt
        record.stage = 'uploading';
        record.current = shot.fileName;
        record.message = `正在回填镜头 ${shot.fileName}…`;
        this.saveRecord(owner, id, record);

        try {
          const uploaded = await this.explainerService.uploadFlowShot(
            owner,
            id,
            shot.segId,
            shot.shotId,
            videoBuf,
            'video/mp4',
          );
          expectedUpdatedAt = uploaded.project.updatedAt;
          completed += 1;
          record.completed = completed;
          record.current = undefined;
          if (!isStopped()) {
            this.saveRecord(owner, id, record);
          }
        } catch (err) {
          if (isStopped()) {
            finishPaused('已暂停自动制作（已下载镜头已保留在本地缓存）');
            return;
          }
          if (err instanceof ConflictException) {
            finishPaused('检测到项目或脚本已变更，已暂停且未写入旧镜头（已下载素材保留在本地缓存）');
            return;
          }
          finishFailed('uploading', err, '回填 Flow 短镜头失败，已保留本地缓存，可点击继续重试', shot.fileName);
          return;
        }
      }

      // 5. 全部镜头就绪后，再次检查未停止且项目未变更，自动导出成片
      if (isStopped()) {
        finishPaused('全部镜头已就绪，任务已暂停，可点击继续完成自动导出');
        return;
      }
      if (!this.verifyProjectReadyForExport(owner, id, expectedUpdatedAt, expectedPlanKeys)) {
        finishPaused('检测到项目或脚本已变更，已暂停自动导出，请核对后重新启动');
        return;
      }

      record.stage = 'exporting';
      record.current = undefined;
      record.message = '全部镜头已就绪，正在自动合成导出 16:9 成片…';
      this.saveRecord(owner, id, record);

      try {
        await this.explainerService.exportPack(owner, id);
      } catch (err) {
        if (isStopped()) {
          finishPaused('已暂停自动制作');
          return;
        }
        if (err instanceof ConflictException) {
          finishPaused('导出期间检测到项目已变更，已暂停，请核对后重试');
          return;
        }
        finishFailed('exporting', err, '自动导出 16:9 成片失败，请重试');
        return;
      }

      record.state = 'completed';
      record.stage = 'completed';
      record.completed = total;
      record.total = total;
      record.current = undefined;
      record.message = '已自动完成全部镜头并导出 16:9 成片';
      this.saveRecord(owner, id, record);
    } catch (err) {
      if (isStopped()) {
        finishPaused('已暂停自动制作');
      } else {
        finishFailed(record.stage || 'preparing', err, 'Google Flow 自动制作失败，请检查项目状态后重试');
      }
    } finally {
      if (this.browserLock === lock) {
        this.browserLock = null;
      }
    }
  }
}

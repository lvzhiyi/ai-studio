import type {
  ExplainerProject,
  FlowAutoStartInput,
  FlowAutoState,
  FlowAutoStatus,
} from './explainer-api';

export const FLOW_AUTO_URL_PLACEHOLDER = 'https://flow.google.com/project/<uuid>';
export const FLOW_AUTO_LEGACY_URL_EXAMPLE = 'https://labs.google/fx/[<lang>/]tools/flow/project/<uuid>';
export const FLOW_AUTO_DEFAULT_MAX_SHOTS = 20;
export const FLOW_AUTO_MIN_SHOTS = 1;
export const FLOW_AUTO_MAX_SHOTS = 100;
export const FLOW_AUTO_REF_MAX_LEN = 120;
export const FLOW_AUTO_POLL_INTERVAL_MS = 2800;
export const FLOW_AUTO_STORAGE_KEY = 'ai-studio:explainer:flow-auto-defaults:v1';
export const FLOW_AUTO_CREDIT_NOTICE =
  'Veo 3.1 Lite 每次生成最多 10 点，实际消耗以 Flow 为准。';

// 旧表单可能保存过试片人像。正式首帧和 Flow 工程成对保存在独立配置中。
const LONG_FORM_STORAGE_KEY = 'ai-studio:explainer:flow-presenter:v1';

export function changeFlowProject(form: FlowAutoConfigForm, projectUrl: string, longForm = false) {
  const changed = form.projectUrl.trim().replace(/\/$/, '') !== projectUrl.trim().replace(/\/$/, '');
  return { ...form, projectUrl, referenceName: changed && longForm ? '' : form.referenceName };
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LANG_SEG_RE = /^[a-z]{2}(?:-[a-z]{2,4})?$/i;

export type FlowCreateTarget = 'script' | 'voice' | 'auto_film';

export interface FlowAutoConfigForm {
  projectUrl: string;
  referenceName: string;
  maxShots: string;
}

export interface FlowAutoEditedFields {
  projectUrl?: boolean;
  referenceName?: boolean;
  maxShots?: boolean;
}

export interface FlowAutoConfigValidation {
  valid: boolean;
  issues: {
    projectUrl?: string;
    referenceName?: string;
    maxShots?: string;
  };
  firstIssue: string;
  payload?: FlowAutoStartInput;
}

export interface FlowCreatePlan {
  target: FlowCreateTarget;
  runPrepareVoice: boolean;
  runStartFlowAuto: boolean;
  canSubmit: boolean;
  blockingReason: string;
  autoPayload?: FlowAutoStartInput;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function validateFlowProjectUrl(
  raw: string,
): { valid: true; normalizedUrl: string } | { valid: false; error: string } {
  if (typeof raw !== 'string') {
    return {
      valid: false,
      error: `请填写 Google Flow 项目网址（例如 ${FLOW_AUTO_URL_PLACEHOLDER}）`,
    };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { valid: false, error: 'Google Flow 项目网址不能包含换行或控制字符' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: `请填写 Google Flow 项目网址（例如 ${FLOW_AUTO_URL_PLACEHOLDER}）`,
    };
  }
  if (/\s/.test(trimmed) || trimmed.includes('\\')) {
    return {
      valid: false,
      error: `Google Flow 项目网址包含空白或反斜杠等非法字符，请粘贴完整地址（例如 ${FLOW_AUTO_URL_PLACEHOLDER}）`,
    };
  }
  if (!/^https:\/\//i.test(trimmed)) {
    return {
      valid: false,
      error: `仅支持 https:// 开头的 Google Flow 项目网址（优先使用 ${FLOW_AUTO_URL_PLACEHOLDER}）`,
    };
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return {
      valid: false,
      error: 'Google Flow 项目网址不能包含查询参数（?）或锚点（#）',
    };
  }
  if (trimmed.includes('@')) {
    return {
      valid: false,
      error: 'Google Flow 项目网址不能包含账号或密码信息（@）',
    };
  }

  const rest = trimmed.slice('https://'.length);
  const slashIdx = rest.indexOf('/');
  const rawAuthority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const rawPath = slashIdx === -1 ? '' : rest.slice(slashIdx);

  if (!rawAuthority || rawAuthority.includes(':')) {
    return {
      valid: false,
      error: 'Google Flow 项目网址不能包含端口号（包括 :443）',
    };
  }
  if (
    !rawPath
    || rawPath.includes('//')
    || /(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)
    || rawPath.includes('%')
  ) {
    return {
      valid: false,
      error: `Google Flow 项目网址路径不合法，请使用 ${FLOW_AUTO_URL_PLACEHOLDER}（兼容 ${FLOW_AUTO_LEGACY_URL_EXAMPLE}）`,
    };
  }

  const host = rawAuthority.toLowerCase();
  const cleanPath = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const segments = cleanPath.slice(1).split('/');
  let normalizedUrl = '';

  if (host === 'flow.google.com') {
    if (segments.length === 2 && segments[0] === 'project' && UUID_RE.test(segments[1])) {
      normalizedUrl = `https://flow.google.com/project/${segments[1]}`;
    }
  } else if (host === 'labs.google') {
    if (
      segments.length === 5
      && segments[0] === 'fx'
      && segments[1] === 'tools'
      && segments[2] === 'flow'
      && segments[3] === 'project'
      && UUID_RE.test(segments[4])
    ) {
      normalizedUrl = `https://labs.google/fx/tools/flow/project/${segments[4]}`;
    } else if (
      segments.length === 6
      && segments[0] === 'fx'
      && LANG_SEG_RE.test(segments[1])
      && segments[2] === 'tools'
      && segments[3] === 'flow'
      && segments[4] === 'project'
      && UUID_RE.test(segments[5])
    ) {
      normalizedUrl = `https://labs.google/fx/${segments[1]}/tools/flow/project/${segments[5]}`;
    }
  }

  if (!normalizedUrl) {
    return {
      valid: false,
      error: `请输入有效的 Google Flow 项目网址：优先 ${FLOW_AUTO_URL_PLACEHOLDER}（兼容 ${FLOW_AUTO_LEGACY_URL_EXAMPLE}）`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    return {
      valid: false,
      error: `请输入有效的 Google Flow 项目网址（例如 ${FLOW_AUTO_URL_PLACEHOLDER}）`,
    };
  }

  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || (parsed.hostname !== 'flow.google.com' && parsed.hostname !== 'labs.google')
  ) {
    return {
      valid: false,
      error: `请输入有效的 Google Flow 项目网址：优先 ${FLOW_AUTO_URL_PLACEHOLDER}（兼容 ${FLOW_AUTO_LEGACY_URL_EXAMPLE}）`,
    };
  }

  return { valid: true, normalizedUrl };
}

export function validateFlowReferenceName(
  raw: string,
): { valid: true; normalized: string } | { valid: false; error: string } {
  if (typeof raw !== 'string') {
    return { valid: false, error: '请填写项目内已上传的参考图素材名' };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { valid: false, error: '参考图素材名不能包含换行或控制字符' };
  }
  const normalized = raw.trim();
  if (!normalized) {
    return { valid: false, error: '请填写项目内已上传的参考图素材名' };
  }
  if (normalized.length > FLOW_AUTO_REF_MAX_LEN) {
    return { valid: false, error: `参考图素材名不能超过 ${FLOW_AUTO_REF_MAX_LEN} 个字符` };
  }
  return { valid: true, normalized };
}

export function validateFlowMaxShots(
  raw: number | string,
): { valid: true; value: number } | { valid: false; error: string } {
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) {
      return {
        valid: false,
        error: `最大生成次数必须是 ${FLOW_AUTO_MIN_SHOTS}–${FLOW_AUTO_MAX_SHOTS} 的正整数`,
      };
    }
    value = Number(trimmed);
  } else {
    return {
      valid: false,
      error: `最大生成次数必须是 ${FLOW_AUTO_MIN_SHOTS}–${FLOW_AUTO_MAX_SHOTS} 的正整数`,
    };
  }

  if (!Number.isSafeInteger(value) || value < FLOW_AUTO_MIN_SHOTS || value > FLOW_AUTO_MAX_SHOTS) {
    return {
      valid: false,
      error: `最大生成次数必须是 ${FLOW_AUTO_MIN_SHOTS}–${FLOW_AUTO_MAX_SHOTS} 的正整数`,
    };
  }
  return { valid: true, value };
}

export function validateFlowAutoConfig(form: {
  projectUrl: string;
  referenceName: string;
  maxShots: number | string;
}): FlowAutoConfigValidation {
  const urlResult = validateFlowProjectUrl(form.projectUrl);
  const refResult = validateFlowReferenceName(form.referenceName);
  const maxResult = validateFlowMaxShots(form.maxShots);

  const issues: FlowAutoConfigValidation['issues'] = {};
  if (!urlResult.valid) issues.projectUrl = urlResult.error;
  if (!refResult.valid) issues.referenceName = refResult.error;
  if (!maxResult.valid) issues.maxShots = maxResult.error;

  const firstIssue = issues.projectUrl || issues.referenceName || issues.maxShots || '';
  if (urlResult.valid && refResult.valid && maxResult.valid) {
    return {
      valid: true,
      issues,
      firstIssue: '',
      payload: {
        projectUrl: urlResult.normalizedUrl,
        referenceName: refResult.normalized,
        maxShots: maxResult.value,
      },
    };
  }
  return { valid: false, issues, firstIssue };
}

function resolveDefaultStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // ignore inaccessible localStorage
  }
  return null;
}

/** 仅读取非敏感的 3 项复用配置（projectUrl / referenceName / maxShots），绝不读取或存放凭据。 */
export function loadSavedFlowAutoDefaults(storage?: StorageLike | null, longForm = false): Partial<FlowAutoStartInput> {
  const store = resolveDefaultStorage(storage);
  if (!store) return {};
  try {
    const raw = store.getItem(longForm ? LONG_FORM_STORAGE_KEY : FLOW_AUTO_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Partial<FlowAutoStartInput> = {};
    if (typeof parsed.projectUrl === 'string') {
      const checked = validateFlowProjectUrl(parsed.projectUrl);
      if (checked.valid) result.projectUrl = checked.normalizedUrl;
    }
    if (typeof parsed.referenceName === 'string') {
      const checked = validateFlowReferenceName(parsed.referenceName);
      if (checked.valid) result.referenceName = checked.normalized;
    }
    if (typeof parsed.maxShots === 'number' || typeof parsed.maxShots === 'string') {
      const checked = validateFlowMaxShots(parsed.maxShots);
      if (checked.valid) result.maxShots = checked.value;
    }
    if (longForm && !result.projectUrl) delete result.referenceName;
    return result;
  } catch {
    return {};
  }
}

/** 仅持久化非敏感的 3 项复用配置，自动白名单过滤任何多余键。 */
export function saveFlowAutoDefaults(
  input: Partial<{ projectUrl: string; referenceName: string; maxShots: number | string }>,
  storage?: StorageLike | null,
  longForm = false,
): Partial<FlowAutoStartInput> | null {
  const store = resolveDefaultStorage(storage);
  const existing = loadSavedFlowAutoDefaults(store, longForm);
  const next: Partial<FlowAutoStartInput> = { ...existing };

  if (typeof input.projectUrl === 'string') {
    const checked = validateFlowProjectUrl(input.projectUrl);
    if (checked.valid) {
      if (longForm && next.projectUrl !== checked.normalizedUrl) delete next.referenceName;
      next.projectUrl = checked.normalizedUrl;
    }
  }
  if (typeof input.referenceName === 'string') {
    const checked = validateFlowReferenceName(input.referenceName);
    if (checked.valid) next.referenceName = checked.normalized;
  }
  if (input.maxShots !== undefined) {
    const checked = validateFlowMaxShots(input.maxShots);
    if (checked.valid) next.maxShots = checked.value;
  }

  const sanitized: Partial<FlowAutoStartInput> = {};
  if (next.projectUrl !== undefined) sanitized.projectUrl = next.projectUrl;
  if (next.referenceName !== undefined) sanitized.referenceName = next.referenceName;
  if (next.maxShots !== undefined) sanitized.maxShots = next.maxShots;

  if (!Object.keys(sanitized).length) return null;
  if (store) {
    try {
      store.setItem(longForm ? LONG_FORM_STORAGE_KEY : FLOW_AUTO_STORAGE_KEY, JSON.stringify(sanitized));
    } catch {
      // ignore quota / privacy mode errors
    }
  }
  return sanitized;
}

export function createDefaultFlowAutoForm(storage?: StorageLike | null, longForm = false): FlowAutoConfigForm {
  const saved = loadSavedFlowAutoDefaults(storage, longForm);
  return {
    projectUrl: saved.projectUrl ?? '',
    referenceName: saved.referenceName ?? '',
    maxShots: String(saved.maxShots ?? FLOW_AUTO_DEFAULT_MAX_SHOTS),
  };
}

export function mergeFlowAutoFormFromStatus(
  current: FlowAutoConfigForm,
  status: FlowAutoStatus | null | undefined,
  userEdited: FlowAutoEditedFields,
  savedDefaults?: Partial<FlowAutoStartInput>,
): FlowAutoConfigForm {
  const statusUrl = status?.projectUrl?.trim() ? status.projectUrl : undefined;
  const statusRef = status?.referenceName?.trim() ? status.referenceName : undefined;
  const statusMax = typeof status?.maxShots === 'number' && status.maxShots >= FLOW_AUTO_MIN_SHOTS
    ? String(status.maxShots)
    : undefined;

  const nextProjectUrl = userEdited.projectUrl
    ? current.projectUrl
    : (statusUrl ?? (current.projectUrl || savedDefaults?.projectUrl || ''));
  const nextReferenceName = userEdited.referenceName
    ? current.referenceName
    : (statusRef ?? (current.referenceName || savedDefaults?.referenceName || ''));
  const nextMaxShots = userEdited.maxShots
    ? current.maxShots
    : (statusMax ?? (current.maxShots || String(savedDefaults?.maxShots ?? FLOW_AUTO_DEFAULT_MAX_SHOTS)));

  if (
    nextProjectUrl === current.projectUrl
    && nextReferenceName === current.referenceName
    && nextMaxShots === current.maxShots
  ) {
    return current;
  }
  return {
    projectUrl: nextProjectUrl,
    referenceName: nextReferenceName,
    maxShots: nextMaxShots,
  };
}

export function hasFlowAutoSavedConfig(status: FlowAutoStatus | null | undefined): boolean {
  if (!status) return false;
  return Boolean(
    status.projectUrl?.trim()
    && status.referenceName?.trim()
    && typeof status.maxShots === 'number'
    && Number.isSafeInteger(status.maxShots)
    && status.maxShots >= FLOW_AUTO_MIN_SHOTS,
  );
}

export function isFlowAutoConfigModifiedFromStatus(
  form: FlowAutoConfigForm,
  status: FlowAutoStatus | null | undefined,
): boolean {
  if (!hasFlowAutoSavedConfig(status) || !status) return false;
  const checked = validateFlowAutoConfig(form);
  if (!checked.valid || !checked.payload) return true;
  return (
    checked.payload.projectUrl !== status.projectUrl
    || checked.payload.referenceName !== status.referenceName
    || checked.payload.maxShots !== status.maxShots
  );
}

export function planFlowCreate(input: {
  flowStudioActive: boolean;
  target: FlowCreateTarget;
  topic: string;
  canAutoVoice: boolean;
  voiceLoading?: boolean;
  managed?: boolean;
  config: FlowAutoConfigForm;
}): FlowCreatePlan {
  const hasTopic = Boolean(input.topic.trim());
  if (!input.flowStudioActive || input.target === 'script') {
    return {
      target: 'script',
      runPrepareVoice: false,
      runStartFlowAuto: false,
      canSubmit: hasTopic,
      blockingReason: hasTopic ? '' : '请填写口播主题',
    };
  }

  if (input.target === 'voice') {
    if (!input.canAutoVoice) {
      return {
        target: 'voice',
        runPrepareVoice: true,
        runStartFlowAuto: false,
        canSubmit: false,
        blockingReason: input.voiceLoading
          ? '正在读取可用讲解声音…'
          : '请先选择本地克隆音色（或在模型管理启用火山配音）后再自动配音',
      };
    }
    return {
      target: 'voice',
      runPrepareVoice: true,
      runStartFlowAuto: false,
      canSubmit: hasTopic,
      blockingReason: hasTopic ? '' : '请填写口播主题',
    };
  }

  // target === 'auto_film'：前端绝不调用 prepareExplainerVoice，交由后端 FlowAutoService 自动补齐配音
  if (input.managed) {
    return {
      target: 'auto_film',
      runPrepareVoice: false,
      runStartFlowAuto: true,
      canSubmit: false,
      blockingReason: 'Google Flow 全自动制作仅限本机单用户模式，托管模式请改用先审稿或配音后手工回填',
    };
  }
  if (!input.canAutoVoice) {
    return {
      target: 'auto_film',
      runPrepareVoice: false,
      runStartFlowAuto: true,
      canSubmit: false,
      blockingReason: input.voiceLoading
        ? '正在读取可用讲解声音…'
        : '请先选择本地克隆音色（或在模型管理启用火山配音），再开启全自动到成片',
    };
  }

  const configCheck = validateFlowAutoConfig(input.config);
  if (!configCheck.valid || !configCheck.payload) {
    return {
      target: 'auto_film',
      runPrepareVoice: false,
      runStartFlowAuto: true,
      canSubmit: false,
      blockingReason: configCheck.firstIssue,
    };
  }

  if (!hasTopic) {
    return {
      target: 'auto_film',
      runPrepareVoice: false,
      runStartFlowAuto: true,
      canSubmit: false,
      blockingReason: '请填写口播主题',
      autoPayload: configCheck.payload,
    };
  }

  return {
    target: 'auto_film',
    runPrepareVoice: false,
    runStartFlowAuto: true,
    canSubmit: true,
    blockingReason: '',
    autoPayload: configCheck.payload,
  };
}

/** 严格按契约执行新建后的后续步骤：auto_film 绝不重复调用 prepareExplainerVoice。 */
export async function runFlowPostCreate(
  plan: FlowCreatePlan,
  created: Pick<ExplainerProject, 'id' | 'flowStudio' | 'scriptSource' | 'longFormIssue'>,
  deps: {
    prepareVoice: () => Promise<unknown>;
    startFlowAuto: (id: string, payload: FlowAutoStartInput) => Promise<FlowAutoStatus>;
    onSaveDefaults?: (payload: FlowAutoStartInput) => void;
  },
): Promise<{ notice: string; tone: 'ok' | 'info' }> {
  if (created.longFormIssue) {
    return { notice: '稿件已保存，自动制作已暂停。' + created.longFormIssue, tone: 'info' };
  }
  if (plan.runStartFlowAuto) {
    if (!created.flowStudio || created.scriptSource !== 'ai') {
      throw new Error('口播稿已保存，但文字模型未返回有效 AI 稿件或未开启 Flow 模式。请先核对稿件再启动全自动制作。');
    }
    if (!plan.autoPayload) {
      throw new Error(plan.blockingReason || 'Google Flow 全自动配置不完整，请核对后重试。');
    }
    deps.onSaveDefaults?.(plan.autoPayload);
    await deps.startFlowAuto(created.id, plan.autoPayload);
    return {
      notice: '口播稿已生成，已启动 16:9 Flow 全自动后台制作，正在进入项目查看实时进度。',
      tone: 'ok',
    };
  }

  if (plan.runPrepareVoice) {
    if (!created.flowStudio || created.scriptSource !== 'ai') {
      throw new Error('口播稿已保存。请先核对稿件和 Flow 模式，再合成配音。');
    }
    await deps.prepareVoice();
    return {
      notice: '配音已完成，请按镜头清单生成并导回 Flow 短片。',
      tone: 'ok',
    };
  }

  return {
    notice: created.scriptSource === 'ai' ? '口播脚本已生成' : '文字模型未返回有效脚本，已生成模板',
    tone: 'info',
  };
}

export function shouldRefreshProjectAfterFlowAutoPoll(
  prev: FlowAutoStatus | null,
  next: FlowAutoStatus,
): boolean {
  if (!prev) return false;
  if (next.completed > prev.completed) return true;
  if (next.state === 'completed' && prev.state !== 'completed') return true;
  if (prev.state === 'running' && next.state !== 'running') return true;
  if (prev.state === 'running' && next.state === 'running' && prev.total === 0 && next.total > 0) {
    return true;
  }
  return false;
}

export function shouldRefreshOnInitialFlowAutoStatus(
  status: FlowAutoStatus,
  summary: { readyShots: number; filmReady: boolean },
): boolean {
  if (status.state === 'completed' && !summary.filmReady) return true;
  if (status.completed > summary.readyShots) return true;
  return false;
}

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function pollFlowAutoStatus(params: {
  read: (signal: AbortSignal) => Promise<FlowAutoStatus>;
  signal: AbortSignal;
  initialStatus: FlowAutoStatus;
  onStatus: (status: FlowAutoStatus, shouldRefreshProject: boolean) => void | Promise<void>;
  onError?: (error: Error) => void;
  intervalMs?: number;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<FlowAutoStatus | undefined> {
  const intervalMs = params.intervalMs ?? FLOW_AUTO_POLL_INTERVAL_MS;
  const delay = params.delay ?? abortableDelay;
  let prev = params.initialStatus;

  while (!params.signal.aborted && prev.state === 'running') {
    await delay(intervalMs, params.signal);
    if (params.signal.aborted) return undefined;
    let next: FlowAutoStatus;
    try {
      next = await params.read(params.signal);
    } catch (err) {
      if (params.signal.aborted) return undefined;
      params.onError?.(err instanceof Error ? err : new Error(String(err)));
      continue;
    }
    if (params.signal.aborted) return undefined;
    const shouldRefresh = shouldRefreshProjectAfterFlowAutoPoll(prev, next);
    prev = next;
    await params.onStatus(next, shouldRefresh);
    if (next.state !== 'running') return next;
  }
  return prev;
}

export async function runWithFlowAutoDraftGuard<T>(options: {
  scriptDirty: boolean;
  saveDraft: () => Promise<ExplainerProject | null>;
  action: () => Promise<T>;
}): Promise<
  | { ok: true; result: T; savedProject?: ExplainerProject }
  | { ok: false; reason: 'save_failed'; message: string }
> {
  let savedProject: ExplainerProject | undefined;
  if (options.scriptDirty) {
    const saved = await options.saveDraft();
    if (!saved) {
      return {
        ok: false,
        reason: 'save_failed',
        message: '未保存的稿件或设置保存失败，已中止启动全自动制作，请先处理保存错误后重试。',
      };
    }
    savedProject = saved;
  }
  const result = await options.action();
  return { ok: true, result, savedProject };
}

const FLOW_AUTO_STAGE_LABELS: Record<string, string> = {
  idle: '未启动',
  init: '初始化',
  starting: '正在启动',
  checking: '检查项目与配置',
  voice: '补齐克隆配音',
  synthesizing: '补齐克隆配音',
  planning: '规划 Flow 短镜头',
  shots: '自动生成与回填镜头',
  generating: 'Google Flow 生成中',
  recovering: '断点恢复已提交镜头',
  uploading: '回填并对时短镜头',
  exporting: '合成 16:9 Flow 成片',
  rendering: '合成 16:9 Flow 成片',
  opening: '打开专用 Chrome',
  paused: '已暂停',
  completed: '已完成成片',
  failed: '执行失败',
};

export function formatFlowAutoStage(stage?: string): string {
  const trimmed = (stage || '').trim();
  if (!trimmed) return '待启动';
  return FLOW_AUTO_STAGE_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

export function flowAutoStateMeta(state?: FlowAutoState): { label: string; badgeClass: string } {
  switch (state) {
    case 'running':
      return { label: '自动制作中', badgeClass: 'job-running' };
    case 'paused':
      return { label: '已暂停（可断点恢复）', badgeClass: 'warn' };
    case 'completed':
      return { label: '✓ 已完成成片', badgeClass: 'ok' };
    case 'failed':
      return { label: '✕ 制作中断', badgeClass: 'fail' };
    default:
      return { label: '未启动', badgeClass: '' };
  }
}

export function computeFlowAutoProgress(
  status: FlowAutoStatus | null | undefined,
): { percent: number | null; indeterminate: boolean } {
  if (!status) return { percent: 0, indeterminate: false };
  if (status.total > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((status.completed / status.total) * 100)));
    return { percent: pct, indeterminate: false };
  }
  if (status.state === 'completed') return { percent: 100, indeterminate: false };
  if (status.state === 'running') return { percent: null, indeterminate: true };
  return { percent: 0, indeterminate: false };
}

export function getFlowAutoControlState(params: {
  status: FlowAutoStatus | null;
  scriptIssue?: string;
  configValidation: FlowAutoConfigValidation;
  needsVoiceSelection: boolean;
  managedUnavailable: boolean;
  otherBusy: boolean;
  actionBusy: string;
}) {
  const state = params.status?.state ?? 'idle';
  const isRunning = state === 'running';
  const hasSaved = hasFlowAutoSavedConfig(params.status);
  const canShowResume = (state === 'paused' || state === 'failed') && hasSaved;
  const busyLock = params.otherBusy || Boolean(params.actionBusy);

  let startDisabledReason = '';
  if (params.managedUnavailable) {
    startDisabledReason = 'Google Flow 全自动制作仅限本机单用户模式使用';
  } else if (isRunning) {
    startDisabledReason = '全自动任务正在运行中';
  } else if (busyLock) {
    startDisabledReason = '当前有正在执行的任务，请稍候';
  } else if (params.scriptIssue) {
    startDisabledReason = params.scriptIssue;
  } else if (params.needsVoiceSelection) {
    startDisabledReason = '仍有待配音段落，请先在上方选择本地克隆音色或在模型管理启用火山配音';
  } else if (!params.configValidation.valid) {
    startDisabledReason = params.configValidation.firstIssue;
  }

  let resumeDisabledReason = '';
  if (params.managedUnavailable) {
    resumeDisabledReason = 'Google Flow 全自动制作仅限本机单用户模式使用';
  } else if (isRunning) {
    resumeDisabledReason = '全自动任务正在运行中';
  } else if (busyLock) {
    resumeDisabledReason = '当前有正在执行的任务，请稍候';
  } else if (params.scriptIssue) {
    resumeDisabledReason = params.scriptIssue;
  } else if (!canShowResume) {
    resumeDisabledReason = '暂无可恢复的已保存配置';
  }

  return {
    isRunning,
    canShowResume,
    canStart: !startDisabledReason,
    canResume: canShowResume && !resumeDisabledReason,
    canStop: isRunning && !params.managedUnavailable && params.actionBusy !== 'stop',
    canOpenBrowser: !params.managedUnavailable && !isRunning && !busyLock,
    startDisabledReason,
    resumeDisabledReason,
  };
}

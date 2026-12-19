import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FLOW_AUTO_CREDIT_NOTICE,
  FLOW_AUTO_DEFAULT_MAX_SHOTS,
  FLOW_AUTO_STORAGE_KEY,
  FLOW_AUTO_URL_PLACEHOLDER,
  computeFlowAutoProgress,
  changeFlowProject,
  createDefaultFlowAutoForm,
  flowAutoStateMeta,
  formatFlowAutoStage,
  getFlowAutoControlState,
  isFlowAutoConfigModifiedFromStatus,
  loadSavedFlowAutoDefaults,
  mergeFlowAutoFormFromStatus,
  planFlowCreate,
  pollFlowAutoStatus,
  runFlowPostCreate,
  runWithFlowAutoDraftGuard,
  saveFlowAutoDefaults,
  shouldRefreshOnInitialFlowAutoStatus,
  shouldRefreshProjectAfterFlowAutoPoll,
  validateFlowAutoConfig,
  validateFlowMaxShots,
  validateFlowProjectUrl,
  validateFlowReferenceName,
} from '../src/explainer-flow-auto.ts';

const VALID_UUID = '123e4567-e89b-12d3-a456-426614174000';
const VALID_NEW_URL = `https://flow.google.com/project/${VALID_UUID}`;
const VALID_LEGACY_URL = `https://labs.google/fx/tools/flow/project/${VALID_UUID}`;
const VALID_LEGACY_LANG_URL = `https://labs.google/fx/zh-cn/tools/flow/project/${VALID_UUID}`;

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map);
    },
  };
}

test('Google Flow 网址校验：优先支持 flow.google.com 新格式并严格兼容 labs.google 旧格式', () => {
  assert.equal(FLOW_AUTO_URL_PLACEHOLDER, 'https://flow.google.com/project/<uuid>');
  assert.match(FLOW_AUTO_CREDIT_NOTICE, /Veo 3\.1 Lite.*10 点/);

  const validCases = [
    [VALID_NEW_URL, VALID_NEW_URL],
    [`${VALID_NEW_URL}/`, VALID_NEW_URL],
    [`  HTTPS://FLOW.GOOGLE.COM/project/${VALID_UUID}/  `, VALID_NEW_URL],
    [VALID_LEGACY_URL, VALID_LEGACY_URL],
    [`${VALID_LEGACY_URL}/`, VALID_LEGACY_URL],
    [VALID_LEGACY_LANG_URL, VALID_LEGACY_LANG_URL],
    [`${VALID_LEGACY_LANG_URL}/`, VALID_LEGACY_LANG_URL],
    [`https://labs.google/fx/en-US/tools/flow/project/${VALID_UUID}`, `https://labs.google/fx/en-US/tools/flow/project/${VALID_UUID}`],
    [`https://labs.google/fx/zh/tools/flow/project/${VALID_UUID}`, `https://labs.google/fx/zh/tools/flow/project/${VALID_UUID}`],
  ];

  for (const [input, expected] of validCases) {
    const res = validateFlowProjectUrl(input);
    assert.equal(res.valid, true, `预期合法却被拒绝: ${input}`);
    if (res.valid) assert.equal(res.normalizedUrl, expected);
  }
});

test('Google Flow 网址校验：严格拒绝非法协议、域名/子域、端口（含 :443）、账密、query/hash、路径穿越与异常后缀', () => {
  const invalidCases = [
    '',
    '   ',
    `http://flow.google.com/project/${VALID_UUID}`,
    `http://labs.google/fx/tools/flow/project/${VALID_UUID}`,
    `javascript:alert(1)//https://flow.google.com/project/${VALID_UUID}`,
    `https://sub.flow.google.com/project/${VALID_UUID}`,
    `https://flow.google.com.evil.com/project/${VALID_UUID}`,
    `https://labs.google.com/fx/tools/flow/project/${VALID_UUID}`,
    `https://flow.google.com:443/project/${VALID_UUID}`,
    `https://labs.google:443/fx/tools/flow/project/${VALID_UUID}`,
    `https://flow.google.com:8443/project/${VALID_UUID}`,
    `https://user:pass@flow.google.com/project/${VALID_UUID}`,
    `https://user@labs.google/fx/tools/flow/project/${VALID_UUID}`,
    `${VALID_NEW_URL}?tab=1`,
    `${VALID_NEW_URL}?`,
    `${VALID_NEW_URL}#section`,
    `${VALID_NEW_URL}#`,
    `${VALID_NEW_URL}//`,
    `${VALID_NEW_URL}/edit`,
    `${VALID_LEGACY_URL}/extra`,
    `https://flow.google.com/foo/../project/${VALID_UUID}`,
    `https://flow.google.com/project/./${VALID_UUID}`,
    `https://flow.google.com/project\\${VALID_UUID}`,
    `${VALID_NEW_URL}%20`,
    `${VALID_NEW_URL}\n`,
    'https://flow.google.com/project/not-a-valid-uuid',
    `https://flow.google.com/PROJECT/${VALID_UUID}`,
    `https://labs.google/fx/123/tools/flow/project/${VALID_UUID}`,
    `https://labs.google/fx/zh-cn/en-us/tools/flow/project/${VALID_UUID}`,
  ];

  for (const input of invalidCases) {
    const res = validateFlowProjectUrl(input);
    assert.equal(res.valid, false, `预期拒绝却被放行: ${input}`);
  }

  // 空值与格式错误提示优先展示新网址格式
  const emptyRes = validateFlowProjectUrl('');
  assert.equal(emptyRes.valid, false);
  if (!emptyRes.valid) assert.match(emptyRes.error, /flow\.google\.com\/project\/<uuid>/);

  const badDomainRes = validateFlowProjectUrl(`https://example.com/project/${VALID_UUID}`);
  assert.equal(badDomainRes.valid, false);
  if (!badDomainRes.valid) {
    assert.match(badDomainRes.error, /flow\.google\.com\/project\/<uuid>/);
    assert.match(badDomainRes.error, /labs\.google/);
  }
});

test('3 项配置校验：参考图素材名与最大生成次数边界完整且输出仅含 3 个白名单字段', () => {
  assert.equal(validateFlowReferenceName('  主讲人_科技工作室.png  ').valid, true);
  assert.equal(validateFlowReferenceName('').valid, false);
  assert.equal(validateFlowReferenceName('   ').valid, false);
  assert.equal(validateFlowReferenceName('a'.repeat(121)).valid, false);
  assert.equal(validateFlowReferenceName('a'.repeat(120)).valid, true);
  assert.equal(validateFlowReferenceName('hero\nname').valid, false);
  assert.equal(validateFlowReferenceName('hero\tname').valid, false);
  assert.equal(validateFlowReferenceName('hero\x00name').valid, false);

  assert.deepEqual(validateFlowMaxShots(1), { valid: true, value: 1 });
  assert.deepEqual(validateFlowMaxShots('100'), { valid: true, value: 100 });
  assert.deepEqual(validateFlowMaxShots(' 20 '), { valid: true, value: 20 });
  for (const bad of [0, -1, 101, 1.5, NaN, Infinity, '', '0', '-5', '101', '1.5', '1e2', '20abc']) {
    assert.equal(validateFlowMaxShots(bad).valid, false, `预期拒绝 maxShots=${String(bad)}`);
  }

  const ok = validateFlowAutoConfig({
    projectUrl: `${VALID_NEW_URL}/`,
    referenceName: '  presenter.png ',
    maxShots: '15',
  });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.payload, {
    projectUrl: VALID_NEW_URL,
    referenceName: 'presenter.png',
    maxShots: 15,
  });
  assert.deepEqual(Object.keys(ok.payload), ['projectUrl', 'referenceName', 'maxShots']);
});

test('localStorage 跨项目复用：仅存非敏感 3 项，剥离多余凭据键，不覆盖用户正在编辑的字段', () => {
  const store = memoryStorage();
  const saved = saveFlowAutoDefaults(
    {
      projectUrl: `${VALID_NEW_URL}/`,
      referenceName: '  主讲人参考图.png ',
      maxShots: '12',
      token: 'secret-should-never-persist',
      cookie: 'session=abc',
      password: '123',
    },
    store,
  );
  assert.deepEqual(saved, {
    projectUrl: VALID_NEW_URL,
    referenceName: '主讲人参考图.png',
    maxShots: 12,
  });
  const rawJson = store.getItem(FLOW_AUTO_STORAGE_KEY);
  assert.ok(rawJson);
  assert.doesNotMatch(rawJson, /secret|cookie|password|token/i);

  const prefill = createDefaultFlowAutoForm(store);
  assert.deepEqual(prefill, {
    projectUrl: VALID_NEW_URL,
    referenceName: '主讲人参考图.png',
    maxShots: '12',
  });

  // 损坏 JSON 或非法值安全忽略
  const badStore = memoryStorage({ [FLOW_AUTO_STORAGE_KEY]: '{not-json' });
  assert.deepEqual(loadSavedFlowAutoDefaults(badStore), {});
  assert.deepEqual(createDefaultFlowAutoForm(badStore), {
    projectUrl: '',
    referenceName: '',
    maxShots: String(FLOW_AUTO_DEFAULT_MAX_SHOTS),
  });

  // 服务端配置回填未编辑字段，但绝不覆盖用户正在编辑的输入
  const merged = mergeFlowAutoFormFromStatus(
    { projectUrl: 'https://typing', referenceName: '', maxShots: '20' },
    {
      state: 'paused',
      stage: 'shots',
      message: '已暂停',
      completed: 1,
      total: 3,
      submitted: 1,
      projectUrl: VALID_LEGACY_URL,
      referenceName: 'server_ref.png',
      maxShots: 8,
    },
    { projectUrl: true },
    saved,
  );
  assert.deepEqual(merged, {
    projectUrl: 'https://typing',
    referenceName: 'server_ref.png',
    maxShots: '8',
  });
  assert.equal(
    isFlowAutoConfigModifiedFromStatus(
      { projectUrl: VALID_LEGACY_URL, referenceName: 'server_ref.png', maxShots: '8' },
      { state: 'paused', stage: 'shots', message: '', completed: 1, total: 3, submitted: 1, projectUrl: VALID_LEGACY_URL, referenceName: 'server_ref.png', maxShots: 8 },
    ),
    false,
  );
});

test('新建模式计划与执行：auto_film 跳过前端配音防重复合成，校验通过后直接调 startFlowAuto', async () => {
  const validConfig = { projectUrl: VALID_NEW_URL, referenceName: 'host.png', maxShots: '18' };

  // 未选讲解声音时阻断 auto_film
  const noVoice = planFlowCreate({
    flowStudioActive: true,
    target: 'auto_film',
    topic: '测试主题',
    canAutoVoice: false,
    config: validConfig,
  });
  assert.equal(noVoice.canSubmit, false);
  assert.equal(noVoice.runPrepareVoice, false);
  assert.equal(noVoice.runStartFlowAuto, true);
  assert.match(noVoice.blockingReason, /克隆音色|火山配音/);

  // 网址非法时阻断 auto_film
  const badUrl = planFlowCreate({
    flowStudioActive: true,
    target: 'auto_film',
    topic: '测试主题',
    canAutoVoice: true,
    config: { ...validConfig, projectUrl: 'http://evil.com/project/1' },
  });
  assert.equal(badUrl.canSubmit, false);
  assert.match(badUrl.blockingReason, /https/);

  // 托管模式阻断 auto_film
  const managedPlan = planFlowCreate({
    flowStudioActive: true,
    target: 'auto_film',
    topic: '测试主题',
    canAutoVoice: true,
    managed: true,
    config: validConfig,
  });
  assert.equal(managedPlan.canSubmit, false);
  assert.match(managedPlan.blockingReason, /本机单用户/);

  // 合法 auto_film：绝不调 prepareVoice，检查 created.flowStudio && created.scriptSource === 'ai' 后直调 startFlowAuto
  const readyPlan = planFlowCreate({
    flowStudioActive: true,
    target: 'auto_film',
    topic: '16:9 实测教程',
    canAutoVoice: true,
    config: validConfig,
  });
  assert.equal(readyPlan.canSubmit, true);
  assert.equal(readyPlan.runPrepareVoice, false);
  assert.equal(readyPlan.runStartFlowAuto, true);

  const calls = [];
  const res = await runFlowPostCreate(
    readyPlan,
    { id: 'proj_1', flowStudio: true, scriptSource: 'ai' },
    {
      prepareVoice: async () => {
        calls.push('prepareVoice');
      },
      startFlowAuto: async (id, payload) => {
        calls.push(['startFlowAuto', id, payload]);
        return { state: 'running', stage: 'voice', message: '启动成功', completed: 0, total: 0, submitted: 0 };
      },
      onSaveDefaults: (payload) => {
        calls.push(['saveDefaults', payload]);
      },
    },
  );
  assert.equal(res.tone, 'ok');
  assert.deepEqual(calls, [
    ['saveDefaults', { projectUrl: VALID_NEW_URL, referenceName: 'host.png', maxShots: 18 }],
    ['startFlowAuto', 'proj_1', { projectUrl: VALID_NEW_URL, referenceName: 'host.png', maxShots: 18 }],
  ]);

  // 模板稿或非 flowStudio 时拒绝启动后台任务
  await assert.rejects(
    runFlowPostCreate(
      readyPlan,
      { id: 'proj_2', flowStudio: true, scriptSource: 'fallback' },
      {
        prepareVoice: async () => { throw new Error('不应调用配音'); },
        startFlowAuto: async () => { throw new Error('fallback 稿不应启动'); },
      },
    ),
    /AI 稿件|Flow 模式/,
  );

  // 原有 voice 选项仍调用 prepareVoice 且绝不调用 startFlowAuto
  const voicePlan = planFlowCreate({
    flowStudioActive: true,
    target: 'voice',
    topic: '测试主题',
    canAutoVoice: true,
    config: { projectUrl: '', referenceName: '', maxShots: '20' },
  });
  assert.equal(voicePlan.canSubmit, true);
  assert.equal(voicePlan.runPrepareVoice, true);
  assert.equal(voicePlan.runStartFlowAuto, false);
  const voiceCalls = [];
  await runFlowPostCreate(
    voicePlan,
    { id: 'proj_3', flowStudio: true, scriptSource: 'ai' },
    {
      prepareVoice: async () => { voiceCalls.push('prepareVoice'); },
      startFlowAuto: async () => { throw new Error('voice 模式不应调 startFlowAuto'); },
    },
  );
  assert.deepEqual(voiceCalls, ['prepareVoice']);
});

test('轮询、自动刷新判定与卸载清理：进度推进和成片完成触发刷新，瞬断重试，abort 立即停止', async () => {
  const base = { state: 'running', stage: 'shots', message: '进行中', completed: 0, total: 2, submitted: 1 };
  assert.equal(shouldRefreshProjectAfterFlowAutoPoll(null, base), false);
  assert.equal(shouldRefreshProjectAfterFlowAutoPoll(base, { ...base }), false);
  assert.equal(shouldRefreshProjectAfterFlowAutoPoll(base, { ...base, completed: 1 }), true);
  assert.equal(shouldRefreshProjectAfterFlowAutoPoll({ ...base, total: 0 }, { ...base, total: 3 }), true);
  assert.equal(shouldRefreshProjectAfterFlowAutoPoll(base, { ...base, state: 'completed', completed: 2 }), true);
  assert.equal(shouldRefreshProjectAfterFlowAutoPoll(base, { ...base, state: 'paused' }), true);
  assert.equal(shouldRefreshProjectAfterFlowAutoPoll(base, { ...base, state: 'failed' }), true);
  assert.equal(shouldRefreshOnInitialFlowAutoStatus({ ...base, state: 'completed', completed: 2 }, { readyShots: 2, filmReady: false }), true);
  assert.equal(shouldRefreshOnInitialFlowAutoStatus({ ...base, state: 'completed', completed: 2 }, { readyShots: 2, filmReady: true }), false);

  // 模拟完整轮询过程（含 1 次瞬时网络失败 + 镜头完成 + 成片完成）
  const queue = [
    () => { throw new Error('瞬时网络波动'); },
    () => ({ ...base, completed: 0 }),
    () => ({ ...base, completed: 1, current: '01_hook_s1.mp4' }),
    () => ({ ...base, state: 'completed', stage: 'completed', completed: 2, message: '已生成成片' }),
  ];
  const seen = [];
  const errors = [];
  const controller = new AbortController();
  const finalStatus = await pollFlowAutoStatus({
    read: async () => queue.shift()(),
    signal: controller.signal,
    initialStatus: base,
    delay: async () => {},
    onStatus: (status, shouldRefresh) => {
      seen.push([status.state, status.completed, shouldRefresh]);
    },
    onError: (err) => errors.push(err.message),
  });
  assert.equal(finalStatus?.state, 'completed');
  assert.deepEqual(errors, ['瞬时网络波动']);
  assert.deepEqual(seen, [
    ['running', 0, false],
    ['running', 1, true],
    ['completed', 2, true],
  ]);

  // 切换项目或卸载时 abort 立即终止，不再继续轮询
  const abortController = new AbortController();
  let reads = 0;
  const abortedResult = await pollFlowAutoStatus({
    read: async () => {
      reads += 1;
      abortController.abort();
      return { ...base, completed: 1 };
    },
    signal: abortController.signal,
    initialStatus: base,
    delay: async () => {},
    onStatus: () => {
      throw new Error('已 abort 后不应回调 onStatus');
    },
  });
  assert.equal(abortedResult, undefined);
  assert.equal(reads, 1);
});

test('未保存编辑保护：scriptDirty 时先自动保存，保存失败则中止且不触发后台启动', async () => {
  const order = [];
  const ok = await runWithFlowAutoDraftGuard({
    scriptDirty: true,
    saveDraft: async () => {
      order.push('save');
      return { id: 'p1', updatedAt: '2' };
    },
    action: async () => {
      order.push('start');
      return { state: 'running' };
    },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(order, ['save', 'start']);

  const failedOrder = [];
  const aborted = await runWithFlowAutoDraftGuard({
    scriptDirty: true,
    saveDraft: async () => {
      failedOrder.push('save_failed');
      return null;
    },
    action: async () => {
      failedOrder.push('should_not_run');
      return { state: 'running' };
    },
  });
  assert.equal(aborted.ok, false);
  if (!aborted.ok) {
    assert.equal(aborted.reason, 'save_failed');
    assert.match(aborted.message, /保存失败/);
  }
  assert.deepEqual(failedOrder, ['save_failed']);

  // 未修改草稿时不额外触发保存
  let savedCount = 0;
  const clean = await runWithFlowAutoDraftGuard({
    scriptDirty: false,
    saveDraft: async () => {
      savedCount += 1;
      return { id: 'p1' };
    },
    action: async () => 'started',
  });
  assert.equal(clean.ok, true);
  assert.equal(savedCount, 0);
});

test('控制按钮状态、进度条与阶段格式化准确反映 running / paused / failed / completed', () => {
  const valid = validateFlowAutoConfig({ projectUrl: VALID_NEW_URL, referenceName: 'hero.png', maxShots: '10' });

  const runningCtrl = getFlowAutoControlState({
    status: { state: 'running', stage: 'generating', message: '生成中', completed: 1, total: 4, submitted: 2 },
    configValidation: valid,
    needsVoiceSelection: false,
    managedUnavailable: false,
    otherBusy: false,
    actionBusy: '',
  });
  assert.equal(runningCtrl.isRunning, true);
  assert.equal(runningCtrl.canStart, false);
  assert.equal(runningCtrl.canStop, true);
  assert.equal(runningCtrl.canOpenBrowser, false);

  const pausedCtrl = getFlowAutoControlState({
    status: {
      state: 'paused',
      stage: 'paused',
      message: '已暂停',
      completed: 1,
      total: 4,
      submitted: 2,
      projectUrl: VALID_NEW_URL,
      referenceName: 'hero.png',
      maxShots: 10,
    },
    configValidation: valid,
    needsVoiceSelection: false,
    managedUnavailable: false,
    otherBusy: false,
    actionBusy: '',
  });
  assert.equal(pausedCtrl.canShowResume, true);
  assert.equal(pausedCtrl.canResume, true);
  assert.equal(pausedCtrl.canStart, true);
  assert.equal(pausedCtrl.canOpenBrowser, true);

  const needVoiceCtrl = getFlowAutoControlState({
    status: { state: 'idle', stage: 'idle', message: '', completed: 0, total: 0, submitted: 0 },
    configValidation: valid,
    needsVoiceSelection: true,
    managedUnavailable: false,
    otherBusy: false,
    actionBusy: '',
  });
  assert.equal(needVoiceCtrl.canStart, false);
  assert.match(needVoiceCtrl.startDisabledReason, /克隆音色|火山配音/);

  assert.deepEqual(computeFlowAutoProgress({ state: 'running', stage: 'voice', message: '', completed: 0, total: 0, submitted: 0 }), {
    percent: null,
    indeterminate: true,
  });
  assert.deepEqual(computeFlowAutoProgress({ state: 'running', stage: 'shots', message: '', completed: 2, total: 4, submitted: 2 }), {
    percent: 50,
    indeterminate: false,
  });
  assert.equal(formatFlowAutoStage('exporting'), '合成 16:9 Flow 成片');
  assert.equal(formatFlowAutoStage('自定义阶段'), '自定义阶段');
  assert.equal(flowAutoStateMeta('completed').badgeClass, 'ok');
});

test('本人首帧与旧试片配置隔离，切换工程不沿用另一张图', () => {
  const store = memoryStorage();
  saveFlowAutoDefaults({ projectUrl: VALID_NEW_URL, referenceName: 'old.png', maxShots: 5 }, store);
  assert.equal(createDefaultFlowAutoForm(store, true).referenceName, '');
  saveFlowAutoDefaults({ projectUrl: VALID_NEW_URL, referenceName: 'approved.png', maxShots: 7 }, store, true);
  const form = createDefaultFlowAutoForm(store, true);
  assert.equal(form.referenceName, 'approved.png');
  assert.equal(form.maxShots, '7');
  assert.equal(changeFlowProject(form, VALID_NEW_URL + '/', true).referenceName, 'approved.png');
  assert.equal(changeFlowProject(form, VALID_LEGACY_URL, true).referenceName, '');
  assert.equal(createDefaultFlowAutoForm(store).referenceName, 'old.png');
  saveFlowAutoDefaults({ projectUrl: VALID_LEGACY_URL }, store, true);
  assert.equal(createDefaultFlowAutoForm(store, true).referenceName, '');
});

test('长篇稿件未过审时保留草稿，不启动配音和付费流程', async () => {
  const stop = () => assert.fail('缺少合格的片头时不应继续');
  for (const plan of [{ runStartFlowAuto: true }, { runPrepareVoice: true }]) {
    const result = await runFlowPostCreate(plan, {
      flowStudio: true, scriptSource: 'ai', longFormIssue: '首镜必须出镜提问',
    }, { prepareVoice: stop, startFlowAuto: stop, onSaveDefaults: stop });
    assert.match(result.notice, /首镜必须出镜提问/);
  }
});

test('已保存稿件的审核提示同时阻止启动和断点提交，保留浏览器设置入口', () => {
  const payload = { projectUrl: VALID_NEW_URL, referenceName: 'primary.png', maxShots: 5 };
  const state = getFlowAutoControlState({
    status: { ...payload, state: 'paused' }, configValidation: validateFlowAutoConfig(payload),
    scriptIssue: '出镜不到 40 秒', needsVoiceSelection: false, managedUnavailable: false, otherBusy: false, actionBusy: '',
  });
  assert.equal(state.canResume, false);
  assert.equal(state.canStart, false);
  assert.equal(state.canOpenBrowser, true);
  assert.match(state.startDisabledReason, /40 秒/);
  assert.match(state.resumeDisabledReason, /40 秒/);
});

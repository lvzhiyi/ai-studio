import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContext } from 'playwright-core';
import { FlowBrowser, flowProjectUrl, type FlowRequest } from './flow-browser';

// No real browser, account, network or wall-clock polling in this suite.
jest.mock('playwright-core', () => ({ chromium: { launchPersistentContext: jest.fn() } }));
jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn() }));

const uuid = 'abc00000-0000-4000-8000-000000000001';
const projectUrl = 'https://flow.google.com/project/' + uuid;
const editUrl = projectUrl + '/edit/20000000-0000-4000-8000-000000000002';
const referenceName = 'studio-presenter.png';
const key = 'abc12345678901234567';
const tag = 'FS' + createHash('sha256').update(JSON.stringify([projectUrl, referenceName, key])).digest('hex').slice(0, 20);
const mp4 = Buffer.from('0000ftypisom0000');
const launch = jest.mocked(chromium.launchPersistentContext);

class Control {
  constructor(public text = '') {}
  checked = false;
  first() { return this; }
  filter() { return this; }
  innerText = jest.fn(async () => this.text);
  fill = jest.fn(async (text: string) => { this.text = text; });
  click = jest.fn(async () => { this.checked = true; });
  press = jest.fn(async () => {});
  waitFor = jest.fn(async () => {});
  count = jest.fn(async () => 1);
  getAttribute = jest.fn(async () => String(this.checked));
  isChecked = jest.fn(async () => this.checked);
  isVisible = jest.fn(async () => true);
  isEnabled = jest.fn(async () => true);
}

function fixture(dir: string) {
  const path = join(dir, 'original.mp4');
  writeFileSync(path, mp4);
  const file = { path: jest.fn(async () => path), delete: jest.fn(async () => rmSync(path)) };
  const ac = new AbortController();
  const input: FlowRequest = {
    projectUrl, referenceName, key, prompt: '只说这一句。', durationSec: 3.5, recoverOnly: false,
    signal: ac.signal, beforeSubmit: jest.fn(async () => {}),
  };
  let url = 'about:blank';
  const model = new Control('Omni 1.2 Flash');
  const lite = new Control('Veo 3.1 - Lite');
  lite.click.mockImplementation(async () => { model.text = lite.text + '\narrow_drop_down'; });
  const clear = new Control();
  clear.isVisible.mockResolvedValue(false);
  const summary = new Control('视频 · 720p · 8 秒\ncrop_16_9\nx1');
  const price = new Control('10 个点数');
  const editor = new Control();
  const history = new Control(input.prompt + '\n制作编号 ' + tag);
  const submit = new Control();
  const exact = new Control();
  const tile = new Control();
  tile.click.mockImplementation(async () => { url = editUrl; });
  const original = new Control();
  const radios = { '视频': new Control(), '帧': new Control(), '16:9': new Control(), x1: new Control() };
  const roles: Record<string, Record<string, Control>> = {
    button: {
      '选择模型系列': model, '开始生成': submit, '清除提示': clear, '设置触发器': summary,
      '开始': new Control(), '结束': new Control(), '添加到提示': new Control(),
      '搜索': new Control(), '下载媒体内容': new Control(),
    },
    textbox: { '您希望创作什么？': editor, '搜索资源': new Control(), '搜索': new Control() },
    radio: radios, link: { '10 个点数': price }, menuitem: { 'Veo 3.1 - Lite': lite, '720p 原始尺寸': original },
    img: { '生成的视频缩略图': tile, '素材图片': new Control() },
    option: { [referenceName]: new Control() }, progressbar: { '': new Control() }, listbox: { '': new Control() },
  };
  const getByRole = (role: string, opts?: { name: RegExp | string }) => {
    const name = opts?.name ?? '';
    const matches = Object.entries(roles[role]).filter(([s]) => typeof name === 'string' ? name === s : name.test(s));
    if (matches.length !== 1) throw new Error('模拟页面没有唯一的控件 ' + role);
    return matches[0][1];
  };
  const page = {
    url: () => url, isClosed: jest.fn(() => false), setDefaultTimeout: jest.fn(), bringToFront: jest.fn(),
    goto: jest.fn(async (target: string) => { url = target; }),
    getByRole, getByText: () => exact,
    locator: (selector: string) => selector === 'flow-base-prompt-box' ? { getByRole } : history,
    waitForURL: jest.fn(async (matches: (target: URL) => boolean) => {
      if (!matches(new URL(url))) throw new Error('未进入编辑页');
    }),
    waitForEvent: jest.fn(async () => file),
  };
  let closed: () => void;
  const ctx = {
    pages: jest.fn(() => [page]), newPage: jest.fn(async () => page),
    once: jest.fn((_event: string, cb: () => void) => { closed = cb; }),
    close: jest.fn(async () => closed()),
  };
  launch.mockResolvedValue(ctx as unknown as BrowserContext);
  return {
    page, ctx, input, ac, editor, submit, radios, clear, summary, price, lite, model, exact, tile,
    history, original, roles, file, path, navigate: (target: string) => { url = target; },
  };
}

describe('Google Flow 项目链接', () => {
  test('兼容新版和旧版项目首页，按 UUID 规范化', () => {
    for (const prefix of ['flow.google.com/', 'labs.google/fx/tools/flow/', 'labs.google/fx/zh-cn/tools/flow/']) {
      expect(flowProjectUrl('https://' + prefix + 'project/' + uuid.toUpperCase() + '/')).toBe(projectUrl);
    }
  });

  test.each([
    projectUrl.replace('https:', 'http:'), projectUrl.replace('.com', '.com.evil.example'),
    projectUrl.replace('flow.', 'user@flow.'), projectUrl.replace('.com', '.com:443'),
    projectUrl + '#id', projectUrl + '?token=foo', projectUrl + '/../other', editUrl,
    'https://labs.google/fx/tools/flow/project/not-a-project', 'file:///project/' + uuid,
  ])('拒绝非项目主页 %s', url => {
    expect(() => flowProjectUrl(url)).toThrow(/项目主页/);
  });
});

describe('Flow 专用窗口与短镜头任务', () => {
  let dir: string;
  let browser: FlowBrowser;
  let f: ReturnType<typeof fixture>;
  const generate = (overrides: Partial<FlowRequest> = {}) => browser.generate({ ...f.input, ...overrides });

  beforeEach(() => {
    jest.resetAllMocks();
    dir = mkdtempSync(join(tmpdir(), 'flow-ui-'));
    jest.replaceProperty(process, 'env', { ...process.env, EXPLAINER_DATA_DIR: dir, STUDIO_MANAGED: '0' });
    browser = new FlowBrowser();
    f = fixture(dir);
  });
  afterEach(async () => {
    await browser.onModuleDestroy();
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  test('仅用独立用户目录，不接管已有标签，窗口关闭后可重新建立', async () => {
    f.navigate('https://unrelated.example/');
    await browser.open();
    const profile = join(dir, 'flow-chrome');
    expect(launch).toHaveBeenCalledWith(profile, expect.objectContaining({
      channel: 'chrome', headless: false, acceptDownloads: true, chromiumSandbox: true,
    }));
    expect(statSync(profile).mode & 0o077).toBe(0);
    expect(f.ctx.newPage).toHaveBeenCalledTimes(1);
    expect(f.page.url()).toBe('https://flow.google.com/');
    await browser.open(projectUrl);
    expect(f.page.url()).toBe(projectUrl);
    expect(launch).toHaveBeenCalledTimes(1);
    f.page.isClosed.mockReturnValueOnce(true);
    await browser.open();
    expect(f.ctx.newPage).toHaveBeenCalledTimes(2);
    await f.ctx.close();
    await browser.open();
    expect(launch).toHaveBeenCalledTimes(2);
  });

  test('托管环境、非法项目和已停止任务都不能启动浏览器', async () => {
    process.env.STUDIO_MANAGED = '1';
    await expect(generate()).rejects.toThrow(/单用户/);
    await expect(browser.open(editUrl)).rejects.toThrow(/项目主页/);
    await expect(generate({ projectUrl: editUrl })).rejects.toThrow(/项目主页/);
    f.ac.abort();
    await expect(generate()).rejects.toThrow(/已停止/);
    expect(launch).not.toHaveBeenCalled();
  });

  test('启动失败不泄漏异常原文，可以重试', async () => {
    launch.mockRejectedValueOnce(new Error('PRIVATE-DETAIL'));
    await expect(browser.open()).rejects.toThrow(/^无法打开专用 Chrome[^A-Z]+Google Chrome、网络和登录状态。$/);
    await browser.open();
    expect(launch).toHaveBeenCalledTimes(2);
  });

  test('先检查首帧和价格，先写提交记录再点一次，凭编号下载原尺寸，下载后清理', async () => {
    const task = generate();
    await expect(browser.open()).rejects.toThrow(/运行中/);
    await expect(generate()).rejects.toThrow(/已有任务/);
    await expect(task).resolves.toEqual(mp4);
    expect(f.lite.click).toHaveBeenCalledTimes(1);
    for (const radio of Object.values(f.radios)) expect(radio.checked).toBe(true);
    expect(f.price.innerText).toHaveBeenCalledTimes(2);
    expect(f.roles.textbox['搜索资源'].fill).toHaveBeenCalledWith(referenceName);
    expect(f.roles.option[referenceName].click).toHaveBeenCalledTimes(1);
    expect(f.editor.text).toContain(f.input.prompt + '\n制作编号 ' + tag);
    expect(f.input.beforeSubmit).toHaveBeenCalledTimes(1);
    expect(f.submit.click).toHaveBeenCalledTimes(1);
    expect(jest.mocked(f.input.beforeSubmit).mock.invocationCallOrder[0]).toBeLessThan(f.submit.click.mock.invocationCallOrder[0]);
    expect(f.roles.textbox['搜索'].fill).toHaveBeenCalledWith(tag);
    expect(f.original.click).toHaveBeenCalledTimes(1);
    expect(f.file.delete).toHaveBeenCalledTimes(1);
  });

  test('长片从空的开始帧添加唯一同名素材，设置复核后保持同一图像', async () => {
    const frame = f.roles.img['素材图片'];
    frame.count.mockResolvedValueOnce(0);
    frame.getAttribute.mockResolvedValue('blob:presenter');
    await expect(generate({ strictFirstFrame: true })).resolves.toEqual(mp4);
    expect(f.roles.button['开始'].click).toHaveBeenCalledTimes(1);
    expect(f.roles.button['结束'].click).not.toHaveBeenCalled();
    expect(frame.getAttribute).toHaveBeenCalledTimes(2);
    expect(f.submit.click).toHaveBeenCalledTimes(1);
  });

  test.each(['已有素材', '缺少图片源', '多个素材', '图片被换'])('长片 %s 时拦截付款', async reason => {
    const frame = f.roles.img['素材图片'];
    if (reason !== '已有素材') frame.count.mockResolvedValueOnce(0);
    if (reason === '缺少图片源') frame.getAttribute.mockResolvedValue('');
    if (reason === '多个素材') frame.count.mockResolvedValueOnce(2);
    if (reason === '图片被换') frame.getAttribute.mockResolvedValueOnce('blob:A').mockResolvedValueOnce('blob:B');
    await expect(generate({ strictFirstFrame: true })).rejects.toThrow(/首帧/);
    expect(f.input.beforeSubmit).not.toHaveBeenCalled();
    expect(f.submit.click).not.toHaveBeenCalled();
  });

  test.each([{ prompt: ' ' }, { referenceName: '' }, { key: 'wrong' }, { durationSec: 0 }, { durationSec: 7.51 }])(
    '输入非法时不导航也不提交 %j', async invalid => {
      await expect(generate(invalid)).rejects.toThrow(/镜头参数/);
      expect(f.page.goto).not.toHaveBeenCalled();
    },
  );

  test.each<[string, (s: ReturnType<typeof fixture>) => void, RegExp]>([
    ['已有内容', s => { s.editor.text = '上次的草稿'; }, /草稿/],
    ['已有素材', s => { s.clear.isVisible.mockResolvedValue(true); }, /草稿/],
    ['无法选择单条', s => { s.radios.x1.isChecked.mockResolvedValue(false); }, /生成数量/],
    ['首次报价超限', s => { s.price.text = '11 个点数'; }, /超过 10 点/],
    ['首帧导致涨价', s => { s.price.innerText.mockResolvedValueOnce('5 点数').mockResolvedValueOnce('20 点数'); }, /超过 10 点/],
    ['模型未切换', s => { s.lite.click.mockResolvedValue(undefined); }, /Veo 3.1 Lite/],
    ['同名首帧', s => { s.roles.option[referenceName].count.mockResolvedValue(2); }, /同名/],
    ['首帧未选中', s => { s.roles.option[referenceName].getAttribute.mockResolvedValue('false'); }, /首帧素材选择/],
    ['丢失首帧', s => { s.roles.img['素材图片'].count.mockResolvedValue(0); }, /未点击/],
    ['丢失尾帧入口', s => { s.roles.button['结束'].isVisible.mockResolvedValue(false); }, /未点击/],
    ['时长不符', s => { s.summary.text = '720p · 4 秒 x1'; }, /未点击/],
    ['分辨率不符', s => { s.summary.text = '1080p · 8 秒 x1'; }, /未点击/],
    ['多条输出', s => { s.summary.text = '720p · 8 秒 x4'; }, /未点击/],
    ['台词变化', s => { s.editor.fill.mockResolvedValue(undefined); }, /未点击/],
    ['禁止生成', s => { s.submit.isEnabled.mockResolvedValue(false); }, /未点击/],
    ['登录过期', s => { s.page.goto.mockImplementation(async () => s.navigate('https://accounts.google.com/')); }, /登录/],
  ])('%s，在提交前停止', async (_name, adjust, expected) => {
    adjust(f);
    await expect(generate()).rejects.toThrow(expected);
    expect(f.input.beforeSubmit).not.toHaveBeenCalled();
    expect(f.submit.click).not.toHaveBeenCalled();
  });

  test('在提交记录写入过程中收到暂停或项目变化，不点击生成', async () => {
    await expect(generate({ beforeSubmit: async () => f.ac.abort() })).rejects.toThrow(/已停止/);
    expect(f.submit.click).not.toHaveBeenCalled();
  });

  test('浏览器错误对外脱敏，点击超时后只按原编号找回', async () => {
    const internal = new Error('PRIVATE-DETAIL');
    f.page.goto.mockRejectedValueOnce(internal);
    await expect(generate()).rejects.toThrow(/^未提交镜头。[^。]+。$/);
    f.submit.click.mockRejectedValueOnce(internal);
    await expect(generate()).rejects.toThrow(/^已保留本镜头的提交记录。[^。]+。$/);
    await expect(generate({ recoverOnly: true })).resolves.toEqual(mp4);
    expect(f.input.beforeSubmit).toHaveBeenCalledTimes(1);
    expect(f.submit.click).toHaveBeenCalledTimes(1);
    expect(f.file.delete).toHaveBeenCalledTimes(1);
  });

  test('未出现结果、尚无缩略图、相似结果编号不符都只等待，超时不重发', async () => {
    let clock = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    (delay as jest.Mock).mockImplementation(async () => { clock += 240_000; });
    f.exact.waitFor.mockRejectedValueOnce(new Error('not ready'));
    f.tile.isVisible.mockResolvedValueOnce(false);
    f.history.text = 'FS' + 'b'.repeat(20);
    await expect(generate({ recoverOnly: true })).rejects.toThrow(/暂未找到/);
    expect(delay).toHaveBeenCalledTimes(3);
    expect(f.submit.click).not.toHaveBeenCalled();
    expect(f.original.click).not.toHaveBeenCalled();
  });

  test('不同项目的编辑页即使编号相同，也不能下载', async () => {
    f.tile.click.mockImplementation(async () => f.navigate(editUrl.replace(uuid, uuid.replace('abc', 'aaa'))));
    await expect(generate({ recoverOnly: true })).rejects.toThrow(/确认项目/);
    expect(f.original.click).not.toHaveBeenCalled();
  });

  test('持久化守卫拒绝时原样返回，不能误报为浏览器故障', async () => {
    const blocked = new Error('项目已变更');
    await expect(generate({ beforeSubmit: async () => { throw blocked; } })).rejects.toBe(blocked);
    expect(f.submit.click).not.toHaveBeenCalled();
  });

  test.each(['changed reference', 'changed prompt'])('恢复期间拒绝另一素材的结果 %s', async reason => {
    (delay as jest.Mock).mockImplementationOnce(async () => f.ac.abort());
    const change = reason === 'changed reference' ? { referenceName: 'second.png' } : { prompt: '第二段台词。' };
    await expect(generate({ ...change, recoverOnly: true })).rejects.toThrow(/已停止/);
    expect(f.original.click).not.toHaveBeenCalled();
  });

  test.each([['tiny', /文件为空/], ['not-a-true-mp4', /不是 MP4/]] as const)(
    '下载文件异常时拒绝回填并清理 %s', async (data, expected) => {
      writeFileSync(f.path, data);
      await expect(generate({ recoverOnly: true })).rejects.toThrow(expected);
      expect(f.file.delete).toHaveBeenCalledTimes(1);
      expect(f.submit.click).not.toHaveBeenCalled();
    },
  );
});

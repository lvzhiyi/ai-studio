import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, Page } from 'playwright-core';
import { managedMode } from '../auth/session';

export interface FlowRequest {
  projectUrl: string;
  referenceName: string;
  strictFirstFrame?: boolean;
  key: string;
  prompt: string;
  durationSec: number;
  recoverOnly: boolean;
  signal: AbortSignal;
  beforeSubmit: () => Promise<void>;
}

const HOME = 'https://flow.google.com/';
const PROJECT = /^https:\/\/(?:flow\.google\.com\/|labs\.google\/fx\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?tools\/flow\/)project\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\/?$/i;
const EDIT = /\/edit\/[a-f\d-]{36}\/?$/i;
const EDITOR = /您希望创作什么|你想创作什么|what (?:would you like|do you want) to create/i;
const SETTINGS = /^(设置触发器|settings trigger|generation settings|prompt settings)$/i;
const ALLOWED_MODEL = /^Veo\s*3\.1\s*[-–]?\s*Lite$/i;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_CREDITS = 10;
const LIMIT_MS = 12 * 60_000;

class FlowPause extends Error {}

export function flowProjectUrl(value: string) {
  const id = PROJECT.exec(value)?.[1];
  if (!id) throw new FlowPause('请复制 Google Flow 项目主页链接，不含编辑页、查询参数或片段。');
  return HOME + 'project/' + id.toLowerCase();
}

function active(signal: AbortSignal) {
  if (signal.aborted) throw new FlowPause('已停止自动制作。已提交的镜头可继续查找，不会自动重发。');
}

function checkPage(page: Page, input: FlowRequest, edit = false) {
  active(input.signal);
  const url = page.url();
  const project = flowProjectUrl(input.projectUrl);
  if (edit ? EDIT.test(url) && url.replace(EDIT, '') === project : url.replace(/\/$/, '') === project) return;
  throw new FlowPause('请在工坊专用 Chrome 窗口登录 Google Flow，完成验证并确认项目可访问，然后继续。');
}

function button(page: Page, name: RegExp) {
  return page.getByRole('button', { name });
}

async function selectRadio(page: Page, name: RegExp) {
  const radio = page.getByRole('radio', { name });
  if (!await radio.isChecked()) await radio.click();
  if (!await radio.isChecked()) throw new FlowPause('未能确认 Flow 的视频、首帧、横屏或生成数量。');
}

// Only one low-cost output. Never fall back to another model, upscale or accept a price change.
async function settings(page: Page) {
  const trigger = button(page, SETTINGS);
  await trigger.click();
  await selectRadio(page, /^(视频|video)$/i);
  const model = button(page, /^(选择模型系列|select model family|choose model family|select model)$/i);
  if (!ALLOWED_MODEL.test((await model.innerText()).split('\n')[0].trim())) {
    await model.click();
    await page.getByRole('menuitem', { name: ALLOWED_MODEL }).click();
  }
  await selectRadio(page, /^(帧|frames?)$/i);
  await selectRadio(page, /^16:9$/);
  await selectRadio(page, /^x1$/i);
  const price = page.getByRole('link', { name: /^\s*\d+\s*(个点数|点数|(?:AI )?credits?)\s*$/i });
  await price.waitFor({ state: 'visible' });
  const cost = Number(/^(\d+)\s*(?:个点数|点数|(?:AI )?credits?)$/i.exec((await price.innerText()).trim())?.[1]);
  if (!Number.isInteger(cost) || cost < 0 || cost > MAX_CREDITS) {
    throw new FlowPause('当前 Flow 单次消耗超过 10 点或无法确认，已在提交前暂停。');
  }
  const modelName = (await model.innerText()).replace(/arrow_drop_down/g, '').trim();
  if (!ALLOWED_MODEL.test(modelName)) throw new FlowPause('未选中 Veo 3.1 Lite，已暂停。');
  await model.press('Escape');
  await price.waitFor({ state: 'hidden' });
}

function promptFrames(page: Page) {
  return page.locator('flow-base-prompt-box').getByRole('img', { name: /素材图片|ingredient image|image ingredient|asset image/i });
}

async function attachFrame(page: Page, referenceName: string, strictFirstFrame?: boolean) {
  const frames = promptFrames(page);
  if (strictFirstFrame && await frames.count() !== 0) {
    throw new FlowPause('当前草稿已有图像，无法确认本人首帧。请保留或清空草稿后继续。');
  }
  await button(page, /^(开始|start|start frame|first frame)$/i).click();
  const search = page.getByRole('textbox', { name: /^(搜索资源|search assets|search for assets)$/i });
  await search.fill(referenceName);
  const option = page.getByRole('option', { name: referenceName, exact: true });
  await option.first().waitFor({ state: 'visible' });
  await page.getByRole('progressbar').first().waitFor({ state: 'hidden' });
  if (await option.count() !== 1) throw new FlowPause('Flow 中有同名参考图，请改成唯一名称再继续。');
  if (await option.getAttribute('aria-selected') !== 'true') await option.click();
  if (await option.getAttribute('aria-selected') !== 'true') throw new FlowPause('无法确认首帧素材选择，已暂停。');
  await button(page, /^(添加到提示|add to prompt)$/i).click();
  await page.getByRole('listbox').first().waitFor({ state: 'hidden' });
  await frames.waitFor({ state: 'visible' });
  if (strictFirstFrame) {
    const src = await frames.getAttribute('src');
    if (!src || await frames.count() !== 1) throw new FlowPause('未能确认唯一的本人首帧，已暂停。');
    // 只在本次提交内比较，不存储或输出可能含有临时授权参数的图片地址。
    return src;
  }
}

// A deterministic production number is searchable in Flow, unlike its auto-generated English titles.
async function submit(page: Page, input: FlowRequest, tag: string) {
  const editor = page.getByRole('textbox', { name: EDITOR });
  if ((await editor.innerText()).trim() || await button(page, /^(清除提示|clear prompt)$/i).isVisible()) {
    throw new FlowPause('专用窗口里有未提交的提示或素材，请保留或清空草稿后继续。');
  }
  await settings(page);
  checkPage(page, input);
  const frameSrc = await attachFrame(page, input.referenceName, input.strictFirstFrame);
  const draft = input.prompt.trim() + '\n制作编号 ' + tag + '（仅供检索，严禁念出或显示）。';
  checkPage(page, input);
  await editor.fill(draft);
  const create = button(page, /^(开始生成|start generating|start generation|generate|create)$/i);
  // Re-read the actual price after adding the frame. A model change here must not silently drop it.
  await settings(page);
  const summary = (await button(page, SETTINGS).innerText()).replace(/\s/g, '');
  const frame = promptFrames(page);
  if (!/720p/i.test(summary) || !/(?:^|[^0-9])8(秒|s)/i.test(summary) || !/x1$/i.test(summary)
      || await frame.count() !== 1 || (frameSrc && await frame.getAttribute('src') !== frameSrc)
      || !(await button(page, /^(结束|end|end frame|last frame)$/i).isVisible())
      || (await editor.innerText()).replace(/\s/g, '') !== draft.replace(/\s/g, '') || !await create.isEnabled()) {
    throw new FlowPause('请检查 Flow 首帧、台词、720p、8 秒、单条输出和可用点数。未点击生成。');
  }
  checkPage(page, input);
  await input.beforeSubmit();
  checkPage(page, input);
  // Sole charge boundary. No second click even on timeout or navigation failure.
  await create.click({ timeout: 8_000 });
}

async function downloadOriginal(page: Page, input: FlowRequest): Promise<Buffer> {
  checkPage(page, input, true);
  await button(page, /^(下载媒体内容|download media|download)$/i).click();
  const original = page.getByRole('menuitem', { name: /^720p\s*(原始尺寸|原始大小|original(?: size| resolution)?)$/i });
  await original.waitFor({ state: 'visible' });
  checkPage(page, input, true);
  const [file] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), original.click()]);
  try {
    const path = await file.path();
    active(input.signal);
    const size = (await stat(path)).size;
    if (size < 12 || size > MAX_BYTES) throw new FlowPause('Flow 下载文件为空或超过 64 MB，已暂停。');
    const data = await readFile(path);
    if (data.toString('ascii', 4, 8) !== 'ftyp') throw new FlowPause('Flow 下载结果不是 MP4，已暂停。');
    return data;
  } finally {
    await file.delete().catch(() => undefined);
  }
}

async function projectPage(page: Page, input: FlowRequest) {
  active(input.signal);
  await page.goto(flowProjectUrl(input.projectUrl), { waitUntil: 'domcontentloaded', timeout: 45_000 });
  checkPage(page, input);
  await page.getByRole('textbox', { name: EDITOR }).waitFor({ state: 'visible', timeout: 30_000 });
  checkPage(page, input);
}

// Search can return visually similar videos. Only the active editing step's original prompt is authoritative.
async function findResult(page: Page, input: FlowRequest, tag: string): Promise<Buffer | null> {
  checkPage(page, input);
  await button(page, /^(搜索|search)$/i).click();
  const search = page.getByRole('textbox', { name: /^(搜索|search)$/i });
  await search.fill(tag);
  await search.press('Enter');
  const exact = page.getByText(/^(文本匹配项|text matches|text match)$/i);
  if (!await exact.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) return null;
  const tile = page.getByRole('img', { name: /生成的视频缩略图|generated video thumbnail|thumbnail of (?:a )?generated video/i }).first();
  if (!await tile.isVisible()) return null;
  checkPage(page, input);
  await tile.click();
  await page.waitForURL(url => EDIT.test(url.href), { timeout: 15_000 });
  checkPage(page, input, true);
  const prompt = page.locator('flow-editor-history-step-video flow-expandable-prompt').first();
  await prompt.waitFor({ state: 'visible' });
  const original = (await prompt.innerText()).replace(/\s/g, '');
  if (!original.includes(tag) || !original.includes(input.prompt.replace(/\s/g, ''))) return null;
  return downloadOriginal(page, input);
}

export async function runFlowPage(page: Page, input: FlowRequest): Promise<Buffer> {
  if (!/^[0-9a-f]{20}$/.test(input.key) || !input.prompt.trim() || !input.referenceName.trim()
      || !Number.isFinite(input.durationSec) || input.durationSec <= 0 || input.durationSec > 7.5) {
    throw new FlowPause('镜头参数无效，请检查台词、时长和参考图。');
  }
  // The same lines in the same Flow project can be filmed with different first frames.
  const tag = 'FS' + createHash('sha256')
    .update(JSON.stringify([flowProjectUrl(input.projectUrl), input.referenceName, input.key]))
    .digest('hex').slice(0, 20);
  const deadline = Date.now() + LIMIT_MS;
  await projectPage(page, input);
  if (!input.recoverOnly) {
    await submit(page, input, tag);
    // Let the web app acknowledge the submission before navigating away.
    await page.getByRole('textbox', { name: EDITOR }).filter({ hasNotText: tag }).waitFor({ state: 'visible', timeout: 45_000 });
  }
  // First lookup stays on the submission page so navigation cannot cancel an in-flight request.
  while (Date.now() < deadline) {
    active(input.signal);
    const mp4 = await findResult(page, input, tag);
    if (mp4) return mp4;
    await delay(12_000, undefined, { signal: input.signal });
    if (Date.now() < deadline) await projectPage(page, input);
  }
  throw new FlowPause('暂未找到对应的 Flow 成片。继续只查找原任务，请在 Flow 检查生成状态。');
}

@Injectable()
export class FlowBrowser implements OnModuleDestroy {
  private context?: Promise<BrowserContext>;
  private tab?: Page;
  private busy = false;

  private async window() {
    if (managedMode()) throw new FlowPause('Flow 网页操作只支持本机单用户模式。');
    if (!this.context) {
      this.context = this.launch().catch(e => { this.context = undefined; throw e; });
    }
    const ctx = await this.context;
    if (!this.tab || this.tab.isClosed()) {
      this.tab = ctx.pages().find(p => p.url() === 'about:blank') ?? await ctx.newPage();
      this.tab.setDefaultTimeout(12_000);
    }
    return this.tab;
  }

  private async launch() {
    const dir = resolve(process.env.EXPLAINER_DATA_DIR || 'data/explainer', 'flow-chrome');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const { chromium } = await import('playwright-core');
    const ctx = await chromium.launchPersistentContext(dir, {
      channel: 'chrome', headless: false, acceptDownloads: true, chromiumSandbox: true,
      locale: 'zh-CN', viewport: null,
    });
    ctx.once('close', () => { this.tab = undefined; this.context = undefined; });
    return ctx;
  }

  async open(projectUrl?: string) {
    if (this.busy) throw new FlowPause('自动制作运行中，请先暂停。');
    const target = projectUrl ? flowProjectUrl(projectUrl) : HOME;
    try {
      const page = await this.window();
      await page.bringToFront();
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch {
      throw new FlowPause('无法打开专用 Chrome，请检查本机 Google Chrome、网络和登录状态。');
    }
  }

  async generate(input: FlowRequest): Promise<Buffer> {
    if (this.busy) throw new FlowPause('已有任务正在使用专用窗口。');
    this.busy = true;
    let submitted = input.recoverOnly;
    let guard: unknown;
    try {
      active(input.signal);
      flowProjectUrl(input.projectUrl);
      const page = await this.window();
      return await runFlowPage(page, { ...input, beforeSubmit: async () => {
        try {
          await input.beforeSubmit();
        } catch (error) {
          guard = error;
          throw error;
        }
        submitted = true;
      } });
    } catch (e) {
      active(input.signal);
      if (e === guard || e instanceof FlowPause) throw e;
      // Playwright errors can include locators, page text, credentials and account URLs.
      throw new FlowPause(submitted
        ? '已保留本镜头的提交记录。请确认 Google Flow 状态，继续时只查找下载，不重复提交。'
        : '未提交镜头。请检查专用 Chrome 登录、首帧名称、Veo 3.1 Lite 与网页控件。');
    } finally {
      this.busy = false;
    }
  }

  async onModuleDestroy() {
    await this.context?.then(ctx => ctx.close()).catch(() => undefined);
  }
}

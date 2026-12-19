import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sessionMod from '../auth/session';
import { Antigravity, extractAgyEventText, formatAgyPrompt, parseAgyModels } from './antigravity';
import { ModelSettings } from './model-settings';

describe('Antigravity CLI helper', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('解析 JSON 与文本格式的 agy models 输出，空输出返回默认项', () => {
    expect(parseAgyModels('')).toEqual([{ slug: 'default', display_name: 'Antigravity 默认模型' }]);
    expect(parseAgyModels(JSON.stringify([{ slug: 'neon', display_name: 'Gemini 4 Neon' }]))).toEqual([
      { slug: 'neon', display_name: 'Gemini 4 Neon' },
    ]);
    expect(parseAgyModels('Available models:\n- gemini-4-neon  Gemini 4 Neon\n- gemini-4-hydrogen')).toEqual([
      { slug: 'gemini-4-neon', display_name: 'Gemini 4 Neon (gemini-4-neon)' },
      { slug: 'gemini-4-hydrogen', display_name: 'gemini-4-hydrogen' },
    ]);
  });

  it('格式化提示词并拒绝图片输入', () => {
    expect(formatAgyPrompt([{ role: 'user', content: '你好' }])).toBe('你好');
    expect(
      formatAgyPrompt([
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '写一句' },
      ]),
    ).toBe('System:\n你是助手\n\nUser:\n写一句');
    expect(() =>
      formatAgyPrompt([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }] }]),
    ).toThrow(BadRequestException);
  });

  it('解析 NDJSON 输出事件与错误事件', () => {
    expect(extractAgyEventText('{"type":"text","data":{"text":"你好"}}')).toEqual({ delta: '你好' });
    expect(extractAgyEventText('{"type":"result","data":{"status":"success","response":"完成"}}')).toEqual({
      final: '完成',
    });
    expect(extractAgyEventText('{"type":"error","data":{"message":"未登录"}}')).toEqual({ error: '未登录' });
    expect(extractAgyEventText('plain line')).toEqual({ delta: 'plain line' });
  });

  it('托管模式下拒绝调用 catalog 和 stream', async () => {
    jest.spyOn(sessionMod, 'managedMode').mockReturnValue(true);
    const agy = new Antigravity();
    await expect(agy.catalog()).rejects.toThrow('Antigravity CLI 仅支持本机单用户模式');
    const iter = agy.stream('default', [{ role: 'user', content: 'hi' }], new AbortController().signal);
    await expect(iter.next()).rejects.toThrow('Antigravity CLI 仅支持本机单用户模式');
  });

  it('找不到 agy 可执行文件时给出友好提示', async () => {
    jest.spyOn(sessionMod, 'managedMode').mockReturnValue(false);
    const prev = process.env.AGY_BIN;
    process.env.AGY_BIN = '/nonexistent/path/to/agy-missing';
    try {
      const agy = new Antigravity();
      await expect(agy.catalog()).rejects.toThrow(BadRequestException);
      const iter = agy.stream('default', [{ role: 'user', content: 'hi' }], new AbortController().signal);
      await expect(iter.next()).rejects.toThrow(BadRequestException);
    } finally {
      if (prev === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = prev;
    }
  });

  it('ModelSettings 支持保存、切换、移除本机 Antigravity 配置，并在托管模式隐藏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-studio-agy-settings-'));
    const prevDir = process.env.MODEL_DATA_DIR;
    process.env.MODEL_DATA_DIR = dir;
    try {
      jest.spyOn(sessionMod, 'managedMode').mockReturnValue(false);
      const settings = new ModelSettings();
      const id = settings.saveAntigravity([
        { slug: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        { slug: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' },
      ]);
      expect(settings.providerOf('local', id)).toBe('antigravity');
      expect(settings.view('local').allowAntigravity).toBe(true);
      expect(settings.view('local').profiles).toHaveLength(1);
      expect(settings.view('local').providers.some((p) => p.id === 'antigravity')).toBe(false);

      settings.select('local', 'text', id);
      expect(settings.endpoint('local', 'text')?.provider).toBe('antigravity');

      settings.saveAntigravity(undefined, id, 'gemini-4-hydrogen');
      expect(settings.endpoint('local', 'text')?.model).toBe('gemini-4-hydrogen');

      expect(() => settings.saveAntigravity(undefined, id, 'missing')).toThrow(BadRequestException);
      expect(() => settings.update('local', id, { name: 'x' })).toThrow(BadRequestException);

      jest.spyOn(sessionMod, 'managedMode').mockReturnValue(true);
      expect(settings.view('local').allowAntigravity).toBe(false);
      expect(settings.view('local').profiles).toHaveLength(0);
      expect(() => settings.endpoint('local', 'text', id)).toThrow(BadRequestException);

      jest.spyOn(sessionMod, 'managedMode').mockReturnValue(false);
      settings.remove('local', id);
      expect(settings.view('local').profiles).toHaveLength(0);
      expect(BadGatewayException).toBeDefined();
    } finally {
      if (prevDir === undefined) delete process.env.MODEL_DATA_DIR;
      else process.env.MODEL_DATA_DIR = prevDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

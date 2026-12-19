import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { managedMode } from '../auth/session';

export interface AntigravityModel {
  slug: string;
  display_name: string;
}

type Message = {
  role: string;
  content: string | { type: string; text?: string; image_url?: { url: string } }[];
};

const DEFAULT_MODEL: AntigravityModel = {
  slug: 'default',
  display_name: 'Antigravity 默认模型',
};

function assertLocalMode() {
  if (managedMode() || (process.env.HOST && !['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST))) {
    throw new BadRequestException('Antigravity CLI 仅支持本机单用户模式');
  }
}

export function agyBinary(): string {
  return process.env.AGY_BIN?.trim() || 'agy';
}

export function parseAgyModels(stdout: string): AntigravityModel[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [DEFAULT_MODEL];

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
        ? (parsed as { models: unknown[] }).models
        : [];
    const models = list
      .map((item) => {
        if (typeof item === 'string' && item.trim()) {
          return { slug: item.trim(), display_name: item.trim() };
        }
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const slug = String(rec.slug ?? rec.id ?? rec.name ?? '').trim();
          const label = String(rec.display_name ?? rec.displayName ?? rec.label ?? slug).trim();
          if (slug) return { slug, display_name: label || slug };
        }
        return null;
      })
      .filter((item): item is AntigravityModel => item !== null);
    if (models.length) return models;
  } catch {
    // 非 JSON 时按文本行解析
  }

  const seen = new Set<string>();
  const models: AntigravityModel[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(available|models|name|id|usage|error)/i.test(line) || /^[-=]+$/.test(line)) {
      continue;
    }
    const clean = line.replace(/^[*•-]\s+/, '');
    const parts = clean.split(/\t+|\s{2,}/).map((part) => part.trim()).filter(Boolean);
    const slug = (parts[0] ?? '').replace(/\s*\(default\)$/i, '').trim();
    if (!slug || !/^[a-zA-Z0-9._:/-]+$/.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    models.push({ slug, display_name: parts[1] ? `${parts[1]} (${slug})` : slug });
  }
  return models.length ? models : [DEFAULT_MODEL];
}

export function formatAgyPrompt(messages: Message[]): string {
  const parts: Array<{ role: string; text: string }> = [];
  for (const message of messages) {
    if (typeof message.content === 'string') {
      if (message.content.trim()) parts.push({ role: message.role, text: message.content });
      continue;
    }
    const texts: string[] = [];
    for (const block of message.content) {
      if (block.type === 'text' && block.text) texts.push(block.text);
      if (block.type === 'image_url') {
        throw new BadRequestException('Antigravity CLI 仅支持纯文字输入，暂不支持看图质检');
      }
    }
    if (texts.length) parts.push({ role: message.role, text: texts.join('\n') });
  }
  if (!parts.length) return '';
  if (parts.length === 1 && parts[0].role === 'user') return parts[0].text;
  return parts
    .map((part) => {
      const label = part.role === 'system' ? 'System' : part.role === 'assistant' ? 'Assistant' : 'User';
      return `${label}:\n${part.text}`;
    })
    .join('\n\n');
}

export function extractAgyEventText(line: string): { delta?: string; final?: string; error?: string } {
  const trimmed = line.trim();
  if (!trimmed) return {};
  try {
    const event = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof event.type === 'string' ? event.type : '';
    const data = event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>) : event;

    if (type === 'error' || event.error) {
      const msg = typeof data.message === 'string' ? data.message : typeof event.error === 'string' ? event.error : 'Antigravity CLI 执行失败';
      return { error: msg };
    }
    if (type === 'text' || type === 'delta' || type === 'content_block_delta' || type === 'assistant_delta') {
      const text =
        typeof data.text === 'string'
          ? data.text
          : typeof data.delta === 'string'
            ? data.delta
            : typeof data.content === 'string'
              ? data.content
              : undefined;
      if (text) return { delta: text };
    }
    if (type === 'message' || type === 'assistant') {
      if (typeof data.content === 'string' && data.content) return { delta: data.content };
      if (typeof data.text === 'string' && data.text) return { delta: data.text };
    }
    if (type === 'result' || type === 'finish') {
      if (data.status === 'error') {
        return { error: typeof data.error === 'string' ? data.error : 'Antigravity CLI 执行失败' };
      }
      const response =
        typeof data.response === 'string'
          ? data.response
          : typeof data.result === 'string'
            ? data.result
            : typeof data.text === 'string'
              ? data.text
              : undefined;
      if (response) return { final: response };
    }
    return {};
  } catch {
    return { delta: line };
  }
}

@Injectable()
export class Antigravity {
  async catalog(): Promise<AntigravityModel[]> {
    assertLocalMode();
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(agyBinary(), ['models'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new BadGatewayException('读取 Antigravity 模型列表超时'));
      }, 15_000);
      timer.unref?.();

      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (err.code === 'ENOENT') {
          reject(new BadRequestException('未找到本机 agy CLI，请先安装并登录 Antigravity CLI'));
        } else {
          reject(new BadGatewayException('无法启动本机 agy CLI'));
        }
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new BadGatewayException('读取 Antigravity 模型列表失败，请确认本机已登录 agy'));
      });
    });

    return parseAgyModels(stdout);
  }

  async *stream(model: string, messages: Message[], signal: AbortSignal): AsyncGenerator<string> {
    assertLocalMode();
    const prompt = formatAgyPrompt(messages);
    if (!prompt.trim()) throw new BadRequestException('提示词不能为空');

    const cwd = mkdtempSync(join(tmpdir(), 'ai-studio-agy-'));
    const args = ['-p', prompt, '--output-format', 'stream-json', '--disable-slash-commands', '--sandbox'];
    if (model && model !== 'default') args.push('--model', model);

    const child = spawn(agyBinary(), args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let spawnError: Error | undefined;
    let exitCode: number | null = null;
    let emitted = false;
    let finalFallback = '';
    const queue: string[] = [];
    let notify: (() => void) | undefined;
    let done = false;

    const wake = () => {
      notify?.();
      notify = undefined;
    };

    const onAbort = () => {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
      force.unref?.();
    };
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const parsed = extractAgyEventText(line);
      if (parsed.error) {
        spawnError = new BadGatewayException(parsed.error);
        wake();
        return;
      }
      if (parsed.delta) {
        emitted = true;
        queue.push(parsed.delta);
        wake();
      } else if (parsed.final) {
        finalFallback = parsed.final;
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError =
        err.code === 'ENOENT'
          ? new BadRequestException('未找到本机 agy CLI，请先安装并登录 Antigravity CLI')
          : new BadGatewayException('无法启动本机 agy CLI');
      done = true;
      wake();
    });

    child.on('close', (code) => {
      exitCode = code;
      rl.close();
      done = true;
      wake();
    });

    try {
      while (!done || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (spawnError) throw spawnError;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      if (spawnError) throw spawnError;
      if (exitCode !== 0 && !emitted && !finalFallback) {
        throw new BadGatewayException('Antigravity CLI 执行未完成，请检查本机登录状态与额度');
      }
      if (!emitted && finalFallback) {
        yield finalFallback;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      rl.close();
      if (!done) child.kill('SIGTERM');
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        // 清理临时目录失败不影响主流程
      }
    }
  }
}

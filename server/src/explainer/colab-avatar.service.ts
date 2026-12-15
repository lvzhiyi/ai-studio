import { BadGatewayException, BadRequestException, GatewayTimeoutException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { managedMode } from '../auth/session';
import type { ExplainerAvatarStatus } from './explainer.types';

const SESSION = 'ai-studio-latentsync';
const WORKSPACE = `content/${SESSION}`;
const OFFLINE = '未找到 ai-studio 的 Colab 会话。若终端正在申请 GPU，请等待分配完成。';
const STARTING = 'Colab 已连接，LatentSync 1.6 正在初始化，请勿重复启动。';
const STAGES = [
  ['stage-install', '正在安装 LatentSync 1.6 和依赖'],
  ['stage-weights', '正在下载并校验模型权重'],
  ['stage-check', '正在验证 GPU 和模型推理'],
] as const;
const MAX_BYTES = 96 * 1024 * 1024;
const EXEC_FAILURE = 'Colab 推理失败，请检查会话状态和素材';
const EXEC_TIMEOUT_MS = 1_820_000;
const INFERENCE_ERRORS: Record<string, string> = {
  LATENTSYNC_AUDIO_TOO_LONG: 'LatentSync 单段配音最长 60 秒，请拆分段落',
  LATENTSYNC_NO_FACE: 'LatentSync 未能持续识别正脸，请更换清晰的单人动态底片',
  LATENTSYNC_GPU: 'Colab GPU 不可用或显存不足，请检查运行时',
  LATENTSYNC_NOT_READY: 'LatentSync 1.6 尚未就绪，请刷新连接状态',
  LATENTSYNC_OUTPUT_INVALID: 'LatentSync 未生成有效视频或结果超过 96 MB，请缩短段落',
  LATENTSYNC_INFERENCE_FAILED: 'LatentSync 推理失败，请检查动态底片及 Colab GPU 状态',
};

function extractInferenceErrorCode(text: string): string | undefined {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const runtimeErrors = [...clean.matchAll(/RuntimeError:\s*(LATENTSYNC_[A-Z_]+)\b/g)]
    .map((m) => m[1])
    .filter((key) => Object.hasOwn(INFERENCE_ERRORS, key));
  if (runtimeErrors.length) return runtimeErrors.at(-1);
  return clean.match(/\bLATENTSYNC_[A-Z_]+\b/g)?.filter((key) => Object.hasOwn(INFERENCE_ERRORS, key)).at(-1);
}

// CLI diagnostics can contain OAuth URLs and signed runtime URLs. Never log or return them.
function runColab(args: string[], timeout: number, failure: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = execFile('colab', args, { timeout, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const diagnostic = stdout + stderr;
      const code = extractInferenceErrorCode(diagnostic);
      if (diagnostic.includes(`Session '${SESSION}' not found`)) {
        reject(new NotFoundException(OFFLINE));
      } else if (args[0] === 'ls' && diagnostic.includes(`File or directory not found: ${WORKSPACE}`)) {
        // The VM is reachable before setup.py has created its workspace.
        resolve('');
      } else if (error.code === 'ENOENT') {
        reject(new ServiceUnavailableException('Server 未找到官方 colab 命令，请安装 google-colab-cli 并检查 PATH'));
      } else if (/authorize colab-cli|authorization code|invalid_grant/i.test(diagnostic)) {
        reject(new ServiceUnavailableException('请先在 Server 所在电脑的终端运行 colab usage 完成 Google 授权'));
      } else if (error.killed || /\b(?:ReadTimeout|ConnectTimeout|ETIMEDOUT|timed out)\b/i.test(diagnostic)) {
        reject(new GatewayTimeoutException('Colab 操作超时，请检查会话状态后重试'));
      } else {
        reject(new BadGatewayException(code ? INFERENCE_ERRORS[code] : failure));
      }
    });
    // An expired OAuth grant must not leave the Server waiting for interactive input.
    proc.stdin?.end();
    // The CLI can leave its WebSocket thread alive after a failed kernel handshake.
    proc.stderr?.on('data', (data) => {
      if (data.toString().includes('Connection was lost.')) proc.kill();
    });
  });
}

// 两次连续超时后文件接口仍可能恢复。两项只读检查合计最多 80 秒，
// 留在页面 95 秒的预算内。上传和推理不经过这个重试入口。
async function probe(args: ['ls', ...string[]] | ['usage'], failure: string) {
  for (const timeout of [8_000, 12_000]) {
    try {
      return await runColab(args, timeout, failure);
    } catch (err) {
      if (!(err instanceof GatewayTimeoutException)) throw err;
    }
  }
  return runColab(args, 20_000, failure);
}

@Injectable()
export class ColabAvatarService {
  private readonly logger = new Logger(ColabAvatarService.name);
  private busy = false;
  private pollIntervalMs = 10_000;

  async status(owner: string): Promise<NonNullable<ExplainerAvatarStatus['colab']>> {
    if (owner !== 'local' || managedMode()) {
      return { available: false, phase: 'error', reason: '个人 Colab 会话仅可在本机单用户模式使用' };
    }
    try {
      const files = await probe(['ls', '-s', SESSION, WORKSPACE], '无法读取 Colab 状态，请检查网络和终端输出');
      const names = new Set(files.split(/\r?\n/));
      if (!names.has('ready')) {
        if (names.has('stage-failed')) {
          return { available: false, phase: 'error', reason: 'Colab 已连接，但 LatentSync 初始化失败，请查看启动终端。' };
        }
        const stage = STAGES.find(([name]) => names.has(name));
        return { available: false, phase: 'starting', reason: stage ? `Colab 已连接，${stage[1]}…` : STARTING };
      }
      const usage = await probe(['usage'], '无法查询 Colab 额度，请用 colab usage 检查授权和网络');
      const balance = Number(usage.match(/^Current balance:\s*([\d.]+) compute units/m)?.[1]);
      if (!(balance > 0)) return { available: false, phase: 'error', reason: '未确认到可用 Colab 计算单元，请检查账号余额' };
      return { available: true, phase: 'ready' };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Colab 状态查询失败';
      return { available: false, phase: err instanceof NotFoundException ? 'offline' : 'error', reason };
    }
  }

  async generate(owner: string, base: Buffer, wav: Buffer): Promise<Buffer> {
    if (this.busy) throw new ServiceUnavailableException('Colab 正在处理另一段口播，请稍后重试');
    if (!base.length || !wav.length || base.length > MAX_BYTES || wav.length > MAX_BYTES) {
      throw new BadRequestException('请检查底片和配音，单个文件需在 96 MB 以内且不能为空');
    }
    this.busy = true;
    try {
      const status = await this.status(owner);
      if (!status.available) throw new ServiceUnavailableException(status.reason);
      return await this.render(base, wav);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new BadGatewayException('Colab 任务文件处理失败，请检查本机磁盘空间和 server/colab 目录');
    } finally {
      this.busy = false;
    }
  }

  private async render(base: Buffer, wav: Buffer): Promise<Buffer> {
    // No project name, source filename, prompt or spoken text is sent to the kernel.
    const job = randomUUID().replaceAll('-', '');
    const prefix = `content/${job}`;
    const infer = await readFile(join(__dirname, '../../colab/infer.py'), 'utf8');
    const dir = await mkdtemp(join(tmpdir(), 'ai-studio-colab-'));
    let uploading = false;
    try {
      const video = join(dir, 'base.mp4');
      const audio = join(dir, 'voice.wav');
      const result = join(dir, 'result.mp4');
      const script = join(dir, 'infer.py');
      await writeFile(video, base);
      await writeFile(audio, wav);
      await writeFile(script, `JOB_ID = '${job}'\n${infer}`);
      uploading = true;
      await runColab(['upload', '-s', SESSION, video, prefix + '.mp4'], 120_000, '上传动态底片到 Colab 失败');
      await runColab(['upload', '-s', SESSION, audio, prefix + '.wav'], 120_000, '上传配音到 Colab 失败');
      const deadline = Date.now() + EXEC_TIMEOUT_MS;
      try {
        const output = await runColab(
          ['exec', '-s', SESSION, '--timeout', '1800', '-f', script],
          EXEC_TIMEOUT_MS,
          EXEC_FAILURE,
        );
        if (!/^LATENTSYNC_SUCCESS$/m.test(output)) throw new BadGatewayException('未收到 LatentSync 完成标记');
      } catch (execErr) {
        const recoverable =
          execErr instanceof GatewayTimeoutException ||
          (execErr instanceof BadGatewayException && execErr.message === EXEC_FAILURE);
        if (!recoverable) throw execErr;
        this.logger.warn('Colab 执行连接中断，正在轮询远端推理结果');
        await this.waitForJobResult(job, dir, deadline, execErr);
      }
      await runColab(['download', '-s', SESSION, prefix + '.out.mp4', result], 120_000, '从 Colab 下载视频失败');
      const { size } = await stat(result);
      if (size < 12 || size > MAX_BYTES) throw new BadGatewayException(INFERENCE_ERRORS.LATENTSYNC_OUTPUT_INVALID);
      const mp4 = await readFile(result);
      if (mp4.toString('ascii', 4, 8) !== 'ftyp') throw new BadGatewayException('Colab 返回的视频格式无效');
      return mp4;
    } finally {
      // Use a single kernel call to unlink just this job, including partially uploaded inputs.
      if (uploading) {
        const cleanup = join(dir, 'cleanup.py');
        try {
          await writeFile(cleanup, `from pathlib import Path
for suffix in ('.mp4', '.wav', '.out.mp4', '.done', '.err', '.run'):
    Path('/${prefix}' + suffix).unlink(missing_ok=True)
`);
          await runColab(['exec', '-s', SESSION, '--timeout', '15', '-f', cleanup], 25_000, 'Colab 清理失败');
        } catch {
          this.logger.warn('Colab 临时文件可能尚未清除，请在任务结束后执行 npm run colab:stop');
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async waitForJobResult(job: string, dir: string, deadline: number, execErr: unknown): Promise<void> {
    const prefix = `content/${job}`;
    let lsTimeouts = 0;
    let missing = 0;
    for (;;) {
      let files: string;
      try {
        files = await runColab(['ls', '-s', SESSION, 'content'], 20_000, '无法查询 Colab 推理状态');
        lsTimeouts = 0;
      } catch (err) {
        if (err instanceof GatewayTimeoutException) {
          lsTimeouts += 1;
          if (lsTimeouts > 3) throw execErr;
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw execErr;
          const waitMs = Math.min(this.pollIntervalMs, remaining);
          if (waitMs > 0) await delay(waitMs);
          continue;
        }
        throw err;
      }

      const names = new Set(files.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
      if (names.has(`${job}.done`) && names.has(`${job}.out.mp4`)) return;

      if (names.has(`${job}.err`)) {
        const errPath = join(dir, 'job.err');
        await runColab(['download', '-s', SESSION, `${prefix}.err`, errPath], 30_000, EXEC_FAILURE);
        const raw = await readFile(errPath, 'utf8');
        const code = extractInferenceErrorCode(raw);
        throw new BadGatewayException(code ? INFERENCE_ERRORS[code] : EXEC_FAILURE);
      }

      if (names.has(`${job}.run`)) {
        missing = 0;
      } else {
        missing += 1;
        if (missing >= 2) throw execErr;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) throw execErr;
      const waitMs = Math.min(this.pollIntervalMs, remaining);
      if (waitMs > 0) await delay(waitMs);
    }
  }
}

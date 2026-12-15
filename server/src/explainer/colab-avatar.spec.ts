import { Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { ColabAvatarService } from './colab-avatar.service';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));

const session = 'ai-studio-latentsync';
const base = Buffer.from('local-video');
const audio = Buffer.from('local-audio');
const video = Buffer.from('\0\0\0\x18ftypmp42');
const sensitive = 'https://example.invalid/?token=private-test-token';
type Reply = { stdout?: string; stderr?: string; error?: { code?: string; killed?: boolean }; fileContent?: Buffer | string };
type ReplyOverride = Reply | ((args: string[]) => Reply);

// Exercise real per-job files, replacing the entire CLI boundary (including auth).
function mockCli(overrides: Record<string, ReplyOverride> = {}, download = video) {
  const calls: string[][] = [];
  const uploads = new Map<string, Buffer>();
  const scripts = new Map<string, string>();
  const end = jest.fn();
  const replies: Record<string, ReplyOverride> = {
    ls: { stdout: 'ready\n' },
    usage: { stdout: 'Current balance: 0.50 compute units\nUsage rate: 1.00/hr\n' },
    'infer.py': { stdout: 'LATENTSYNC_SUCCESS\n' },
    ...overrides,
  };
  if (!jest.isMockFunction(execFile)) throw new Error('必须隔离真实 Colab CLI');
  execFile.mockImplementation((bin, args: string[], _opts, callback) => {
    expect(bin).toBe('colab');
    calls.push(args);
    const [op, , , from, to] = args;
    const path = args[args.length - 1];
    const key = op === 'exec' ? basename(path) : op === 'upload' ? basename(from) : op;
    if (op === 'upload') uploads.set(to, readFileSync(from));
    if (op === 'exec') scripts.set(key, readFileSync(path, 'utf8'));
    const entry = replies[key];
    const reply = typeof entry === 'function' ? entry(args) : (entry ?? {});
    if (op === 'download' && !reply.error) writeFileSync(to, reply.fileContent ?? download);
    callback(reply.error ?? null, reply.stdout ?? '', reply.stderr ?? '');
    return { stdin: { end } };
  });
  return { calls, uploads, scripts, end };
}

describe('ColabAvatarService', () => {
  const managed = process.env.STUDIO_MANAGED;
  let service: ColabAvatarService;
  beforeEach(() => {
    delete process.env.STUDIO_MANAGED;
    service = new ColabAvatarService();
  });
  afterEach(() => {
    if (managed === undefined) delete process.env.STUDIO_MANAGED;
    else process.env.STUDIO_MANAGED = managed;
    jest.restoreAllMocks();
    jest.resetAllMocks();
  });

  test('按任务隔离上传底片和配音，回传 MP4 后仅清理本次任务', async () => {
    const { calls, uploads, scripts, end } = mockCli();
    await expect(service.generate('local', base, audio)).resolves.toEqual(video);
    const prefix = calls[2][4].slice(0, -4);
    expect(prefix).toMatch(/^content\/[a-f0-9]{32}$/);
    expect(calls).toEqual([
      ['ls', '-s', session, `content/${session}`],
      ['usage'],
      ['upload', '-s', session, expect.any(String), prefix + '.mp4'],
      ['upload', '-s', session, expect.any(String), prefix + '.wav'],
      ['exec', '-s', session, '--timeout', '1800', '-f', expect.any(String)],
      ['download', '-s', session, prefix + '.out.mp4', expect.any(String)],
      ['exec', '-s', session, '--timeout', '15', '-f', expect.any(String)],
    ]);
    expect(uploads.get(prefix + '.mp4')).toEqual(base);
    expect(uploads.get(prefix + '.wav')).toEqual(audio);
    expect(scripts.get('infer.py')).toContain(`JOB_ID = '${basename(prefix)}'`);
    expect(scripts.get('cleanup.py')).toContain(`'/${prefix}'`);
    expect(scripts.get('cleanup.py')).toContain("('.mp4', '.wav', '.out.mp4', '.done', '.err', '.run')");
    expect(existsSync(dirname(calls[2][3]))).toBe(false);
    expect(end).toHaveBeenCalledTimes(calls.length);
  });

  test('托管模式、其他账号和空文件均不得调用 CLI', async () => {
    mockCli();
    await expect(service.generate('local', base, Buffer.alloc(0))).rejects.toThrow(/不能为空/);
    await expect(service.generate('other', base, audio)).rejects.toThrow(/单用户/);
    process.env.STUDIO_MANAGED = '1';
    await expect(service.generate('local', base, audio)).rejects.toThrow(/单用户/);
    expect(execFile).not.toHaveBeenCalled();
  });

  test.each(['Current balance: 0.00 compute units', 'Usage rate: 20.00/hr'])(
    '无余额或余额格式未知时禁止上传（%s）',
    async (stdout) => {
      const { calls } = mockCli({ usage: { stdout } });
      await expect(service.generate('local', base, audio)).rejects.toThrow(/余额/);
      expect(calls.map(([op]) => op)).toEqual(['ls', 'usage']);
    },
  );

  test.each<[Reply, string, RegExp]>([
    [{ error: {}, stdout: `Session '${session}' not found.` }, 'offline', /未找到/],
    [{ error: {}, stdout: `File or directory not found: content/${session}` }, 'starting', /初始化/],
    [{ stdout: 'LatentSync/\ntools/\nvenv/\n' }, 'starting', /已连接.*初始化/],
    [{ stdout: 'stage-install\n' }, 'starting', /正在安装/],
    [{ stdout: 'stage-weights\n' }, 'starting', /下载并校验/],
    [{ stdout: 'stage-check\n' }, 'starting', /验证 GPU/],
    [{ stdout: 'stage-failed\n' }, 'error', /初始化失败/],
    [{ error: {}, stderr: 'unreachable' }, 'error', /检查网络/],
  ])('初始化、离线与异常可区分，自检通过前禁止上传（%j）', async (reply, phase, reason) => {
    const { calls } = mockCli({ ls: reply });
    const status = await service.status('local');
    expect(status).toMatchObject({ available: false, phase, reason: expect.stringMatching(reason) });
    await expect(service.generate('local', base, audio)).rejects.toThrow(reason);
    expect(calls.map(([op]) => op)).toEqual(['ls', 'ls']);
  });

  test('安装期间再次查询可识别自检成功，无需重启服务', async () => {
    const ls = { stdout: 'stage-check\n' };
    mockCli({ ls });
    expect((await service.status('local')).phase).toBe('starting');
    ls.stdout = 'LatentSync/\ntools/\nvenv/\nready\n';
    expect(await service.status('local')).toEqual({ available: true, phase: 'ready' });
  });

  test('文件接口首次超时后再次探测，不会误判会话离线或重启 GPU', async () => {
    const timeout = { killed: true };
    const { calls } = mockCli({ ls: {
      get error() {
        return calls.length === 1 ? timeout : undefined;
      },
      stdout: 'ready\n',
    } });
    expect(await service.status('local')).toEqual({ available: true, phase: 'ready' });
    expect(calls.map(([op]) => op)).toEqual(['ls', 'ls', 'usage']);
  });

  test.each(['ls', 'usage'])('%s 连续两次超时后恢复，只上传和推理一次', async op => {
    let attempts = 0;
    const { calls } = mockCli({ [op]: {
      get error() {
        attempts += 1;
        return attempts <= 2 ? { killed: attempts === 1 } : undefined;
      },
      stderr: 'ReadTimeout',
      stdout: op === 'ls' ? 'ready\n' : 'Current balance: 1.00 compute units\n',
    } });
    await expect(service.generate('local', base, audio)).resolves.toEqual(video);
    expect(attempts).toBe(3);
    expect(calls.filter(([cmd]) => cmd === 'upload')).toHaveLength(2);
    expect(calls.filter(args => args.at(-1)?.endsWith('/infer.py'))).toHaveLength(1);
  });

  test('持续超时最多查询三次，不会上传文件', async () => {
    const { calls } = mockCli({ ls: { error: { killed: true } } });
    await expect(service.generate('local', base, audio)).rejects.toThrow(/超时/);
    expect(calls.map(([cmd]) => cmd)).toEqual(['ls', 'ls', 'ls']);
  });

  test.each<[Reply, RegExp]>([
    [{ stdout: 'not ready' }, /初始化/],
    [{ error: { code: 'ENOENT' } }, /未找到官方 colab 命令/],
    [{ error: {}, stderr: 'invalid_grant' }, /Google 授权/],
    [{ error: { killed: true } }, /超时/],
  ])('探活失败时返回安全错误（%j）', async (reply, reason) => {
    mockCli({ ls: { ...reply, stderr: `${reply.stderr ?? ''} ${sensitive}` } });
    const status = await service.status('local');
    expect(status.available).toBe(false);
    expect(status.reason).toMatch(reason);
    expect(status.reason).not.toContain(sensitive);
  });

  test.each<[string, Reply, RegExp]>([
    ['voice.wav', { error: {}, stderr: sensitive }, /上传配音/],
    ['voice.wav', { error: { killed: true } }, /超时/],
    ['infer.py', { error: {}, stderr: `LATENTSYNC_NO_FACE ${sensitive}` }, /识别正脸/],
    ['infer.py', { stdout: 'incomplete' }, /完成标记/],
    ['download', { error: {}, stdout: sensitive }, /下载视频/],
  ])('任务中断时清理两端文件并屏蔽诊断详情（%s）', async (step, reply, reason) => {
    const { calls, scripts } = mockCli({ [step]: reply });
    const task = service.generate('local', base, audio);
    await expect(task).rejects.toThrow(reason);
    await expect(task).rejects.not.toThrow(sensitive);
    expect(scripts.has('cleanup.py')).toBe(true);
    expect(existsSync(dirname(calls[2][3]))).toBe(false);
    if (step !== 'download') expect(calls.some(([op]) => op === 'download')).toBe(false);
  });

  test('拒绝过短和伪造格式的结果，失败后释放并发锁', async () => {
    mockCli({}, Buffer.from('short'));
    const first = service.generate('local', base, audio);
    await expect(service.generate('local', base, audio)).rejects.toThrow(/正在处理/);
    await expect(first).rejects.toThrow(/未生成有效视频/);
    mockCli({}, Buffer.alloc(16));
    await expect(service.generate('local', base, audio)).rejects.toThrow(/格式无效/);
  });

  test('远程清理失败保留成功结果，日志仅提示用户释放 GPU', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const { calls } = mockCli({ 'cleanup.py': { error: {}, stderr: sensitive } });
    await expect(service.generate('local', base, audio)).resolves.toEqual(video);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('colab:stop'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(sensitive);
    expect(existsSync(dirname(calls[2][3]))).toBe(false);
  });

  test.each<[string, Reply]>([
    ['连接中断', { error: {}, stderr: `Connection was lost. ${sensitive}` }],
    ['执行超时', { error: { killed: true } }],
  ])('推理期间 %s 后自动轮询远端标记并下载成功（%s）', async (_label, inferReply) => {
    (service as unknown as { pollIntervalMs: number }).pollIntervalMs = 0;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    let job = '';
    let contentPolls = 0;
    const { calls, scripts } = mockCli({
      'infer.py': inferReply,
      ls: (args) => {
        if (args[3] !== 'content') return { stdout: 'ready\n' };
        contentPolls += 1;
        job ||= basename(calls[2][4], '.mp4');
        return contentPolls === 1
          ? { stdout: `${job}.run\n` }
          : { stdout: `${job}.done\n${job}.out.mp4\n` };
      },
    });
    await expect(service.generate('local', base, audio)).resolves.toEqual(video);
    expect(contentPolls).toBe(2);
    expect(calls.filter(([op, , , target]) => op === 'download' && target.endsWith('.out.mp4'))).toHaveLength(1);
    expect(scripts.get('cleanup.py')).toContain("('.mp4', '.wav', '.out.mp4', '.done', '.err', '.run')");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('轮询远端推理结果'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(sensitive);
  });

  test('IPython 堆栈中上层含其他错误码时，优先提取末尾实际 RuntimeError 错误码', async () => {
    const traceback = [
      '\x1b[0;32m/tmp/ipykernel_494/infer.py\x1b[0m in \x1b[0;36mrender\x1b[0m',
      '    if remaining <= 0:',
      '        raise RuntimeError("LATENTSYNC_INFERENCE_FAILED")',
      '    raise RuntimeError("LATENTSYNC_NO_FACE")',
      '\x1b[0;31mRuntimeError\x1b[0m: LATENTSYNC_GPU',
      sensitive,
    ].join('\n');
    mockCli({ 'infer.py': { error: {}, stderr: traceback } });
    const task = service.generate('local', base, audio);
    await expect(task).rejects.toThrow(/显存不足/);
    await expect(task).rejects.not.toThrow(sensitive);
  });

  test('断线后轮询到 .err 时仅返回白名单错误并屏蔽原始文件内容', async () => {
    (service as unknown as { pollIntervalMs: number }).pollIntervalMs = 0;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    let job = '';
    const { calls, scripts } = mockCli({
      'infer.py': { error: {}, stderr: sensitive },
      ls: (args) => {
        if (args[3] !== 'content') return { stdout: 'ready\n' };
        job ||= basename(calls[2][4], '.mp4');
        return { stdout: `${job}.err\n` };
      },
      download: (args) => {
        if (args[3].endsWith('.err')) return { fileContent: `LATENTSYNC_NO_FACE ${sensitive}` };
        return {};
      },
    });
    const task = service.generate('local', base, audio);
    await expect(task).rejects.toThrow(/识别正脸/);
    await expect(task).rejects.not.toThrow(sensitive);
    expect(calls.some(([op, , , target]) => op === 'download' && target.endsWith('.out.mp4'))).toBe(false);
    expect(scripts.has('cleanup.py')).toBe(true);
  });

  test('断线后远端无运行或结果标记时复查两次后失败并清理', async () => {
    (service as unknown as { pollIntervalMs: number }).pollIntervalMs = 0;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    let contentPolls = 0;
    const { calls, scripts } = mockCli({
      'infer.py': { error: {}, stderr: sensitive },
      ls: (args) => {
        if (args[3] !== 'content') return { stdout: 'ready\n' };
        contentPolls += 1;
        return { stdout: '.config/\n' };
      },
    });
    const task = service.generate('local', base, audio);
    await expect(task).rejects.toThrow(/Colab 推理失败/);
    await expect(task).rejects.not.toThrow(sensitive);
    expect(contentPolls).toBe(2);
    expect(calls.some(([op]) => op === 'download')).toBe(false);
    expect(scripts.has('cleanup.py')).toBe(true);
  });
});

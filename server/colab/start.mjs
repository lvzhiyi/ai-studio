// 专用会话由本机用户显式创建，Server 只消费已就绪的会话。
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const session = 'ai-studio-latentsync';
const gpu = (process.env.COLAB_GPU || 'A100').trim().toUpperCase();

function colab(command, args = [], timeout = 30_000) {
  const params = command === 'usage' ? [] : ['-s', session, ...args];
  return new Promise((resolve, reject) => {
    const child = execFile('colab', [command, ...params], { timeout }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') return reject(new Error('请先执行 uv tool install google-colab-cli==0.8.1'));
      resolve({ ok: !error, stdout, stderr });
    });
    child.stdin?.end();
    if (command === 'exec') {
      child.stdout.pipe(process.stdout, { end: false });
      // CLI 0.8.1 在内核握手断线后可能已报错却不退出，不能只依靠 --timeout。
      child.stderr.on('data', (data) => {
        if (data.toString().includes('Connection was lost.')) child.kill();
      });
    }
  });
}

async function initialize() {
  const deadline = Date.now() + 1_830_000;
  const setup = () => colab('exec', ['--timeout', '1800', '-f', 'colab/setup.py'], deadline - Date.now());
  let result = await setup();
  let retried = false;
  let misses = 0;
  while (true) {
    // setup.py 先写 ready，再输出此行。已收到成功回执时，额外一次 ls 的网络超时
    // 不应销毁已完成自检的实例。Server 在接收任务前仍会独立核对 ready。
    if (result.ok && /^LATENTSYNC_READY$/m.test(result.stdout)) return;
    const listing = await colab('ls', [`content/${session}`], 15_000);
    const files = new Set(listing.ok ? listing.stdout.split(/\r?\n/) : []);
    if (files.has('ready')) return;
    if (files.has('stage-failed')) {
      const step = result.stdout.includes('验证 GPU') ? '模型自检'
        : result.stdout.includes('下载并校验') ? '下载或校验权重' : '安装依赖或检查 GPU';
      throw new Error(`LatentSync ${step}失败，请检查上方安装信息`);
    }
    if (Date.now() >= deadline) break;
    const running = ['stage-install', 'stage-weights', 'stage-check'].some(name => files.has(name));
    const missing = /File or directory not found/.test(listing.stdout + listing.stderr);
    if (!retried && !running && (listing.ok || missing) &&
        result.stderr.includes('Connection was lost.') && !result.stdout.includes('安装隔离环境')) {
      console.log('内核连接中断，正在重新连接同一台 GPU。');
      retried = true;
      result = await setup();
      continue;
    }
    // WebSocket 中断后安装可能仍在进行。只跟踪当前实例，不重复提交安装任务。
    misses = running ? 0 : misses + 1;
    if (misses >= 4) break;
    console.log(running ? 'Colab 仍在初始化，正在等待自检完成。' : '暂未收到自检结果，正在重新检查同一台 GPU。');
    await delay(5000);
  }
  throw new Error('未能确认 LatentSync 自检结果，请检查网络和终端输出');
}

async function start() {
  if (!['A100', 'L4'].includes(gpu)) throw new Error('请选择 A100 或 L4，LatentSync 1.6 需要至少 18 GB 显存');
  const usage = await colab('usage');
  if (!usage.ok) throw new Error('请在终端执行 colab usage 检查 Google 授权和网络');
  console.log(usage.stdout.trim());
  if (!(Number(usage.stdout.match(/^Current balance:\s*([\d.]+) compute units/m)?.[1]) > 0)) {
    throw new Error('未确认到可用 Colab 计算单元，未启动 GPU');
  }

  let created = false;
  const status = await colab('status');
  if (status.ok) {
    if (status.stdout.includes('BUSY')) throw new Error('Colab 会话正在运行任务，请等待任务结束');
    console.log('复用 ai-studio 的 Colab 会话。');
  } else if (status.stderr.includes(`Session '${session}' not found`)) {
    console.log(`正在使用已有计算单元申请 ${gpu}，用完请执行 npm run colab:stop。`);
    const allocation = await colab('new', ['--gpu', gpu], 300_000);
    if (!allocation.ok) {
      const detail = allocation.stderr.includes('503')
        ? (gpu === 'A100'
            ? '（HTTP 503，A100 资源暂不可用，可稍后重试或用 COLAB_GPU=L4 npm run colab:start 改申 L4）'
            : '（HTTP 503，资源暂不可用）')
        : '';
      throw new Error(`申请 ${gpu} 失败${detail}。请先用 colab sessions 检查会话，再稍后重试。`);
    }
    created = true;
  } else {
    throw new Error('无法核对 Colab 会话，已中止。请检查 colab status');
  }

  try {
    // 实例分配成功后，文件接口和内核仍需要时间启动。
    for (let i = 0; !(await colab('ls', ['content'], 10_000)).ok; i++) {
      if (i >= 11) throw new Error('Colab 文件接口未就绪，请稍后重试');
      await delay(5000);
    }
    await initialize();
  } catch (error) {
    if (created) {
      console.error('正在释放本次创建的 GPU。');
      if (!(await colab('stop')).ok) console.error('请在 Colab 管理会话页面检查 GPU 是否已释放。');
    }
    throw error;
  }
  console.log(`LatentSync 1.6（${gpu}）已就绪。口播工坊会自动更新连接状态，用完执行 npm run colab:stop 释放 GPU。`);
}

start().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

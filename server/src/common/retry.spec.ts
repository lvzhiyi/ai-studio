import { BadGatewayException, BadRequestException, HttpException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EngineError } from '../agent/engine-port';
import { ToolLoopError } from '../agent/tool-loop';
import { UpstreamError } from '../llm/llm.service';
import { computeBackoffDelay, isRetryableError, loadRetryConfig, retryAsync } from './retry';

describe('retry helper', () => {
  it('按前缀与全局环境变量加载可配置重试参数并做边界裁剪', () => {
    const cfg = loadRetryConfig(new ConfigService({
      RETRY_MAX_RETRIES: '2',
      RETRY_BASE_DELAY_MS: '500',
      AUTOPILOT_MAX_RETRIES: '5',
      AUTOPILOT_RETRY_BASE_MS: '250',
      AUTOPILOT_RETRY_MAX_MS: '4000',
      AUTOPILOT_RETRY_BACKOFF_FACTOR: '3',
      AUTOPILOT_RETRY_JITTER_RATIO: '0.1',
    }), 'AUTOPILOT');

    expect(cfg).toEqual({
      maxRetries: 5,
      baseDelayMs: 250,
      maxDelayMs: 4000,
      backoffFactor: 3,
      jitterRatio: 0.1,
    });

    const fallback = loadRetryConfig(new ConfigService({
      RETRY_MAX_RETRIES: '4',
      RETRY_BASE_DELAY_MS: '300',
    }), 'RUN_WORKER');
    expect(fallback.maxRetries).toBe(4);
    expect(fallback.baseDelayMs).toBe(300);
  });

  it('指数退避计算支持上限封顶与可控抖动', () => {
    const noJitter = { maxRetries: 4, baseDelayMs: 100, maxDelayMs: 500, backoffFactor: 2, jitterRatio: 0 };
    expect(computeBackoffDelay(1, noJitter)).toBe(100);
    expect(computeBackoffDelay(2, noJitter)).toBe(200);
    expect(computeBackoffDelay(3, noJitter)).toBe(400);
    expect(computeBackoffDelay(4, noJitter)).toBe(500);

    const withJitter = { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, backoffFactor: 2, jitterRatio: 0.2 };
    expect(computeBackoffDelay(2, withJitter, () => 0)).toBe(160);
    expect(computeBackoffDelay(2, withJitter, () => 1)).toBe(200);
  });

  it('正确区分瞬态错误（超时 / 5xx / 429）与永久错误', () => {
    expect(isRetryableError(new DOMException('timeout', 'TimeoutError'))).toBe(true);
    expect(isRetryableError(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(isRetryableError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isRetryableError(new UpstreamError(429))).toBe(true);
    expect(isRetryableError(new UpstreamError(502))).toBe(true);
    expect(isRetryableError(new BadGatewayException('502'))).toBe(true);
    expect(isRetryableError(new ServiceUnavailableException('503'))).toBe(true);
    expect(isRetryableError(new HttpException('rate limit', 429))).toBe(true);
    expect(isRetryableError(new EngineError('engine_unavailable'))).toBe(true);
    expect(isRetryableError(new ToolLoopError('upstream_error'))).toBe(true);
    expect(isRetryableError(new ToolLoopError('engine_unavailable'))).toBe(true);

    expect(isRetryableError(new EngineError('engine_rejected'))).toBe(false);
    expect(isRetryableError(new UpstreamError(400))).toBe(false);
    expect(isRetryableError(new BadRequestException('invalid'))).toBe(false);
    expect(isRetryableError(new NotFoundException('missing'))).toBe(false);
    expect(isRetryableError(new ToolLoopError('invalid_storyboard'))).toBe(false);
  });

  it('retryAsync 按指数退避重试瞬态错误，遇到不可重试错误立即退出', async () => {
    const delays: number[] = [];
    let calls = 0;
    const result = await retryAsync(async () => {
      calls++;
      if (calls === 1) throw new UpstreamError(429);
      if (calls === 2) throw new DOMException('timed out', 'TimeoutError');
      if (calls === 3) throw new BadGatewayException('502');
      return 'ok';
    }, {
      config: { maxRetries: 3, baseDelayMs: 50, maxDelayMs: 500, backoffFactor: 2, jitterRatio: 0 },
      sleep: async (ms) => { delays.push(ms); },
    });

    expect(result).toBe('ok');
    expect(calls).toBe(4);
    expect(delays).toEqual([50, 100, 200]);

    let rejectedCalls = 0;
    await expect(retryAsync(async () => {
      rejectedCalls++;
      throw new EngineError('engine_rejected');
    }, {
      config: { maxRetries: 3, baseDelayMs: 50, maxDelayMs: 500, backoffFactor: 2, jitterRatio: 0 },
      sleep: async () => undefined,
    })).rejects.toEqual(new EngineError('engine_rejected'));
    expect(rejectedCalls).toBe(1);
  });
});

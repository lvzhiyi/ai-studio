import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigService } from '@nestjs/config';
import { ChatGPT } from './chatgpt';
import { ModelSettings } from './model-settings';
import { LlmService } from './llm.service';

const actual = global.fetch;
const settings = new ModelSettings();
const plans = new ChatGPT(settings);
const llm = new LlmService(new ConfigService(), settings, undefined, plans);
const previous = process.env.MODEL_DATA_DIR;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-plan-'));
  process.env.MODEL_DATA_DIR = dir;
});
afterEach(() => {
  plans.onModuleDestroy();
  jest.restoreAllMocks();
  if (previous === undefined) delete process.env.MODEL_DATA_DIR;
  else process.env.MODEL_DATA_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});
test('Gemini 独立配置、加密与真实任务入口，拒绝伪造订阅', async () => {
  expect(() => settings.add('local', { provider: 'chatgpt', apiKey: 'fake' })).toThrow();
  const view = settings.add('local', { provider: 'gemini', apiKey: 'fake-key-123' });
  expect(view.active.text).toBeUndefined();
  expect(readFileSync(join(dir, 'local.json'), 'utf8')).not.toContain('fake-key-123');
  settings.select('local', 'text', view.profiles[0].id);
  const mock = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
  const stream = llm.streamStoryboard({ story: '测试', characters: [] }, new AbortController().signal);
  expect((await stream.next()).value).toBe('ok');
  expect(mock.mock.calls[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  expect(mock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer fake-key-123' });
});
test('真实回环、模拟签名授权与目录、轮换、分镜、撤销、重新登录', async () => {
  const auth = new URL((await plans.login()).url).searchParams;
  const callback = auth.get('redirect_uri')!;
  expect(auth.get('client_id')).toBe('dynamic_agent_client');
  expect((await actual(callback + '?state=wrong')).status).toBe(400);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const data =
    encode({ alg: 'RS256', kid: 'test' }) +
    '.' +
    encode({
      aud: 'client',
      sub: 'account',
      iss: 'https://auth.openai.com',
      nonce: auth.get('nonce'),
      exp: Date.now() / 1000 + 300,
    });
  const jwt = data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
  const mock = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(
      Response.json({
        id_token: jwt,
        scope: 'chatgpt.tokens.use.direct',
        access_token: 'access-test',
        refresh_token: 'rotating-test',
        expires_in: 20,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }] }),
    )
    .mockResolvedValueOnce(Response.json({ models: [{ visibility: 'list', slug: 'plan-test' }] }))
    .mockResolvedValueOnce(
      Response.json({ access_token: 'new-test', refresh_token: 'next-test', expires_in: 3600 }),
    )
    .mockResolvedValueOnce(
      new Response(
        'data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed"}\n\n',
      ),
    )
    .mockResolvedValueOnce(Response.json({ revocation_endpoint: 'https://auth.openai.com/revoke' }))
    .mockResolvedValueOnce(new Response(''));
  expect((await actual(callback + '?state=' + auth.get('state') + '&code=code&client_id=client')).status).toBe(
    200,
  );
  const view = settings.view('local');
  expect(JSON.stringify(view) + readFileSync(join(dir, 'local.json'), 'utf8')).not.toContain('rotating-test');
  const id = view.profiles[0].id;
  settings.select('local', 'text', id);
  await Promise.all([plans.session(id), plans.session(id)]);
  expect(mock).toHaveBeenCalledTimes(4);
  let result = '';
  for await (const chunk of llm.streamStoryboard({ story: '测试', characters: [] }, new AbortController().signal))
    result += chunk;
  expect(result).toBe('OK');
  expect(mock.mock.calls[4][0]).toBe('https://api.openai.com/v1/responses');
  const body = JSON.parse(String(mock.mock.calls[4][1]?.body));
  expect(body).toMatchObject({ model: 'plan-test', store: false, stream: true });
  expect(body.input[0].role).toBe('developer');
  expect(body.temperature).toBeUndefined();
  await plans.logout(id);
  expect(settings.registration(id).access).toBeUndefined();
  expect(String(mock.mock.calls[6][1]?.body)).toContain('next-test');
  const again = new URL((await plans.login(id)).url).searchParams;
  expect(again.get('client_id')).toBe('client');
  expect(again.get('ext_agent_host_id')).toBe(auth.get('ext_agent_host_id'));
});

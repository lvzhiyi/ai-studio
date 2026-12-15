import { BadRequestException } from '@nestjs/common';
import * as sessionMod from '../auth/session';
import type { ChatGPT } from './chatgpt';
import type { LlmService } from './llm.service';
import type { ModelSettings } from './model-settings';
import { ModelsController } from './models.controller';

describe('ModelsController 单元测试', () => {
  let models: {
    view: jest.Mock;
    add: jest.Mock;
    update: jest.Mock;
    select: jest.Mock;
    remove: jest.Mock;
    registration: jest.Mock;
    savePlan: jest.Mock;
  };
  let plans: {
    login: jest.Mock;
    logout: jest.Mock;
    session: jest.Mock;
  };
  let llm: {
    testProfile: jest.Mock;
  };
  let controller: ModelsController;

  const localReq = { studioUser: undefined } as unknown as sessionMod.StudioRequest;

  beforeEach(() => {
    models = {
      view: jest.fn().mockReturnValue({ profiles: [] }),
      add: jest.fn().mockReturnValue({ profiles: [{ id: 'p1' }] }),
      update: jest.fn().mockReturnValue({ profiles: [{ id: 'p1' }] }),
      select: jest.fn().mockReturnValue({ active: {} }),
      remove: jest.fn().mockReturnValue({ profiles: [] }),
      registration: jest.fn().mockReturnValue({ id: 'reg-1' }),
      savePlan: jest.fn(),
    };
    plans = {
      login: jest.fn().mockResolvedValue({ ok: true }),
      logout: jest.fn().mockResolvedValue(undefined),
      session: jest.fn().mockResolvedValue({ ok: true }),
    };
    llm = {
      testProfile: jest.fn().mockResolvedValue(undefined),
    };
    controller = new ModelsController(
      models as unknown as ModelSettings,
      plans as unknown as ChatGPT,
      llm as unknown as LlmService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('覆盖 login / view / add / update / select / remove 接口', async () => {
    await expect(controller.login({ id: 'chatgpt' })).resolves.toEqual({ ok: true });
    expect(plans.login).toHaveBeenCalledWith('chatgpt');

    expect(controller.view(localReq)).toEqual({ profiles: [] });
    expect(controller.add(localReq, { provider: 'openai' })).toEqual({ profiles: [{ id: 'p1' }] });
    expect(controller.update(localReq, 'p1', { model: 'gpt-5' })).toEqual({ profiles: [{ id: 'p1' }] });
    expect(controller.select(localReq, 'text', { id: 'p1' })).toEqual({ active: {} });
    expect(controller.remove(localReq, 'p1')).toEqual({ profiles: [] });
  });

  it('覆盖 action 的 test、本机账号动作、托管模式限制与非法动作', async () => {
    jest.spyOn(sessionMod, 'managedMode').mockReturnValue(false);

    await controller.action(localReq, 'p1', 'test', {});
    expect(llm.testProfile).toHaveBeenCalledWith('local', 'p1');

    await controller.action(localReq, 'p1', 'logout', {});
    expect(plans.logout).toHaveBeenCalledWith('p1');

    await controller.action(localReq, 'p1', 'refresh', {});
    expect(plans.session).toHaveBeenCalledWith('p1', true);

    await controller.action(localReq, 'p1', 'model', { model: 'gpt-5.2' });
    expect(models.savePlan).toHaveBeenCalledWith({ id: 'reg-1' }, 'p1', undefined, 'gpt-5.2');

    await expect(controller.action(localReq, 'p1', 'unknown', {})).rejects.toBeInstanceOf(BadRequestException);

    jest.spyOn(sessionMod, 'managedMode').mockReturnValue(true);
    await expect(controller.action(localReq, 'p1', 'logout', {})).rejects.toThrow('仅支持本机账号');
  });
});

import { BadRequestException } from '@nestjs/common';
import type { StudioRequest } from '../auth/session';
import type { PublishScheduleService } from './publish-schedule.service';
import { PublishController } from './publish.controller';
import type { PublishService } from './publish.service';

describe('PublishController 单元测试', () => {
  const req = { studioUser: undefined, headers: {} } as unknown as StudioRequest;
  const projId = '11111111-1111-4111-8111-111111111111';
  const epId = '22222222-2222-4222-8222-222222222222';

  let publish: {
    listSpecs: jest.Mock;
    listPacks: jest.Mock;
    getPack: jest.Mock;
    createPackFromSource: jest.Mock;
    deletePack: jest.Mock;
    addVariants: jest.Mock;
    updateVariant: jest.Mock;
    adaptCopy: jest.Mock;
    adaptMedia: jest.Mock;
    confirmManualPublish: jest.Mock;
  };
  let schedule: {
    listAccounts: jest.Mock;
    createAccount: jest.Mock;
    updateAccount: jest.Mock;
    deleteAccount: jest.Mock;
    checkScheduleConflicts: jest.Mock;
    getCalendar: jest.Mock;
    listReminders: jest.Mock;
    reminderSummary: jest.Mock;
    scanDueSchedules: jest.Mock;
    acknowledgeReminder: jest.Mock;
    dismissReminder: jest.Mock;
  };
  let ctrl: PublishController;

  beforeEach(() => {
    publish = {
      listSpecs: jest.fn().mockReturnValue([]),
      listPacks: jest.fn().mockReturnValue([]),
      getPack: jest.fn().mockResolvedValue({ id: 'p1' }),
      createPackFromSource: jest.fn().mockResolvedValue({ id: 'p1' }),
      deletePack: jest.fn().mockReturnValue({ deleted: true }),
      addVariants: jest.fn().mockResolvedValue({ id: 'p1' }),
      updateVariant: jest.fn().mockResolvedValue({ id: 'p1' }),
      adaptCopy: jest.fn().mockResolvedValue({ ok: true }),
      adaptMedia: jest.fn().mockResolvedValue({ ok: true }),
      confirmManualPublish: jest.fn().mockResolvedValue({ id: 'p1' }),
    };
    schedule = {
      listAccounts: jest.fn().mockReturnValue([]),
      createAccount: jest.fn().mockReturnValue({ id: 'a1' }),
      updateAccount: jest.fn().mockReturnValue({ id: 'a1' }),
      deleteAccount: jest.fn().mockReturnValue({ deleted: true }),
      checkScheduleConflicts: jest.fn().mockReturnValue({ ok: true, conflicts: [] }),
      getCalendar: jest.fn().mockReturnValue({ items: [], accounts: [], conflicts: [] }),
      listReminders: jest.fn().mockReturnValue({ items: [] }),
      reminderSummary: jest.fn().mockReturnValue({ badgeCount: 0 }),
      scanDueSchedules: jest.fn().mockResolvedValue({ triggeredCount: 0 }),
      acknowledgeReminder: jest.fn().mockReturnValue({ id: 'r1' }),
      dismissReminder: jest.fn().mockReturnValue({ id: 'r1' }),
    };
    ctrl = new PublishController(
      publish as unknown as PublishService,
      schedule as unknown as PublishScheduleService,
    );
  });

  it('覆盖 createPack / addVariants / adaptCopy / adaptMedia / confirmManual 校验与参数透传', async () => {
    expect(ctrl.specs()).toEqual({ items: [] });
    expect(ctrl.listPacks(req, 'vlog', 'douyin', 'draft', 'kw')).toEqual([]);

    expect(() => ctrl.createPack(req, { sourceKind: 'bad' })).toThrow(BadRequestException);
    expect(() => ctrl.createPack(req, { sourceKind: 'vlog', projectId: 'bad' })).toThrow(BadRequestException);
    expect(() => ctrl.createPack(req, { sourceKind: 'vlog', projectId: projId, episodeId: 'bad' })).toThrow(BadRequestException);
    expect(() => ctrl.createPack(req, { sourceKind: 'vlog', projectId: projId, variantLanguage: 'jp' })).toThrow(BadRequestException);

    await ctrl.createPack(req, {
      sourceKind: 'vlog',
      projectId: projId,
      episodeId: epId,
      variantLanguage: 'zh',
      platforms: ['douyin'],
      title: '标题',
    });
    expect(publish.createPackFromSource).toHaveBeenCalledWith('local', expect.objectContaining({
      sourceKind: 'vlog',
      projectId: projId,
      episodeId: epId,
      variantLanguage: 'zh',
      platforms: ['douyin'],
      title: '标题',
    }));

    expect(() => ctrl.addVariants(req, 'p1', { platforms: 'bad' })).toThrow(BadRequestException);
    await ctrl.addVariants(req, 'p1', { platforms: ['douyin'] });
    await ctrl.updateVariant(req, 'p1', 'v1', { title: 'x' });
    await ctrl.adaptCopy(req, 'p1', null);
    await ctrl.adaptCopy(req, 'p1', { platforms: ['douyin'], hint: 'h', overwrite: false });

    expect(() => ctrl.adaptMedia(req, 'p1', { platform: 'douyin', kind: 'audio' })).toThrow(BadRequestException);
    await ctrl.adaptMedia(req, 'p1', {
      platform: 'douyin',
      kind: 'all',
      ratio: '3:4',
      coverTitle: 't',
      coverSubtitle: 's',
      fit: 'contain',
      force: true,
    });
    await ctrl.confirmManual(req, 'p1', 'v1', 'not-obj');
    await ctrl.confirmManual(req, 'p1', 'v1', { externalUrl: 'https://x.com', externalPostId: 'id1' });
  });

  it('覆盖 checkSchedule / calendar / reminders 参数透传', async () => {
    expect(() => ctrl.checkSchedule(req, { accountId: '', scheduledAt: '' })).toThrow(BadRequestException);
    ctrl.checkSchedule(req, {
      accountId: 'a1',
      scheduledAt: '2026-12-20T10:00:00Z',
      excludePackId: 'p1',
      excludeVariantId: 'v1',
    });
    ctrl.calendar(req, '2026-12-01', '2026-12-31', 'douyin', 'a1');
    expect(schedule.getCalendar).toHaveBeenCalledWith('local', {
      from: '2026-12-01',
      to: '2026-12-31',
      platform: 'douyin',
      accountId: 'a1',
    });
    expect(ctrl.listReminders(req, 'pending')).toEqual({ items: [] });
    expect(ctrl.reminderSummary(req)).toEqual({ badgeCount: 0 });
    await ctrl.scanReminders(req);
    expect(ctrl.ackReminder(req, 'r1')).toEqual({ id: 'r1' });
    expect(ctrl.dismissReminder(req, 'r1')).toEqual({ id: 'r1' });
  });
});

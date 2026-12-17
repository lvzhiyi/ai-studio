import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_INTEL_PLATFORMS,
  INTEL_TABS,
  NATIVE_PLATFORMS,
  SITE_INDEXED_PLATFORMS,
  formatReadProgressText,
  formatScheduleLabel,
  formatSynthesizeProgressText,
  isValidYoutubeChannelId,
  needsYoutubeChannelIdHint,
  normalizeAccountInput,
  parseFeedbackBulkLines,
  parseOptionalCount,
  parseRadarBulkLines,
  parseRadarKeywords,
  platformDisplayLabel,
  resolveActiveTextModel,
  validateCustomTrackDraft,
} from '../src/intelligence-utils.ts';

test('Tab 名称与默认公开来源分组清晰准确', () => {
  assert.deepEqual([...INTEL_TABS], [
    '热点雷达',
    'AI 深度研究',
    '监控任务',
    '历史',
    '选题库',
    '作品复盘',
  ]);
  assert.deepEqual(DEFAULT_INTEL_PLATFORMS, ['Bing 新闻', 'Google 新闻', 'Hacker News']);
  assert.deepEqual([...NATIVE_PLATFORMS], [
    'Bing 新闻',
    'Google 新闻',
    'Hacker News',
    'Bluesky',
    'YouTube',
  ]);
  assert.deepEqual([...SITE_INDEXED_PLATFORMS], ['抖音', 'TikTok', 'Instagram', 'X']);
  assert.equal(platformDisplayLabel('YouTube'), 'YouTube（需频道 ID）');
  assert.equal(platformDisplayLabel('Bing 新闻'), 'Bing 新闻');
});

test('关键词解析支持多分隔符、空白归一化与大小写去重', () => {
  const keywords = parseRadarKeywords(' AI Agent , 具身智能、ai   agent，\nDeepSeek;大模型；VLA ');
  assert.deepEqual(keywords, ['AI Agent', '具身智能', 'DeepSeek', '大模型', 'VLA']);
  assert.deepEqual(parseRadarKeywords('   \n , ， '), []);
});

test('自定义雷达赛道草稿校验名称、描述、关键词与信号源边界', () => {
  const valid = validateCustomTrackDraft({
    id: 'custom_1234abcd',
    label: '  具身智能  与机器人 ',
    shortDesc: ' 跟踪国内外机器人与端侧模型 ',
    keywordsRaw: '具身智能, 人形机器人\nUnitree',
    sources: ['bing_news', 'github', 'invalid_source', 'github'],
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(valid.payload, {
      id: 'custom_1234abcd',
      label: '具身智能 与机器人',
      shortDesc: '跟踪国内外机器人与端侧模型',
      keywords: ['具身智能', '人形机器人', 'Unitree'],
      sources: ['bing_news', 'github'],
    });
  }

  assert.equal(
    validateCustomTrackDraft({ label: 'A', shortDesc: '', keywordsRaw: 'AI', sources: ['github'] }).ok,
    false,
  );
  assert.equal(
    validateCustomTrackDraft({ label: 'AI 赛道', shortDesc: 'x'.repeat(81), keywordsRaw: 'AI', sources: ['github'] }).ok,
    false,
  );
  assert.equal(
    validateCustomTrackDraft({
      label: 'AI 赛道',
      shortDesc: '',
      keywordsRaw: '1,2,3,4,5,6,7,8,9',
      sources: ['github'],
    }).ok,
    false,
  );
  assert.equal(
    validateCustomTrackDraft({ label: 'AI 赛道', shortDesc: '', keywordsRaw: 'AI', sources: [] }).ok,
    false,
  );
});

test('YouTube 频道 ID 校验与勾选引导判断准确', () => {
  const validId = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';
  assert.equal(normalizeAccountInput(` @${validId} `), validId);
  assert.equal(isValidYoutubeChannelId(validId), true);
  assert.equal(isValidYoutubeChannelId(`@${validId}`), true);
  assert.equal(isValidYoutubeChannelId('@mkbhd'), false);
  assert.equal(isValidYoutubeChannelId('UC12345'), false);
  assert.equal(isValidYoutubeChannelId(''), false);

  assert.equal(needsYoutubeChannelIdHint(['Bing 新闻', 'YouTube'], ''), true);
  assert.equal(needsYoutubeChannelIdHint(['YouTube'], '@mkbhd'), true);
  assert.equal(needsYoutubeChannelIdHint(['YouTube'], validId), false);
  assert.equal(needsYoutubeChannelIdHint(['YouTube'], ` @${validId} `), false);
  assert.equal(needsYoutubeChannelIdHint(['Bing 新闻', 'Google 新闻'], ''), false);
});

test('精读进度与生成字数/耗时文案不打架且格式统一', () => {
  assert.equal(formatReadProgressText(undefined), null);
  assert.equal(formatReadProgressText({ readDone: 0, readTotal: 0 }), null);
  assert.equal(
    formatReadProgressText({ readDone: 4, readTotal: 4, readSucceeded: 0 }),
    '精读尝试 4/4 篇 · 成功提取正文 0 篇',
  );
  assert.equal(
    formatReadProgressText({ readDone: 3, readTotal: 10, readSucceeded: 2 }),
    '精读尝试 3/10 篇 · 成功提取正文 2 篇',
  );

  assert.equal(formatSynthesizeProgressText('read', { generatedChars: 100, elapsedSec: 3 }), null);
  assert.equal(
    formatSynthesizeProgressText('synthesize', { generatedChars: 1280, elapsedSec: 9 }),
    '已生成 1280 字 · 9s',
  );
  assert.equal(
    formatSynthesizeProgressText('synthesize', { generatedChars: 0, elapsedSec: 2 }),
    '已生成 0 字 · 2s',
  );
  assert.equal(formatSynthesizeProgressText('synthesize', { generatedChars: 512 }), '已生成 512 字');
  assert.equal(formatSynthesizeProgressText('synthesize', { elapsedSec: 5 }), '已耗时 5s');
});

test('当前文字模型状态解析覆盖已配置、退出登录与本机默认回退', () => {
  assert.deepEqual(resolveActiveTextModel(null, { loading: true }), {
    configured: false,
    status: 'loading',
    text: '当前文字模型：读取中…',
  });
  assert.deepEqual(resolveActiveTextModel(null, { error: true }), {
    configured: false,
    status: 'error',
    text: '当前文字模型：暂未获取（可在模型管理检查）',
  });

  const view = {
    active: { text: 'prof-1' },
    providers: [],
    profiles: [
      { id: 'prof-1', kind: 'text', provider: 'deepseek', name: 'DeepSeek 主力', model: 'deepseek-chat' },
      { id: 'prof-2', kind: 'text', provider: 'chatgpt', name: 'ChatGPT', model: 'gpt-5', signedOut: true },
      { id: 'img-1', kind: 'image', provider: 'gptImage', name: '出图', model: 'gpt-image-2.5' },
    ],
  };

  assert.deepEqual(resolveActiveTextModel(view), {
    configured: true,
    status: 'configured',
    name: 'DeepSeek 主力',
    model: 'deepseek-chat',
    text: '当前文字模型：DeepSeek 主力（deepseek-chat）',
  });

  // 已退出登录或未激活应显示未配置/本机默认
  assert.equal(resolveActiveTextModel({ ...view, active: { text: 'prof-2' } }).configured, false);
  assert.match(resolveActiveTextModel({ ...view, active: { text: 'prof-2' } }).text, /未配置/);
  assert.equal(resolveActiveTextModel({ ...view, active: {} }).configured, false);
  assert.equal(resolveActiveTextModel({ ...view, active: { text: 'img-1' } }).configured, false);
});

test('雷达外部爆款与作品复盘批量导入解析正确并标出错误行', () => {
  assert.equal(parseOptionalCount('25,000'), 25000);
  assert.equal(parseOptionalCount(' -5 '), undefined);
  assert.equal(parseOptionalCount(''), undefined);

  const radarOk = parseRadarBulkLines(
    '开源 Agent 实测\t抖音\thttps://example.com/1\t120,000\t8500\t3000\n\n第二个爆款\tYouTube\thttps://example.com/2',
    'ai_opensource',
  );
  assert.equal(radarOk.ok, true);
  if (radarOk.ok) {
    assert.equal(radarOk.items.length, 2);
    assert.deepEqual(radarOk.items[0], {
      title: '开源 Agent 实测',
      platform: '抖音',
      url: 'https://example.com/1',
      track: 'ai_opensource',
      views: 120000,
      likes: 8500,
      followers: 3000,
    });
    assert.deepEqual(radarOk.items[1], {
      title: '第二个爆款',
      platform: 'YouTube',
      url: 'https://example.com/2',
      track: 'ai_opensource',
    });
  }

  const radarErr = parseRadarBulkLines('只有标题\t抖音', 'ai_opensource');
  assert.equal(radarErr.ok, false);
  if (!radarErr.ok) assert.match(radarErr.error, /第 1 行/);

  const fbOk = parseFeedbackBulkLines(
    'AI 医疗\tB站\t2026-12-10\thttps://example.com/v1\t50000\t3200\n具身智能\t抖音\t2026-12-11\thttps://example.com/v2\tabc\t100',
  );
  assert.equal(fbOk.ok, true);
  if (fbOk.ok) {
    assert.equal(fbOk.rows.length, 2);
    assert.equal(fbOk.rows[0].views, 50000);
    assert.equal(fbOk.rows[0].likes, 3200);
    assert.equal(fbOk.rows[1].views, null);
    assert.equal(fbOk.rows[1].likes, 100);
  }

  const fbErr = parseFeedbackBulkLines('AI 医疗\tB站\t2026-12-10');
  assert.equal(fbErr.ok, false);
  if (!fbErr.ok) assert.match(fbErr.error, /第 1 行/);
});

test('定时巡检状态文案格式化', () => {
  assert.equal(formatScheduleLabel(undefined), null);
  assert.equal(formatScheduleLabel({ enabled: false, intervalHours: 12 }), null);
  assert.equal(formatScheduleLabel({ enabled: true, intervalHours: 6 }), '每 6 小时自动巡检');
  assert.equal(formatScheduleLabel({ enabled: true, intervalHours: 24 }), '每 24 小时自动巡检');
});

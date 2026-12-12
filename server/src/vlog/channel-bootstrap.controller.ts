import { BadGatewayException, BadRequestException, Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { ModelSettings } from '../llm/model-settings';
import { AutopilotService, validateWebhookUrl } from './autopilot.service';
import { ChannelMatrixService } from './channel-matrix.service';
import { extractIdempotencyKey, IdempotencyStore } from './idempotency.store';
import {
  analyzeTrendsSystemPrompt,
  BEAT_TRANSITIONS,
  BEAT_TYPES,
  BGM_PRESETS,
  buildEpisodeSystemPrompt,
  CHANNEL_LANGUAGES,
  CHANNEL_STATUSES,
  defaultPackaging,
  demoChannelProposals,
  demoDraft,
  languageOf,
  modelDraft,
  parseChannelProposals,
  platformsOf,
  readModel,
  record,
  SAFE_ZONE_PRESETS,
  scopeOf,
  SEGMENT_MODES,
  segmentModeOf,
  SUBJECT_TYPES,
  subjectTypeOf,
  SUBTITLE_STYLE_PRESETS,
  TARGET_PLATFORMS,
  text,
  validatePackaging,
  vlogContext,
  type ChannelProposal,
} from './vlog-prompt';
import { VlogStore, type ChannelProfile, type Episode, type SceneReference, type SegmentMode, type SubjectType } from './vlog.store';

@Controller('api/channels')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
export class ChannelBootstrapController {
  constructor(
    private readonly store: VlogStore,
    private readonly engine: StudioEngineAdapter,
    private readonly llm: LlmService,
    private readonly idempotency: IdempotencyStore,
    private readonly autopilot: AutopilotService,
    private readonly models: ModelSettings,
    private readonly matrix: ChannelMatrixService,
  ) {}

  @Get('schema')
  schema() {
    return {
      version: '1.0',
      auth: {
        managedHeader: 'Authorization: Bearer <STUDIO_API_TOKEN>',
        localMode: 'Optional when STUDIO_MANAGED!=1; rejected with 401 if invalid Bearer token is sent.',
      },
      idempotency: {
        header: 'Idempotency-Key',
        bodyField: 'idempotencyKey',
        pattern: '^[A-Za-z0-9._:-]{1,128}$',
      },
      enums: {
        subjectType: SUBJECT_TYPES,
        platforms: TARGET_PLATFORMS,
        language: CHANNEL_LANGUAGES,
        channelStatus: CHANNEL_STATUSES,
        beatType: BEAT_TYPES,
        segmentMode: SEGMENT_MODES,
        beatTransition: BEAT_TRANSITIONS,
        safeZone: SAFE_ZONE_PRESETS,
        subtitleStyle: SUBTITLE_STYLE_PRESETS,
        bgmPreset: BGM_PRESETS,
      },
      endpoints: [
        {
          method: 'POST',
          path: '/api/channels/bootstrap',
          summary: 'Create character (human/animal/object), optional portrait & scene jobs, channel project, first episode, and optionally start autopilot production.',
          body: {
            idempotencyKey: 'string (optional)',
            proposal: 'ChannelProposal',
            packaging: 'PackagingConfig (optional, defaults by platform)',
            generatePortrait: 'boolean (default true)',
            generateSceneImage: 'boolean (default false)',
            generateFirstEpisode: 'boolean (default true)',
            segmentMode: 'auto | single | standard (optional, default auto)',
            autoProduce: 'boolean (default false, forces portrait + first episode and runs autopilot)',
            webhookUrl: 'http/https URL (optional)',
          },
        },
        {
          method: 'PUT',
          path: '/api/vlogs/:projectId/episodes/:episodeId/packaging',
          summary: 'Update hard-subtitle safe zone, BGM preset/ducking, and vertical cover title/subtitle for an episode.',
          body: {
            hardSubtitles: 'boolean',
            safeZone: 'universal | douyin | tiktok | instagram',
            subtitleStyle: 'pill | clean | bold_outline',
            bgmPreset: 'none | warm_lofi | light_acoustic | upbeat_pop | ambient_piano',
            bgmVolume: 'number (0.04 - 0.5)',
            bgmDucking: 'boolean',
            generateCover: 'boolean',
            coverTitle: 'string (optional, <= 60)',
            coverSubtitle: 'string (optional, <= 40)',
          },
        },
        {
          method: 'POST',
          path: '/api/vlogs/:projectId/episodes',
          summary: 'Create a recurring episode for an existing channel using direct story or manualStoryId; supports autoProduce and idempotencyKey.',
          body: {
            idempotencyKey: 'string (optional)',
            topic: 'string (optional, <= 300)',
            story: 'string (optional, <= 600)',
            sceneId: '32-char hex scene id (optional)',
            segmentMode: 'auto | single | standard (optional, default auto)',
            publishMeta: '{ caption, hashtags, coverPrompt } (optional)',
            autoProduce: 'boolean (default false)',
            webhookUrl: 'http/https URL (optional)',
          },
        },
        {
          method: 'POST',
          path: '/api/vlogs/:projectId/episodes/:episodeId/autopilot',
          summary: 'Start or resume background shot rendering, export, and webhook notification for an existing episode.',
          body: { webhookUrl: 'http/https URL (optional)' },
        },
        {
          method: 'POST',
          path: '/api/vlogs/:projectId/episodes/:episodeId/variants',
          summary: 'Reuse generated video clips to produce a localized language variant (zh/en) with dubbed TTS, safe-zone hard subtitles, BGM, and cover.',
          body: {
            language: 'zh | en',
            topic: 'string (optional)',
            lines: 'string[] (optional, must match beat count when supplied)',
            publishMeta: '{ caption, hashtags } (optional)',
            packaging: 'PackagingConfig (optional)',
          },
        },
        {
          method: 'GET',
          path: '/api/channels/matrix',
          summary: 'Aggregate channel matrix overview, completed film stock, cadence days, overdue/due_soon alerts, and quick produce context.',
        },
        {
          method: 'GET',
          path: '/api/channels/autopilot/:taskId',
          summary: 'Poll autopilot progress (waiting_portrait -> rendering_shots -> exporting -> succeeded/failed), downloadPath, and coverDownloadPath.',
        },
        {
          method: 'POST',
          path: '/api/channels/autopilot/:taskId/retry',
          summary: 'Retry a failed autopilot task, preserving succeeded shots and re-running only failed shots or export.',
          body: { webhookUrl: 'http/https URL (optional)' },
        },
        {
          method: 'GET',
          path: '/api/vlogs/:projectId/episodes/:episodeId/video/download',
          summary: 'Download final vertical MP4 once phase === succeeded.',
        },
        {
          method: 'GET',
          path: '/api/vlogs/:projectId/episodes/:episodeId/cover/download',
          summary: 'Download packaged 1080x1920 vertical cover PNG once export succeeded.',
        },
      ],
      webhookPayload: {
        events: ['autopilot.succeeded', 'autopilot.failed'],
        fields: ['event', 'taskId', 'projectId', 'episodeId', 'phase', 'progress', 'downloadPath', 'coverDownloadPath', 'publishMeta', 'error', 'timestamp'],
      },
    };
  }

  @Get('matrix')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  matrixOverview(
    @Req() req: StudioRequest,
    @Query('platform') platform?: string,
    @Query('status') status?: string,
    @Query('alertLevel') alertLevel?: string,
  ) {
    return this.matrix.overview(scopeOf(req), { platform, status, alertLevel });
  }

  @Get('autopilot/:taskId')
  autopilotStatus(@Req() req: StudioRequest, @Param('taskId') taskId: string) {
    return this.autopilot.get(scopeOf(req), taskId);
  }

  @Post('autopilot/:taskId/retry')
  retryAutopilot(@Req() req: StudioRequest, @Param('taskId') taskId: string, @Body() body: unknown) {
    const fields = body === undefined ? {} : record(body);
    const webhookUrl = fields.webhookUrl === undefined ? undefined : validateWebhookUrl(fields.webhookUrl);
    return this.autopilot.retryFailed(scopeOf(req), taskId, webhookUrl !== undefined ? { webhookUrl } : undefined);
  }

  @Post('analyze-trends')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async analyzeTrends(@Req() req: StudioRequest, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = record(body);
    const trendInput = text(fields.trendInput ?? '', 1000);
    const platforms = platformsOf(fields.platforms);
    const language = languageOf(fields.language, 'zh');
    const preferredSubject = fields.preferredSubject === undefined || fields.preferredSubject === 'any'
      ? 'any'
      : subjectTypeOf(fields.preferredSubject);

    const stream = this.vlogStream(
      analyzeTrendsSystemPrompt(language, preferredSubject),
      { trendInput, platforms, language, preferredSubject },
      owner,
    );

    if (!stream) {
      return {
        source: 'demo' as const,
        proposals: demoChannelProposals(trendInput, platforms, language, preferredSubject),
      };
    }

    const proposals = await readModel(stream, '模型未返回 3 个可用的起号提案，请重试', (draft) =>
      parseChannelProposals(draft.proposals, platforms, language, preferredSubject),
    );
    return { source: 'model' as const, proposals };
  }

  @Post('bootstrap')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async bootstrap(@Req() req: StudioRequest, @Headers('idempotency-key') idempotencyHeader: string | undefined, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = record(body);
    const idempotencyKey = extractIdempotencyKey(idempotencyHeader, fields);
    const proposal = validateBootstrapProposal(fields.proposal);
    const packaging = fields.packaging !== undefined
      ? validatePackaging(fields.packaging, defaultPackaging(proposal.platforms, proposal.language))
      : proposal.packaging;
    const autoProduce = fields.autoProduce === true;
    const webhookUrl = validateWebhookUrl(fields.webhookUrl);
    const generatePortrait = autoProduce ? true : fields.generatePortrait !== false;
    const generateSceneImage = fields.generateSceneImage === true;
    const generateFirstEpisode = autoProduce ? true : fields.generateFirstEpisode !== false;
    const segmentMode = segmentModeOf(fields.segmentMode, 'auto');

    const fingerprintInput = { proposal, packaging, generatePortrait, generateSceneImage, generateFirstEpisode, autoProduce, webhookUrl, segmentMode };
    return this.idempotency.execute(owner, idempotencyKey, 'channels.bootstrap', fingerprintInput, async () => {
      const character = await this.engine.createCharacter(owner, {
        name: proposal.character.name,
        look: proposal.character.look,
        background: proposal.character.background,
        voice: proposal.character.voice,
        emotion: proposal.character.emotion,
        subject_type: proposal.subjectType,
      });

      const warnings: string[] = [];
      let portraitJob: { id: string; status: string } | null = null;
      if (generatePortrait) {
        try {
          portraitJob = await this.engine.generatePortrait(owner, character.id, 'half', owner);
        } catch {
          warnings.push('主定妆照任务提交失败，可在「资产库 -> 角色管理」重新生成');
        }
      }

      let scene: SceneReference | undefined;
      let sceneJob: { id: string; status: string } | null = null;
      if (proposal.scene.name && proposal.scene.description) {
        scene = await this.engine.createScene(owner, {
          name: proposal.scene.name,
          description: proposal.scene.description,
        });
        if (generateSceneImage) {
          try {
            sceneJob = await this.engine.generateSceneImage(owner, scene.id, owner);
          } catch {
            warnings.push('常驻场景图生成提交失败，可在「资产库 -> 场景」重新生成');
          }
        }
      }

      const diary = this.store.seedDiarySettings(owner, character.id, proposal.character.initialSettings);
      const channel: ChannelProfile = {
        niche: proposal.niche,
        trendSummary: proposal.trendSummary,
        hookFormula: proposal.hookFormula,
        platforms: proposal.platforms,
        language: proposal.language,
        cadenceDays: proposal.cadenceDays,
        status: 'incubating',
        packaging: packaging ?? defaultPackaging(proposal.platforms, proposal.language),
      };
      const project = this.store.create(owner, proposal.channelTitle, character, channel);

      let episode: Episode | null = null;
      if (generateFirstEpisode) {
        episode = await this.createFirstEpisode(
          owner,
          project.id,
          character,
          diary,
          channel,
          scene,
          proposal.firstEpisode,
          segmentMode,
          Boolean(scene && generateSceneImage),
        );
      }

      const autopilotTask = autoProduce && episode
        ? this.autopilot.start({
            owner,
            projectId: project.id,
            episodeId: episode.id,
            portraitJobId: portraitJob?.id,
            webhookUrl,
          })
        : null;

      return {
        project,
        character,
        scene: scene ?? null,
        episode,
        jobs: { portrait: portraitJob, scene: sceneJob },
        ...(autopilotTask && { autopilot: autopilotTask }),
        warnings,
      };
    });
  }

  private async createFirstEpisode(
    owner: string,
    projectId: string,
    character: Awaited<ReturnType<StudioEngineAdapter['createCharacter']>>,
    diary: ReturnType<VlogStore['diary']>,
    channel: ChannelProfile,
    scene: SceneReference | undefined,
    firstEpisode: ChannelProposal['firstEpisode'],
    segmentMode: SegmentMode,
    bindSceneImage = false,
  ): Promise<Episode> {
    const subjectType: SubjectType = character.subject_type ?? 'human';
    const maxClipSec = this.models.videoMaxDuration(owner);
    const stream = this.vlogStream(
      buildEpisodeSystemPrompt(subjectType, channel, segmentMode, maxClipSec),
      { topic: firstEpisode.title, story: firstEpisode.story, ...vlogContext(character, diary, channel), scene },
      owner,
    );
    const draft = stream
      ? await modelDraft(stream, firstEpisode.title, { segmentMode, maxClipSec })
      : demoDraft(firstEpisode.title, diary, subjectType, channel.language, segmentMode, maxClipSec);

    if (scene) {
      draft.beats = draft.beats.map((beat) => ({
        ...beat,
        ...(bindSceneImage && { sceneAssetId: beat.sceneAssetId ?? scene.id }),
        ...(!stream && { scene: `${scene.name} · ${scene.description}`.slice(0, 240) }),
      }));
    }

    const publishMeta = firstEpisode.caption || firstEpisode.hashtags.length
      ? {
          caption: firstEpisode.caption || draft.publishMeta?.caption || '',
          hashtags: firstEpisode.hashtags.length ? firstEpisode.hashtags : (draft.publishMeta?.hashtags ?? []),
          ...(draft.publishMeta?.coverPrompt && { coverPrompt: draft.publishMeta.coverPrompt }),
        }
      : draft.publishMeta;

    return this.store.addEpisode(owner, projectId, {
      ...draft,
      segmentMode,
      ...(publishMeta && { publishMeta }),
      story: firstEpisode.story,
      snapshot: { character, diary, scene },
    });
  }

  private vlogStream(rules: string, context: object, owner: string) {
    try {
      return this.llm.streamVlog([
        { role: 'system', content: rules },
        { role: 'user', content: JSON.stringify(context) },
      ], AbortSignal.timeout(90_000), owner);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 503) throw new BadGatewayException('Vlog 文本模型不可用');
      throw error;
    }
  }
}

function validateBootstrapProposal(input: unknown): ChannelProposal {
  const item = record(input);
  const char = record(item.character);
  const ep = record(item.firstEpisode);
  const sceneRaw = item.scene === undefined ? {} : record(item.scene);
  const cadence = item.cadenceDays;
  if (typeof cadence !== 'number' || !Number.isSafeInteger(cadence) || cadence < 1 || cadence > 30) {
    throw new BadRequestException('更新周期需为 1–30 天的整数');
  }
  const initialSettings = Array.isArray(char.initialSettings)
    ? char.initialSettings
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim().slice(0, 300))
        .slice(0, 8)
    : [];
  const hashtags = Array.isArray(ep.hashtags)
    ? ep.hashtags
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim().replace(/^#/, '').slice(0, 40))
        .slice(0, 12)
    : [];
  const sceneName = text(sceneRaw.name ?? '', 80);
  const sceneDescription = text(sceneRaw.description ?? '', 2000);
  if ((sceneName && !sceneDescription) || (!sceneName && sceneDescription)) {
    throw new BadRequestException('常驻场景需要同时填写名称与描述');
  }
  const platforms = platformsOf(item.platforms);
  const language = languageOf(item.language, 'zh');
  const packaging = item.packaging !== undefined
    ? validatePackaging(item.packaging, defaultPackaging(platforms, language))
    : undefined;
  return {
    channelTitle: text(item.channelTitle, 80, true),
    niche: text(item.niche, 120, true),
    trendSummary: text(item.trendSummary ?? '', 500),
    hookFormula: text(item.hookFormula ?? '', 300),
    platforms,
    language,
    cadenceDays: cadence,
    subjectType: subjectTypeOf(item.subjectType, 'human'),
    ...(packaging && { packaging }),
    character: {
      name: text(char.name, 80, true),
      look: text(char.look, 2000, true),
      background: text(char.background ?? '', 1000),
      voice: text(char.voice ?? '', 80),
      emotion: text(char.emotion ?? '', 300),
      initialSettings,
    },
    scene: { name: sceneName, description: sceneDescription },
    firstEpisode: {
      title: text(ep.title, 80, true),
      story: text(ep.story, 600, true),
      caption: text(ep.caption ?? '', 500),
      hashtags,
    },
  };
}

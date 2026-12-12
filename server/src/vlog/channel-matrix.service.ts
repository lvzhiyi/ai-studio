import { Injectable } from '@nestjs/common';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { AutopilotService, type AutopilotTask } from './autopilot.service';
import type {
  ChannelAlertLevel,
  ChannelMatrixResponse,
  ChannelMatrixSummary,
  MatrixChannelItem,
  MatrixLatestFilm,
} from './channel-matrix.types';
import { resolveEpisodePackaging, TARGET_PLATFORMS } from './vlog-prompt';
import { VlogStore, type Episode, type TargetPlatform, type VlogProject } from './vlog.store';

const DAY_MS = 86_400_000;
const ALERT_PRIORITY: Record<ChannelAlertLevel, number> = {
  overdue: 0,
  due_soon: 1,
  low_stock: 2,
  ok: 3,
  paused: 4,
};

@Injectable()
export class ChannelMatrixService {
  constructor(
    private readonly store: VlogStore,
    private readonly autopilot: AutopilotService,
    private readonly engine: StudioEngineAdapter,
  ) {}

  async overview(
    owner: string,
    filter?: { platform?: string; status?: string; alertLevel?: string },
  ): Promise<ChannelMatrixResponse> {
    const projects = this.store.listProjects(owner);
    const tasks = this.autopilot.listByOwner(owner);
    const tasksByEpisode = new Map<string, AutopilotTask>();
    for (const task of tasks) {
      if (!tasksByEpisode.has(task.episodeId)) {
        tasksByEpisode.set(task.episodeId, task);
      }
    }

    const exportStatusCache = await this.resolveUnsettledExports(projects, tasksByEpisode);
    const now = Date.now();
    const allChannels = projects.map((project) => this.buildChannelItem(owner, project, tasksByEpisode, exportStatusCache, now));
    allChannels.sort((a, b) => {
      const rank = ALERT_PRIORITY[a.alertLevel] - ALERT_PRIORITY[b.alertLevel];
      if (rank !== 0) return rank;
      const timeA = a.latestFilm?.completedAt ?? a.latestFilm?.createdAt ?? '';
      const timeB = b.latestFilm?.completedAt ?? b.latestFilm?.createdAt ?? '';
      return timeB.localeCompare(timeA);
    });

    const summary = buildSummary(allChannels);
    const channels = allChannels.filter((item) => {
      if (filter?.platform && !(item.channel?.platforms ?? []).includes(filter.platform as TargetPlatform)) {
        return false;
      }
      if (filter?.status && item.channel?.status !== filter.status) {
        return false;
      }
      if (filter?.alertLevel && item.alertLevel !== filter.alertLevel) {
        return false;
      }
      return true;
    });

    return {
      generatedAt: new Date(now).toISOString(),
      supportedPlatforms: TARGET_PLATFORMS,
      summary,
      channels,
    };
  }

  private async resolveUnsettledExports(
    projects: VlogProject[],
    tasksByEpisode: Map<string, AutopilotTask>,
  ): Promise<Map<string, string>> {
    const unresolvedJobIds: string[] = [];
    for (const project of projects) {
      for (const episode of project.episodes) {
        const exportTask = episode.render?.export;
        if (!exportTask?.jobId || exportTask.rejected || exportTask.succeeded !== undefined) continue;
        const ap = tasksByEpisode.get(episode.id);
        if (ap && (ap.phase === 'succeeded' || ap.phase === 'failed')) continue;
        unresolvedJobIds.push(exportTask.jobId);
      }
    }

    const result = new Map<string, string>();
    const uniqueIds = [...new Set(unresolvedJobIds)].slice(0, 50);
    await Promise.all(
      uniqueIds.map(async (jobId) => {
        const job = await this.engine.previewStatus(jobId, AbortSignal.timeout(3000)).catch(() => null);
        if (job) result.set(jobId, job.status);
      }),
    );
    return result;
  }

  private buildChannelItem(
    owner: string,
    project: VlogProject,
    tasksByEpisode: Map<string, AutopilotTask>,
    exportStatusCache: Map<string, string>,
    now: number,
  ): MatrixChannelItem {
    let completedEpisodes = 0;
    let inProgressEpisodes = 0;
    let draftEpisodes = 0;
    let failedEpisodes = 0;
    let latestFilm: MatrixLatestFilm | null = null;
    let activeAutopilot: MatrixChannelItem['activeAutopilot'] = null;
    let latestFailedEpisodeId: string | undefined;
    let latestFailedAutopilotTaskId: string | undefined;

    for (const episode of project.episodes) {
      const ap = tasksByEpisode.get(episode.id);
      const exportTask = episode.render?.export;
      const engineStatus = exportTask?.jobId ? exportStatusCache.get(exportTask.jobId) : undefined;

      const isSucceeded = exportTask?.succeeded === true
        || ap?.phase === 'succeeded'
        || engineStatus === 'succeeded';

      if (isSucceeded) {
        if (exportTask && exportTask.succeeded === undefined) {
          this.store.settleMemory(owner, project.id, episode.id, exportTask.requestId, true);
        }
        completedEpisodes += 1;
        const completedAt = exportTask?.settledAt ?? ap?.updatedAt ?? episode.createdAt;
        if (!latestFilm || completedAt > latestFilm.completedAt) {
          const packaging = resolveEpisodePackaging(project.channel, episode);
          latestFilm = {
            episodeId: episode.id,
            topic: episode.topic,
            createdAt: episode.createdAt,
            completedAt,
            downloadPath: `/api/vlogs/${project.id}/episodes/${episode.id}/video/download`,
            ...(packaging.generateCover && {
              coverDownloadPath: `/api/vlogs/${project.id}/episodes/${episode.id}/cover/download`,
            }),
          };
        }
        continue;
      }

      const isInProgress = Boolean(ap && ['waiting_portrait', 'rendering_shots', 'exporting'].includes(ap.phase))
        || engineStatus === 'queued'
        || engineStatus === 'running';
      if (isInProgress) {
        inProgressEpisodes += 1;
        if (ap && !activeAutopilot) {
          activeAutopilot = {
            taskId: ap.id,
            episodeId: ap.episodeId,
            phase: ap.phase,
            progress: ap.progress,
          };
        }
        continue;
      }

      const isFailed = ap?.phase === 'failed'
        || exportTask?.succeeded === false
        || exportTask?.rejected === true
        || engineStatus === 'failed'
        || engineStatus === 'cancelled';
      if (isFailed) {
        failedEpisodes += 1;
        if (!latestFailedEpisodeId) {
          latestFailedEpisodeId = episode.id;
          latestFailedAutopilotTaskId = ap?.id;
        }
        continue;
      }

      draftEpisodes += 1;
    }

    const cadenceDays = project.channel?.cadenceDays ?? 3;
    const daysSinceLastFilm = latestFilm
      ? Math.max(0, Math.floor((now - Date.parse(latestFilm.completedAt)) / DAY_MS))
      : null;
    const daysUntilDue = project.channel?.status === 'paused'
      ? null
      : daysSinceLastFilm !== null
        ? cadenceDays - daysSinceLastFilm
        : 0;

    const { alertLevel, alertReason } = resolveAlert(
      project.channel?.status,
      completedEpisodes,
      inProgressEpisodes,
      cadenceDays,
      daysSinceLastFilm,
      daysUntilDue,
    );

    const latestEpisode: Episode | undefined = project.episodes[0];
    const subjectType = latestEpisode?.snapshot.character.subject_type;

    return {
      projectId: project.id,
      title: project.title,
      characterId: project.characterId,
      characterName: project.characterName,
      ...(subjectType && { characterSubjectType: subjectType }),
      channel: project.channel ?? null,
      stats: {
        totalEpisodes: project.episodes.length,
        completedEpisodes,
        inProgressEpisodes,
        draftEpisodes,
        failedEpisodes,
      },
      latestFilm,
      activeAutopilot,
      cadenceDays,
      daysSinceLastFilm,
      daysUntilDue,
      alertLevel,
      alertReason,
      quickProduceContext: {
        projectId: project.id,
        characterId: project.characterId,
        platforms: project.channel?.platforms ?? ['channels_video'],
        language: project.channel?.language ?? 'zh',
        ...(latestEpisode && { latestEpisodeId: latestEpisode.id, latestEpisodeTopic: latestEpisode.topic }),
        ...(latestFailedEpisodeId && { latestFailedEpisodeId }),
        ...(latestFailedAutopilotTaskId && { latestFailedAutopilotTaskId }),
      },
    };
  }
}

function resolveAlert(
  status: string | undefined,
  completedEpisodes: number,
  inProgressEpisodes: number,
  cadenceDays: number,
  daysSinceLastFilm: number | null,
  daysUntilDue: number | null,
): { alertLevel: ChannelAlertLevel; alertReason: string } {
  if (status === 'paused') {
    return { alertLevel: 'paused', alertReason: '频道已暂停更新' };
  }
  if (completedEpisodes === 0) {
    if (inProgressEpisodes > 0) {
      return { alertLevel: 'low_stock', alertReason: '首期成片生产中，尚无成片库存' };
    }
    return { alertLevel: 'overdue', alertReason: '尚无成片库存，建议立即补拍' };
  }
  if (daysSinceLastFilm !== null && daysSinceLastFilm >= cadenceDays) {
    return {
      alertLevel: 'overdue',
      alertReason: `距上次成片已过 ${daysSinceLastFilm} 天（更新周期 ${cadenceDays} 天）`,
    };
  }
  if (daysUntilDue !== null && daysUntilDue <= 1) {
    return {
      alertLevel: 'due_soon',
      alertReason: daysUntilDue <= 0 ? '今日到期需更新' : '明日即将到期更新',
    };
  }
  return { alertLevel: 'ok', alertReason: '库存与更新节奏正常' };
}

function buildSummary(channels: MatrixChannelItem[]): ChannelMatrixSummary {
  const platformDistribution = Object.fromEntries(
    TARGET_PLATFORMS.map((platform) => [platform, 0]),
  ) as Record<TargetPlatform, number>;

  let activeChannels = 0;
  let incubatingChannels = 0;
  let pausedChannels = 0;
  let overdueChannels = 0;
  let dueSoonChannels = 0;
  let lowStockChannels = 0;
  let healthyChannels = 0;
  let totalCompletedFilms = 0;
  let totalInProgressTasks = 0;

  for (const item of channels) {
    if (item.channel?.status === 'active') activeChannels++;
    else if (item.channel?.status === 'paused') pausedChannels++;
    else incubatingChannels++;

    if (item.alertLevel === 'overdue') overdueChannels++;
    else if (item.alertLevel === 'due_soon') dueSoonChannels++;
    else if (item.alertLevel === 'low_stock') lowStockChannels++;
    else if (item.alertLevel === 'ok') healthyChannels++;

    totalCompletedFilms += item.stats.completedEpisodes;
    totalInProgressTasks += item.stats.inProgressEpisodes;

    for (const platform of item.channel?.platforms ?? []) {
      if (platform in platformDistribution) {
        platformDistribution[platform] += 1;
      }
    }
  }

  return {
    totalChannels: channels.length,
    activeChannels,
    incubatingChannels,
    pausedChannels,
    overdueChannels,
    dueSoonChannels,
    lowStockChannels,
    healthyChannels,
    totalCompletedFilms,
    totalInProgressTasks,
    platformDistribution,
  };
}

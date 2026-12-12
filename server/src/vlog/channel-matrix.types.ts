import type { AutopilotPhase } from './autopilot.service';
import type { ChannelLanguage, ChannelProfile, SubjectType, TargetPlatform } from './vlog.store';

export type ChannelAlertLevel = 'overdue' | 'due_soon' | 'low_stock' | 'ok' | 'paused';

export interface MatrixChannelStats {
  totalEpisodes: number;
  completedEpisodes: number;
  inProgressEpisodes: number;
  draftEpisodes: number;
  failedEpisodes: number;
}

export interface MatrixLatestFilm {
  episodeId: string;
  topic: string;
  createdAt: string;
  completedAt: string;
  downloadPath: string;
  coverDownloadPath?: string;
}

export interface MatrixActiveAutopilot {
  taskId: string;
  episodeId: string;
  phase: AutopilotPhase;
  progress: { doneShots: number; totalShots: number };
}

export interface MatrixQuickProduceContext {
  projectId: string;
  characterId: string;
  platforms: TargetPlatform[];
  language: ChannelLanguage;
  latestEpisodeId?: string;
  latestEpisodeTopic?: string;
  latestFailedEpisodeId?: string;
  latestFailedAutopilotTaskId?: string;
}

export interface MatrixChannelItem {
  projectId: string;
  title: string;
  characterId: string;
  characterName: string;
  characterSubjectType?: SubjectType;
  channel: ChannelProfile | null;
  stats: MatrixChannelStats;
  latestFilm: MatrixLatestFilm | null;
  activeAutopilot: MatrixActiveAutopilot | null;
  cadenceDays: number;
  daysSinceLastFilm: number | null;
  daysUntilDue: number | null;
  alertLevel: ChannelAlertLevel;
  alertReason: string;
  quickProduceContext: MatrixQuickProduceContext;
}

export interface ChannelMatrixSummary {
  totalChannels: number;
  activeChannels: number;
  incubatingChannels: number;
  pausedChannels: number;
  overdueChannels: number;
  dueSoonChannels: number;
  lowStockChannels: number;
  healthyChannels: number;
  totalCompletedFilms: number;
  totalInProgressTasks: number;
  platformDistribution: Record<TargetPlatform, number>;
}

export interface ChannelMatrixResponse {
  generatedAt: string;
  supportedPlatforms: readonly TargetPlatform[];
  summary: ChannelMatrixSummary;
  channels: MatrixChannelItem[];
}

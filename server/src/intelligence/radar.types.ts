export const radarTracks = ['ai_opensource', 'business_global'] as const;
export type BuiltinRadarTrack = (typeof radarTracks)[number];
export type RadarTrack = string;

export const radarSourceKinds = [
  'github',
  'hackernews',
  'huggingface',
  'bilibili',
  'google_news',
  'bing_news',
] as const;
export type RadarSourceKind = (typeof radarSourceKinds)[number];

export type RadarWindowStage = 'early_window' | 'breaking_out' | 'mainstream';

export interface CustomRadarTrack {
  id: string;
  label: string;
  shortDesc: string;
  keywords: string[];
  sources: RadarSourceKind[];
  createdAt: string;
}

export interface RadarScheduleConfig {
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  tracks: string[];
  lastAutoRunAt?: string;
  lastAutoError?: string;
}

export interface RadarItem {
  id: string;
  track: RadarTrack;
  source: string;
  title: string;
  url: string;
  author?: string;
  date: string;
  scoreLabel: string;
  scoreValue: number;
  delta?: number;
  deltaLabel?: string;
  isNew?: boolean;
  outlierScore?: number;
  summary?: string;
  external?: boolean;
}

export interface RadarCluster {
  id: string;
  title: string;
  whyHot: string;
  videoAngle: string;
  stage: RadarWindowStage;
  signals: string[];
  researchPrompt: string;
  itemIds: string[];
}

export interface RadarSourceStatus {
  source: string;
  count: number;
  error: string;
}

export interface RadarSnapshot {
  track: RadarTrack;
  updatedAt: string;
  previousAt?: string;
  analysisStatus: 'ai' | 'fallback';
  fallbackReason?: string;
  clusters: RadarCluster[];
  items: RadarItem[];
  sources: RadarSourceStatus[];
}

export interface RadarState {
  snapshots: Record<string, RadarSnapshot>;
  externalItems: RadarItem[];
  customTracks?: CustomRadarTrack[];
  schedule?: RadarScheduleConfig;
}

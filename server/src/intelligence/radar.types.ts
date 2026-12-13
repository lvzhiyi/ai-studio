export const radarTracks = ['ai_opensource', 'business_global'] as const;
export type RadarTrack = (typeof radarTracks)[number];

export type RadarWindowStage = 'early_window' | 'breaking_out' | 'mainstream';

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
  snapshots: Partial<Record<RadarTrack, RadarSnapshot>>;
  externalItems: RadarItem[];
}

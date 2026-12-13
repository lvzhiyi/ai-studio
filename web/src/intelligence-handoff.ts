export interface IntelSourceLink {
  title: string;
  url: string;
  platform: string;
}

export interface IntelDraft {
  topic: string;
  story?: string;
  context?: string;
  sourceUrls?: IntelSourceLink[];
}

const PREFIX = 'studio.intelDraft.';
const TTL_MS = 60 * 60 * 1000;

function cleanupExpired() {
  try {
    const now = Date.now();
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key || !key.startsWith(PREFIX)) continue;
      try {
        const raw = sessionStorage.getItem(key);
        const parsed = raw ? (JSON.parse(raw) as { at?: number }) : null;
        if (!parsed || typeof parsed.at !== 'number' || now - parsed.at > TTL_MS) {
          toRemove.push(key);
        }
      } catch {
        toRemove.push(key);
      }
    }
    for (const k of toRemove) sessionStorage.removeItem(k);
  } catch {
    // 忽略 sessionStorage 不可用环境
  }
}

export function stashIntelDraft(draft: IntelDraft): string {
  cleanupExpired();
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  try {
    sessionStorage.setItem(
      PREFIX + id,
      JSON.stringify({
        topic: draft.topic.slice(0, 300),
        ...(draft.story ? { story: draft.story.slice(0, 600) } : {}),
        ...(draft.context ? { context: draft.context.slice(0, 1200) } : {}),
        ...(draft.sourceUrls?.length ? { sourceUrls: draft.sourceUrls.slice(0, 8) } : {}),
        at: Date.now(),
      }),
    );
  } catch {
    // 忽略写入失败
  }
  return id;
}

export function readIntelDraft(id?: string): IntelDraft | null {
  if (!id) return null;
  try {
    const raw = sessionStorage.getItem(PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<IntelDraft>;
    if (typeof parsed.topic !== 'string' || !parsed.topic.trim()) return null;
    return {
      topic: parsed.topic.slice(0, 300),
      ...(typeof parsed.story === 'string' && parsed.story.trim() ? { story: parsed.story.slice(0, 600) } : {}),
      ...(typeof parsed.context === 'string' && parsed.context.trim() ? { context: parsed.context.slice(0, 1200) } : {}),
      ...(Array.isArray(parsed.sourceUrls) && parsed.sourceUrls.length ? { sourceUrls: parsed.sourceUrls.slice(0, 8) } : {}),
    };
  } catch {
    return null;
  }
}

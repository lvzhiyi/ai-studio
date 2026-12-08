import { strToU8, zipSync } from 'fflate';
import { sessionResponse } from './session';

export async function buildDancePublishPackage(input: {
  title: string;
  videoUrl: string;
  audioUrl?: string;
  publishCopy: string;
  publishCopyEn: string;
}): Promise<{ bytes: Uint8Array; filename: string }> {
  const zhCopy = input.publishCopy.trim();
  const enCopy = input.publishCopyEn.trim();
  if (!zhCopy && !enCopy) {
    throw new Error('请先生成或填写发布文案');
  }

  const [response, audioResponse] = await Promise.all([
    fetch(input.videoUrl, { cache: 'no-store' }),
    input.audioUrl ? fetch(input.audioUrl, { cache: 'no-store' }) : undefined,
  ]);
  sessionResponse(response.status);
  if (response.status === 404) {
    throw new Error('请先在步骤 3 生成动作视频后再导出');
  }
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok || contentType.includes('text/') || contentType.includes('application/json')) {
    throw new Error(`无法读取动作视频（HTTP ${response.status}）`);
  }

  let audioBytes: Uint8Array | undefined;
  if (audioResponse) {
    sessionResponse(audioResponse.status);
    if (!audioResponse.ok || !audioResponse.headers.get('content-type')?.startsWith('audio/')) {
      throw new Error(`无法读取关联音频（HTTP ${audioResponse.status}）`);
    }
    audioBytes = new Uint8Array(await audioResponse.arrayBuffer());
    if (!audioBytes.length) throw new Error('关联音频文件为空');
  }

  const videoBytes = new Uint8Array(await response.arrayBuffer());
  const safeTitle = input.title.replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 60) || 'dance-clone';
  const files: Record<string, Uint8Array> = {
    [`${safeTitle}.mp4`]: videoBytes,
    ...(audioBytes && { '关联音频.m4a': audioBytes }),
    ...(zhCopy && { '发布文案-中文.txt': strToU8(`${zhCopy}\n`) }),
    ...(enCopy && { '发布文案-英文.txt': strToU8(`${enCopy}\n`) }),
  };

  return {
    bytes: zipSync(files, { level: 0 }),
    filename: `${safeTitle}-发布包.zip`,
  };
}

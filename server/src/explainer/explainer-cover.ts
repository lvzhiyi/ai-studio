import { BadRequestException, ConflictException } from '@nestjs/common';
import type { ExplainerCoverDesign, ExplainerSegment } from './explainer.types';

function validSource(source: string, segments: ExplainerSegment[]): boolean {
  if (source === 'auto' || source === 'portrait' || source === 'upload') return true;
  const match = /^(?:broll|recording):([a-zA-Z0-9_-]{1,32})$/.exec(source);
  return !!match && segments.some(s => s.id === match[1]);
}

function validCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** 只接受来源类型和当前项目内的段落 ID，源文件由引擎从项目工作目录解析。 */
export function parseCoverDesign(value: unknown, segments: ExplainerSegment[]): ExplainerCoverDesign {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['template', 'highlight', 'source', 'focalPoint', 'locked'].includes(k))) {
    throw new BadRequestException('封面设计格式不正确');
  }
  const { template, highlight, source, focalPoint, locked } = value as Record<string, unknown>;
  if (template !== 'portrait' && template !== 'product' && template !== 'metric') {
    throw new BadRequestException('请选择有效的封面模板');
  }
  if (typeof highlight !== 'string' || highlight.trim().length > 24 || typeof locked !== 'boolean') {
    throw new BadRequestException('封面强调词最多 24 字，锁定状态须为布尔值');
  }
  if (typeof source !== 'string' || !validSource(source, segments)) {
    throw new BadRequestException('封面底图来源无效，请重新选择');
  }
  const design: ExplainerCoverDesign = { template, highlight: highlight.trim(), source, locked };
  if (focalPoint !== undefined) {
    const { x, y } = (focalPoint ?? {}) as Record<string, unknown>;
    if (!validCoordinate(x) || !validCoordinate(y) || Object.keys(focalPoint as object).length !== 2) {
      throw new BadRequestException('封面焦点的横纵坐标须在 0 到 1 之间');
    }
    design.focalPoint = { x, y };
  }
  return design;
}

/** 段落被删除或脚本换结构时，旧图的焦点不能套到自动选取的新图上。 */
export function reconcileCoverSource(design: ExplainerCoverDesign | undefined, segments: ExplainerSegment[]) {
  if (!design || validSource(design.source, segments)) return design;
  if (design.locked) throw new ConflictException('改写将移除已锁定封面的来源段落，请先更换底图或解除锁定');
  const { template, highlight, locked } = design;
  return { template, highlight, locked, source: 'auto' };
}

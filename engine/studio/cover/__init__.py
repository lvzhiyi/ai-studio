"""口播封面预览和导出共用同一个有界、按内容寻址的缓存。"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from threading import Lock

from PIL import Image

from ..artifacts import artifact_path
from ..packaging import COVER_RATIOS
from .renderer import render
from .selector import select_sources

TEMPLATES = ("portrait", "product", "metric")
EXPORT_NAMES = {"16:9": "cover_16_9.png", "6:7": "cover_6_7.png", "9:16": "cover.png", "3:4": "cover_3_4.png"}
ASSET_RE = re.compile(r"cover_([a-f0-9]{32})_(portrait|product|metric)_(16_9|6_7|9_16|3_4)\.png")
_RENDERER_VERSION = 2
# 固定数量的锁限制本机并行分配大图，并串行化同一个项目的缓存写入。
_LOCKS = [Lock() for _ in range(3)]


def _prune(work: Path, current: str, retained: str | None = None):
    versions: dict[str, list[Path]] = {}
    for path in work.glob("cover_*.png"):
        match = ASSET_RE.fullmatch(path.name)
        if match and match[1] not in (current, retained) and not path.is_symlink() and path.is_file():
            versions.setdefault(match[1], []).append(path)
    # 保留当前版本及最近两版，避免在切换预览时破坏在途的缩略图请求。
    for files in sorted(versions.values(), key=lambda group: max(p.stat().st_mtime_ns for p in group),
                        reverse=True)[2:]:
        for path in files:
            path.unlink(missing_ok=True)


def _reusable(path: Path, size: tuple[int, int]) -> bool:
    if path.is_symlink() or not path.is_file():
        return False
    try:
        with Image.open(path) as img:
            if img.format != "PNG" or img.size != size:
                return False
            img.verify()
        return True
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        return False


def generate(work: Path, payload: dict, accent: tuple[int, int, int], *, selected_only=False,
             source_work: Path | None = None, retained: str | None = None) -> dict:
    design = payload.get("coverDesign", {})
    segments = payload.get("segments", [])
    if not isinstance(design, dict) or not isinstance(segments, list):
        raise ValueError("封面设计参数不正确")
    template = design.get("template", "portrait")
    if template not in TEMPLATES:
        raise ValueError("不支持的封面模板")
    point = design.get("focalPoint")
    focal = None
    if point is not None:
        if not isinstance(point, dict) or not all(
            type(point.get(k)) in (int, float) and 0 <= point[k] <= 1 for k in ("x", "y")
        ):
            raise ValueError("封面焦点须在图片范围内")
        focal = (point["x"], point["y"])
    title = str(payload.get("coverTitle") or payload.get("cover_title") or "").strip()
    title = title or str(payload.get("title") or "").strip() or "AI 前沿口播"
    subtitle = str(payload.get("coverSubtitle") or payload.get("cover_subtitle") or "").strip()
    highlight = str(design.get("highlight") or "").strip()
    if len(title) > 80 or len(subtitle) > 40 or len(highlight) > 24:
        raise ValueError("封面文字过长，请精简后重试")
    copy = tuple(" ".join(text.split()) for text in (title, subtitle, highlight))
    work.mkdir(parents=True, exist_ok=True)
    with _LOCKS[hash(work) % len(_LOCKS)]:
        sources = select_sources(source_work or work, segments, design.get("source", "auto"))
        # 模板名、画幅在文件名中；锁定状态不影响像素。切换候选时无需重绘。
        inputs = [_RENDERER_VERSION, copy, accent, focal,
                  [(k, src.fingerprint, src.faces) for k, src in sources.items()],
                  [COVER_RATIOS[r] for r in EXPORT_NAMES]]
        version = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()[:32]
        candidates = []
        for key in (template,) if selected_only else TEMPLATES:
            source = sources[key]
            assets = {}
            for ratio in EXPORT_NAMES:
                size = COVER_RATIOS[ratio]
                path = work / f"cover_{version}_{key}_{ratio.replace(':', '_')}.png"
                if not _reusable(path, size):
                    image = render(size, key, source, *copy, accent, focal)
                    with artifact_path(path) as temp:
                        image.save(temp, format="PNG", compress_level=3)
                assets[ratio] = path.name
            candidates.append({"template": key, "source": source.name, "assets": assets})
        _prune(work, version, retained)
        return {"version": version, "candidates": candidates}

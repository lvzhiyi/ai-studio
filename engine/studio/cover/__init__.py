"""口播封面预览和导出共用同一个有界、按内容寻址的缓存。"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from threading import Lock

from PIL import Image

from .. import config
from ..artifacts import artifact_path
from ..packaging import COVER_RATIOS
from .brand import DEFAULT_BRAND_NAME, DEFAULT_BRAND_NAME_EN, file_fingerprint, load_avatar, resolve_avatar_preset
from .renderer import render
from .selector import Source, select_sources

TEMPLATES = ("portrait", "product", "metric")
EXPORT_NAMES = {
    "16:9": "cover_16_9.png",
    "4:3": "cover_4_3.png",
    "6:7": "cover_6_7.png",
    "9:16": "cover.png",
    "3:4": "cover_3_4.png",
}
ASSET_RE = re.compile(r"cover_([a-f0-9]{32})_(portrait|product|metric)_(16_9|4_3|6_7|9_16|3_4)(?:_en)?\.png")
_RENDERER_VERSION = 10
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
             source_work: Path | None = None, avatar_work: Path | None = None,
             retained: str | None = None) -> dict:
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
    title_en = str(payload.get("coverTitleEn") or "").strip()
    subtitle_en = str(payload.get("coverSubtitleEn") or "").strip()
    highlight_en = str(payload.get("highlightEn") or "").strip()
    if len(title_en) > 100 or len(subtitle_en) > 60 or len(highlight_en) > 32:
        raise ValueError("英文封面文字过长，请精简后重试")
    copy_en = tuple(" ".join(text.split()) for text in (title_en, subtitle_en, highlight_en)) if title_en else None
    raw_style = payload.get("textStyle")
    text_style = raw_style if isinstance(raw_style, dict) else {}
    norm_style = {
        "font": str(text_style.get("font") or "default"),
        "fontScale": round(max(0.5, min(1.8, float(text_style.get("fontScale") or 1.0))), 2)
        if isinstance(text_style.get("fontScale"), (int, float)) else 1.0,
        **({"textColor": text_style["textColor"]} if isinstance(text_style.get("textColor"), str) and re.fullmatch(r"#[0-9a-fA-F]{6}", text_style["textColor"]) else {}),
        **({"accentColor": text_style["accentColor"]} if isinstance(text_style.get("accentColor"), str) and re.fullmatch(r"#[0-9a-fA-F]{6}", text_style["accentColor"]) else {}),
    }
    raw_brand = payload.get("brandName")
    brand_name = DEFAULT_BRAND_NAME if raw_brand is None else str(raw_brand).strip()[:20]
    raw_brand_en = payload.get("brandNameEn")
    brand_name_en = DEFAULT_BRAND_NAME_EN if raw_brand_en is None else str(raw_brand_en).strip()[:30]
    work.mkdir(parents=True, exist_ok=True)
    with _LOCKS[hash(work) % len(_LOCKS)]:
        sources = select_sources(source_work or work, segments, design.get("source", "auto"))
        brand_dir = config.ROOT / "output" / "_brand"
        default_avatar = brand_dir / "default_avatar.png"
        raw_preset = payload.get("avatarPreset")
        avatar_preset = raw_preset.strip() if isinstance(raw_preset, str) and raw_preset.strip() else None
        preset_path = resolve_avatar_preset(brand_dir, avatar_preset)
        override_candidates = [
            *((avatar_work / "cover_avatar.png",) if avatar_work else ()),
            (source_work or work) / "cover_avatar.png",
            work / "cover_avatar.png",
        ]
        avatar_candidates = [
            *override_candidates,
            *((preset_path,) if preset_path else ()),
            (source_work or work) / "avatar_portrait.png",
            work / "avatar_portrait.png",
            default_avatar,
        ]
        avatar_img, avatar_fp = load_avatar(avatar_candidates)
        has_override = bool(preset_path) or any(not p.is_symlink() and p.is_file() for p in override_candidates)
        # portrait 自动选图时：上传了自定义头像或指定了表情预设直接优先使用；否则项目退回 broll/纯文字时使用默认头像
        portrait_src = sources["portrait"].name
        if design.get("source", "auto") == "auto" and avatar_img is not None and (
            has_override or portrait_src == "text" or portrait_src.startswith("broll:")
        ):
            sources["portrait"] = Source("portrait", avatar_img, [], f"avatar:{avatar_fp}")
        logo_candidates = [
            work / "brand_logo.png",
            (source_work or work) / "brand_logo.png",
            brand_dir / "brand_logo.png",
        ]
        logo_path = next((p for p in logo_candidates if not p.is_symlink() and p.is_file()), None)
        logo_fp = file_fingerprint(logo_path) if logo_path else ""
        # 模板名、画幅在文件名中；锁定状态不影响像素。切换候选时无需重绘。
        inputs = [_RENDERER_VERSION, copy, copy_en, norm_style, brand_name, brand_name_en, avatar_fp, logo_fp, accent, focal,
                  [(k, src.fingerprint, src.faces) for k, src in sources.items()],
                  [COVER_RATIOS[r] for r in EXPORT_NAMES]]
        version = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()[:32]
        candidates = []
        for key in (template,) if selected_only else TEMPLATES:
            source = sources[key]
            assets = {}
            assets_en = {} if copy_en else None
            for ratio in EXPORT_NAMES:
                size = COVER_RATIOS[ratio]
                path = work / f"cover_{version}_{key}_{ratio.replace(':', '_')}.png"
                if not _reusable(path, size):
                    image = render(size, key, source, *copy, accent, focal,
                                   brand_name=brand_name, avatar=avatar_img, logo_path=logo_path,
                                   text_style=norm_style)
                    with artifact_path(path) as temp:
                        image.save(temp, format="PNG", compress_level=3)
                assets[ratio] = path.name
                if copy_en is not None and assets_en is not None:
                    path_en = work / f"cover_{version}_{key}_{ratio.replace(':', '_')}_en.png"
                    if not _reusable(path_en, size):
                        image_en = render(size, key, source, *copy_en, accent, focal,
                                          brand_name=brand_name_en, avatar=avatar_img, logo_path=logo_path,
                                          text_style=norm_style)
                        with artifact_path(path_en) as temp:
                            image_en.save(temp, format="PNG", compress_level=3)
                    assets_en[ratio] = path_en.name
            item = {"template": key, "source": source.name, "assets": assets}
            if assets_en is not None:
                item["assetsEn"] = assets_en
            candidates.append(item)
        _prune(work, version, retained)
        return {"version": version, "candidates": candidates}

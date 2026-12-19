"""口播封面的品牌标识（透明抠底/矢量 K 标 + 品牌名）与虚拟人头像徽章。"""
from __future__ import annotations

import hashlib
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps

from .typography import _font

DEFAULT_BRAND_NAME = "纸鸢实验室"
DEFAULT_BRAND_NAME_EN = "Kitemind Lab"
LIGHT_INK = (249, 250, 252)
DARK_INK = (15, 23, 36)

AVATAR_PRESETS: tuple[tuple[str, str, str], ...] = (
    ("curious_angle", "好奇 · 侧角", "expressions/avatar_curious_angle.png"),
    ("surprised_angle", "惊讶 · 侧角", "expressions/avatar_surprised_angle.png"),
    ("thinking_angle", "思考 · 侧角", "expressions/avatar_thinking_angle.png"),
    ("default", "默认 · 正面", "default_avatar.png"),
    ("curious", "好奇", "expressions/avatar_curious.png"),
    ("surprised", "惊讶", "expressions/avatar_surprised.png"),
    ("thinking", "思考", "expressions/avatar_thinking.png"),
    ("pointing", "自信推荐", "expressions/avatar_pointing.png"),
)
_PRESET_MAP = {pid: (label, rel) for pid, label, rel in AVATAR_PRESETS}


def resolve_avatar_preset(brand_dir: Path, preset_id: str | None) -> Path | None:
    if not preset_id or preset_id not in _PRESET_MAP:
        return None
    _, rel = _PRESET_MAP[preset_id]
    path = brand_dir / rel
    if path.is_symlink() or not path.is_file():
        return None
    return path


def list_avatar_presets(brand_dir: Path) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []
    for pid, label, rel in AVATAR_PRESETS:
        path = brand_dir / rel
        if not path.is_symlink() and path.is_file():
            items.append({"id": pid, "label": label})
    return items


def file_fingerprint(path: Path) -> str:
    if path.is_symlink() or not path.is_file():
        return ""
    try:
        with path.open("rb") as fh:
            return hashlib.file_digest(fh, "sha256").hexdigest()
    except OSError:
        return ""


def load_avatar(candidates: list[Path], max_side: int = 1280) -> tuple[Image.Image | None, str]:
    """按优先级加载虚拟人头像：发布包上传覆盖 → 项目分身人像。"""
    for path in candidates:
        if path.is_symlink() or not path.is_file():
            continue
        fp = file_fingerprint(path)
        if not fp:
            continue
        try:
            with Image.open(path) as raw:
                raw.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
                img = ImageOps.exif_transpose(raw).convert("RGB")
            return img, fp
        except (OSError, ValueError, Image.DecompressionBombError):
            continue
    return None, ""


def extract_logo_transparent(path: Path, *, dark_ink: bool) -> Image.Image | None:
    """将带深色背景的品牌图按亮度抠为透明底，并随深/浅模板反色。"""
    if path.is_symlink() or not path.is_file():
        return None
    try:
        im = Image.open(path).convert("RGBA")
    except (OSError, ValueError, Image.DecompressionBombError):
        return None
    px = im.load()
    w, h = im.size
    ink = DARK_INK if dark_ink else LIGHT_INK
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a < 24:
                px[x, y] = (*ink, 0)
                continue
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            alpha = max(0, min(255, int((lum - 48) / 145 * 255)))
            px[x, y] = (*ink, alpha)
    bbox = im.getbbox()
    return im.crop(bbox) if bbox else None


def _draw_k_mark(size: int, color: tuple[int, int, int]) -> Image.Image:
    """几何切角 K 标（2x 超采样抗锯齿），无需向公开仓库提交位图资产。"""
    ss = max(2, 4)
    s = size * ss
    im = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    # 左侧斜切竖杠
    d.polygon([
        (int(s * 0.20), int(s * 0.12)),
        (int(s * 0.42), int(s * 0.12)),
        (int(s * 0.28), int(s * 0.88)),
        (int(s * 0.06), int(s * 0.88)),
    ], fill=(*color, 255))
    # 右侧斜切双臂（<）
    d.polygon([
        (int(s * 0.66), int(s * 0.12)),
        (int(s * 0.90), int(s * 0.12)),
        (int(s * 0.58), int(s * 0.50)),
        (int(s * 0.80), int(s * 0.88)),
        (int(s * 0.56), int(s * 0.88)),
        (int(s * 0.36), int(s * 0.50)),
    ], fill=(*color, 255))
    return im.resize((size, size), Image.Resampling.LANCZOS)


def _circular_avatar(avatar: Image.Image, size: int, ring_color: tuple[int, int, int], ring_w: int) -> Image.Image:
    fit = ImageOps.fit(avatar, (size, size), Image.Resampling.LANCZOS, centering=(0.5, 0.38))
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
    out = Image.new("RGBA", (size + ring_w * 2, size + ring_w * 2), (0, 0, 0, 0))
    ImageDraw.Draw(out).ellipse((0, 0, out.width - 1, out.height - 1), fill=(*ring_color, 255))
    out.paste(fit, (ring_w, ring_w), mask)
    return out


def paste_brand_badge(
    canvas: Image.Image,
    x: int,
    y: int,
    height: int,
    *,
    brand_name: str,
    avatar: Image.Image | None,
    accent: tuple[int, int, int],
    dark_ink: bool,
    logo_path: Path | None = None,
) -> int:
    """在封面左上角绘制胶囊徽章，返回徽章实际高度。"""
    label = brand_name.strip()
    if not label and avatar is None:
        return 0
    ink = DARK_INK if dark_ink else LIGHT_INK
    pad_x = max(8, round(height * 0.28))
    gap = max(6, round(height * 0.18))

    av_img = None
    if avatar is not None:
        av_size = max(16, round(height * 0.78))
        ring_w = max(2, round(height * 0.045))
        ring = DARK_INK if dark_ink else accent
        av_img = _circular_avatar(avatar, av_size, ring, ring_w)

    brand_img = extract_logo_transparent(logo_path, dark_ink=dark_ink) if logo_path else None
    text_font = None
    text_w = 0
    k_img = None
    if brand_img is not None:
        scale = (height * 0.56) / brand_img.height
        bw, bh = max(1, round(brand_img.width * scale)), max(1, round(brand_img.height * scale))
        brand_img = brand_img.resize((bw, bh), Image.Resampling.LANCZOS)
        content_w = bw
    elif label:
        k_size = max(12, round(height * 0.50))
        k_img = _draw_k_mark(k_size, ink)
        font_size = max(12, round(height * 0.44))
        text_font = _font(font_size, latin=False)
        bbox = text_font.getbbox(label)
        text_w = bbox[2] - bbox[0]
        content_w = k_size + max(4, round(gap * 0.65)) + text_w
    else:
        content_w = 0

    parts = [p for p in (av_img.width if av_img else 0, content_w) if p > 0]
    pill_w = pad_x * 2 + sum(parts) + (gap if len(parts) == 2 else 0)
    pill = Image.new("RGBA", (pill_w, height), (0, 0, 0, 0))
    bg = (255, 255, 255, 118) if dark_ink else (12, 16, 22, 148)
    border = (15, 23, 36, 48) if dark_ink else (255, 255, 255, 62)
    ImageDraw.Draw(pill).rounded_rectangle(
        (0, 0, pill_w - 1, height - 1),
        radius=height // 2,
        fill=bg,
        outline=border,
        width=max(1, height // 44),
    )

    cx = pad_x
    if av_img is not None:
        pill.alpha_composite(av_img, (cx, (height - av_img.height) // 2))
        cx += av_img.width + gap
    if brand_img is not None:
        pill.alpha_composite(brand_img, (cx, (height - brand_img.height) // 2))
    elif k_img is not None and text_font is not None:
        pill.alpha_composite(k_img, (cx, (height - k_img.height) // 2))
        cx += k_img.width + max(4, round(gap * 0.65))
        d = ImageDraw.Draw(pill)
        tb = text_font.getbbox(label)
        ty = (height - (tb[3] - tb[1])) // 2 - tb[1]
        d.text((cx, ty), label, font=text_font, fill=(*ink, 255))

    rgba = canvas.convert("RGBA")
    rgba.alpha_composite(pill, (x, y))
    canvas.paste(rgba.convert("RGB"))
    return height

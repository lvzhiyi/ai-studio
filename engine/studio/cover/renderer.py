"""按目标画幅分别构图。图片、标题与品牌色是独立的输入。"""
from __future__ import annotations

from math import cos, pi, sin

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageOps

from .brand import paste_brand_badge
from .selector import Source
from .typography import draw_copy

DARK = (12, 16, 22)
LIGHT = (249, 250, 252)


def _rect(size, bounds):
    w, h = size
    x0, y0, x1, y1 = bounds
    return round(x0 * w), round(y0 * h), round((x1 - x0) * w), round((y1 - y0) * h)


def _window(source: Source, size, focal, safe):
    """计算原图缩放与平移。自动模式给人脸留出额头、下巴，手选焦点优先。"""
    sw, sh = source.image.size
    w, h = size
    x, y, bw, bh = safe
    scale = max(w / sw, h / sh)
    fx, fy = focal or (.5, .5)
    if source.faces and not focal:
        left, top, right, bottom = source.faces[0]
        fx, fy = (left + right) / 2, (top + bottom) / 2
        scale = min(scale, .87 * bw / ((right - left) * sw), .84 * bh / ((bottom - top) * sh))
    rw, rh = max(1, round(sw * scale)), max(1, round(sh * scale))

    def offset(n, dest, pos, start, length):
        target = round(start + length / 2 - n * pos)
        return min(max(target, min(0, dest - n)), max(0, dest - n))

    dx, dy = offset(rw, w, fx, x, bw), offset(rh, h, fy, y, bh)
    if source.faces and not focal:
        # 边缘人脸不能靠普通居中裁切救回，允许少量延展背景。
        dx = max(round(x - left * rw), min(dx, round(x + bw - right * rw)))
        dy = max(round(y - top * rh), min(dy, round(y + bh - bottom * rh)))
    return dx, dy, rw, rh


def _photo(source: Source, size, focal, safe) -> Image.Image:
    w, h = size
    dx, dy, rw, rh = _window(source, size, focal, safe)
    # 只采样可见区域，极端长图也不创建超大中间位图。
    image = source.image
    left, top = max(0, dx), max(0, dy)
    right, bottom = min(w, dx + rw), min(h, dy + rh)
    sx, sy = image.width / rw, image.height / rh
    crop = ((left - dx) * sx, (top - dy) * sy,
            min(image.width, (right - dx) * sx), min(image.height, (bottom - dy) * sy))
    detail = image.resize((right - left, bottom - top), Image.Resampling.LANCZOS, box=crop)
    if detail.size == size:
        return detail
    backdrop = ImageOps.fit(image, (max(1, w // 8), max(1, h // 8))).filter(ImageFilter.GaussianBlur(8))
    out = backdrop.resize(size)
    out.paste(detail, (left, top))
    return out


def _graphic(size, accent, background):
    """缺少实物素材时使用频道配色的线框插画，避免拿带字幕的合成帧兜底。"""
    w, h = size
    im = Image.new("RGB", (w, h), background)
    draw = ImageDraw.Draw(im)
    u = min(w, h)
    for i in range(54):
        turn = i * pi / 80
        cx, cy = w / 2 + .17 * u * cos(turn * 2.3), h / 2 + .16 * u * sin(turn * 2.3)
        vertices = []
        for j in range(121):
            x = .307 * u * cos(j * pi / 60)
            y = .223 * u * sin(j * pi / 60)
            vertices.append((cx + x * cos(turn) - y * sin(turn), cy + x * sin(turn) + y * cos(turn)))
        color = tuple(round(a + (b - a) * (.22 + .78 * i / 53)) for a, b in zip(background, accent))
        draw.line(vertices, fill=color, width=max(2, u // 330))
    return im


def _portrait(canvas, source, focal):
    w, h = canvas.size
    wide = w > h
    # 文字一侧只留渐隐的背景，右侧或上方的安全区容纳整张脸。
    x, y, pw, ph = _rect(canvas.size, (.36, 0, 1, 1) if wide else (0, 0, 1, .74))
    safe = _rect((pw, ph), (.31, .10, .89, .86) if wide else (.09, .12, .91, .65))
    image = _photo(source, (pw, ph), focal, safe)
    axis = pw if wide else ph
    start, end = (.07, .39) if wide else (.51, .99)
    fade = Image.new("L", (axis, 1) if wide else (1, axis))
    fade.putdata([round(255 * max(0, min(1, (i / axis - start) / (end - start)))) for i in range(axis)])
    canvas.paste(image, (x, y), (fade if wide else ImageOps.invert(fade)).resize(image.size))


def _inset(canvas, source, focal, area, accent, background, *, product):
    x, y, w, h = _rect(canvas.size, area)
    if not source.image:
        canvas.paste(_graphic((w, h), accent, background), (x, y))
        return
    if product and focal is None:
        # 默认完整保留产品截图，指定焦点后才放大裁切。
        scale = min(w / source.image.width, h / source.image.height)
        shape = tuple(max(1, round(n * scale)) for n in source.image.size)
        detail = source.image.resize(shape, Image.Resampling.LANCZOS)
        x += (w - detail.width) // 2
        y += (h - detail.height) // 2
        w, h = detail.size
    else:
        detail = _photo(source, (w, h), focal, _rect((w, h), (.05, .05, .95, .95)))
    radius = min(w, h) // 22
    if product:
        d = ImageDraw.Draw(canvas)
        d.rounded_rectangle((x - 3, y - 3, x + w + 3, y + h + 3), radius + 3, fill=accent)
    mask = Image.new("L", (w, h))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1), radius, fill=255)
    canvas.paste(detail, (x, y), mask)


def _parse_hex_color(value: object) -> tuple[int, int, int] | None:
    if not isinstance(value, str):
        return None
    s = value.strip()
    if len(s) == 7 and s.startswith("#"):
        try:
            return int(s[1:3], 16), int(s[3:5], 16), int(s[5:7], 16)
        except ValueError:
            return None
    return None


def render(size: tuple[int, int], template: str, source: Source, title: str, subtitle: str,
           highlight: str, accent: tuple[int, int, int], focal: tuple[float, float] | None, *,
           brand_name: str = "", avatar: Image.Image | None = None,
           logo_path: Path | None = None, text_style: dict | None = None) -> Image.Image:
    w, h = size
    wide, tall = w > h, h / w > 1.6
    style = text_style if isinstance(text_style, dict) else {}
    font_style = str(style.get("font") or "default")
    try:
        font_scale = max(0.5, min(1.8, float(style.get("fontScale") or 1.0)))
    except (TypeError, ValueError):
        font_scale = 1.0
    background, ink, emphasis = DARK, LIGHT, accent
    if template == "metric":
        background, ink, emphasis = accent, (33, 44, 58), (5, 8, 14)
    ink = _parse_hex_color(style.get("textColor")) or ink
    emphasis = _parse_hex_color(style.get("accentColor")) or emphasis
    has_badge = bool(brand_name.strip() or (avatar is not None and template != "portrait"))
    canvas = Image.new("RGB", size, background)
    if template == "portrait":
        bounds = (.06, .18 if has_badge else .11, .50, .89) if wide else (
            .075, .56 if has_badge else .54, .925, .81 if tall else .935
        )
        if source.image:
            _portrait(canvas, source, focal)
        else:
            area = (.51, .05, .975, .95) if wide else (.075, .025, .925, .515)
            _inset(canvas, source, focal, area, accent, background, product=False)
    elif template == "product":
        bounds = (.055, .19 if has_badge else .12, .46, .88) if wide else (
            .075, .175 if (has_badge and tall) else (.16 if has_badge else .075), .925, .445
        )
        area = (.50, .08, .95, .92) if wide else (.065, .475, .935, .81 if tall else .94)
        _inset(canvas, source, focal, area, accent, background, product=True)
    else:
        bounds = (.055, .185 if has_badge else .10, .58, .90) if wide else (
            .07, .175 if (has_badge and tall) else (.16 if has_badge else .07), .93, .50
        )
        area = (.62, .07, .96, .93) if wide else (.07, .53, .93, .81 if tall else .94)
        _inset(canvas, source, focal, area, emphasis, background, product=False)
    if has_badge:
        bx = round(w * (0.055 if wide else 0.065))
        by = round(h * (0.115 if tall else 0.055))
        bh = max(36, round(min(w, h) * (0.095 if wide else 0.088)))
        paste_brand_badge(
            canvas, bx, by, bh,
            brand_name=brand_name,
            # portrait 模板用图2作大主图，左上角仅放纯品牌标避免重复头像
            avatar=None if template == "portrait" else avatar,
            accent=accent,
            dark_ink=template == "metric",
            logo_path=logo_path,
        )
    draw_copy(ImageDraw.Draw(canvas), _rect(size, bounds), title, subtitle, highlight, emphasis, ink,
              metric=template == "metric", font_style=font_style, font_scale=font_scale)
    return canvas

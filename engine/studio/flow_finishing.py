"""横屏讲解的字幕重点、出镜标识和轻音乐。原素材与导出的干声不做包装。"""
from __future__ import annotations

import math
import re
from pathlib import Path

from PIL import Image, ImageDraw

from . import packaging

# 数字和单位一起着色，避免观众混淆秒与毫秒等相近单位。
_FOCUS = re.compile(
    r"\d+(?:[.,]\d+)*(?:\s*(?:[kmgt]i?b|mhz|ghz|fps|ms|px|毫米|毫秒|分钟|小时|秒|次|倍|帧|米|%|％|元))?"
    r"|[a-zA-Z][a-zA-Z0-9+#-]*(?:\.[a-zA-Z0-9]+)*", re.I,
)


def caption(text: str) -> Image.Image:
    """以单条字幕为时间单位，高亮读数或产品名。"""
    font = packaging.find_font(58, bold=True)
    hits = list(_FOCUS.finditer(text))
    focus = next((m for m in hits if m[0][0].isdigit()), hits[0] if hits else None)
    start, end = focus.span() if focus else (0, 0)
    parts = text[:start], text[start:end], text[end:]
    advances = [font.getlength(s) for s in parts]
    width = math.ceil(sum(advances)) + 60
    strip = Image.new("RGBA", (width, 98))
    draw = ImageDraw.Draw(strip)
    draw.rounded_rectangle((0, 0, width - 1, 97), radius=21, fill=(12, 14, 17, 202))
    _, top, _, bottom = font.getbbox(text)
    x = 30
    for i, part in enumerate(parts):
        draw.text((x, (98 - bottom - top) // 2), part, font=font,
                  fill=(255, 218, 95) if i == 1 else "white")
        x += advances[i]
    strip.thumbnail((1610, 98), Image.Resampling.LANCZOS)
    return strip


def bilingual_caption(zh: str, en: str) -> Image.Image:
    """共用一块底板，中英各占一行，按实际字形居中并留出上下边距。"""
    rows = []
    for text, lang, size, height, center, color in (
        (zh, "zh", 48, 48, 33, "white"),
        (en, "en", 42, 40, 87, (216, 232, 248)),
    ):
        font = packaging.find_font(size, bold=True, language=lang)
        left, top, right, bottom = font.getbbox(text)
        line = Image.new("RGBA", (max(1, right - left), max(1, bottom - top)))
        ImageDraw.Draw(line).text((-left, -top), text, font=font, fill=color)
        line.thumbnail((1550, height), Image.Resampling.LANCZOS)
        rows.append((line, center))

    width = max(line.width for line, _ in rows) + 60
    strip = Image.new("RGBA", (width, 116))
    ImageDraw.Draw(strip).rounded_rectangle((0, 0, width - 1, 115), radius=20, fill=(12, 14, 17, 212))
    for line, center in rows:
        strip.alpha_composite(line, ((width - line.width) // 2, center - line.height // 2))
    return strip


def disclosure(dest: Path) -> None:
    font = packaging.find_font(29, bold=True)
    label = "AI 数字分身"
    _, top, right, bottom = font.getbbox(label)
    tag = Image.new("RGBA", (right + 70, 54))
    draw = ImageDraw.Draw(tag)
    draw.rounded_rectangle((0, 0, tag.width - 1, 53), 27, fill=(8, 11, 14, 148),
                           outline=(255, 255, 255, 65))
    draw.ellipse((18, 21, 30, 33), fill=(107, 236, 208))
    draw.text((44, (54 - bottom - top) // 2), label, font=font, fill="white")
    tag.save(dest)


def music_mix(duration: float, work: Path) -> tuple[list[str], str]:
    """输入依次为画面、人声。循环短配乐，按连续人声闪避，不在切镜处重新起拍。"""
    track = packaging.resolve_bgm("warm_lofi", duration, work)
    fade = min(1.2, duration / 4)
    return ["-stream_loop", "-1", "-i", str(track)], (
        f"[2:a]atrim=duration={duration:.6f},asetpts=PTS-STARTPTS,volume=0.14,"
        f"afade=t=in:d={min(.4, fade):.4f},afade=t=out:st={duration - fade:.4f}:d={fade:.4f}[bed];"
        "[1:a]asplit=2[voice][key];"
        "[bed][key]sidechaincompress=threshold=0.025:ratio=5:attack=25:release=320[soft];"
        "[voice][soft]amix=inputs=2:duration=first:normalize=0,"
        "alimiter=limit=0.95:level=0:latency=1[mix]"
    )

"""16:9（1920x1080@30fps）秋芝风教程动态视觉原语渲染器与程序化 UI 音效合成。"""
from __future__ import annotations

import math
import subprocess
import tempfile
from pathlib import Path
from typing import Callable

import numpy as np
import soundfile as sf
from PIL import Image, ImageDraw, ImageFilter

from . import packaging
from .artifacts import artifact_path

CANVAS_W = 1920
CANVAS_H = 1080
FPS = 30
SIDEBAR_W = 210
AVATAR_SAFE_SIZE = 220

BG_DARK = (10, 11, 14)       # #0A0B0E
BG_CARD = (19, 22, 30)       # #13161E
BORDER_DARK = (42, 48, 62)
BG_LIGHT = (247, 248, 250)   # #F7F8FA
TEXT_WHITE = (244, 246, 250)
TEXT_MUTED = (164, 172, 188)
TEXT_INK = (16, 19, 26)
CALLOUT_ORANGE = (255, 132, 36, 255)

THEME_ACCENTS: dict[str, tuple[int, int, int]] = {
    "lime": (217, 255, 63),
    "cyan": (56, 189, 248),
    "amber": (255, 159, 28),
}


def resolve_accent(accent: str | None) -> tuple[int, int, int]:
    """解析主题高亮色，未知值回退到荧光黄绿 lime。"""
    key = str(accent or "lime").strip().lower()
    return THEME_ACCENTS.get(key, THEME_ACCENTS["lime"])


def _ease_out_cubic(t: float) -> float:
    t = max(0.0, min(1.0, float(t)))
    return 1.0 - (1.0 - t) ** 3


def _ease_out_back(t: float) -> float:
    t = max(0.0, min(1.0, float(t)))
    c1 = 1.4
    c3 = c1 + 1.0
    return max(0.0, min(1.08, 1.0 + c3 * ((t - 1.0) ** 3) + c1 * ((t - 1.0) ** 2)))


def _lerp_color(c0: tuple[int, int, int], c1: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, float(t)))
    return (
        int(c0[0] + (c1[0] - c0[0]) * t),
        int(c0[1] + (c1[1] - c0[1]) * t),
        int(c0[2] + (c1[2] - c0[2]) * t),
    )


def _probe_duration(path: Path) -> float:
    res = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        raise RuntimeError(f"无法读取媒体时长：{path.name}")
    for line in res.stdout.splitlines():
        try:
            val = float(line.strip())
        except ValueError:
            continue
        if 0.0 < val < 86400.0:
            return val
    return 0.0


def _dark_grid_base(width: int = CANVAS_W, height: int = CANVAS_H) -> Image.Image:
    """构建 #0A0B0E 极简科技深黑底板（带极微弱网格纹理）。"""
    img = Image.new("RGB", (width, height), BG_DARK)
    draw = ImageDraw.Draw(img)
    for x in range(210, width, 160):
        draw.line((x, 48, x, height - 48), fill=(18, 21, 28), width=1)
    for y in range(120, height, 160):
        draw.line((210, y, width - 48, y), fill=(18, 21, 28), width=1)
    return img


def _draw_dashed_line(
    draw: ImageDraw.ImageDraw,
    p1: tuple[float, float],
    p2: tuple[float, float],
    fill,
    *,
    width: int = 3,
    dash: int = 12,
    gap: int = 10,
) -> None:
    x1, y1 = p1
    x2, y2 = p2
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1.0:
        return
    ux, uy = dx / dist, dy / dist
    pos = 0.0
    step = max(2, dash + gap)
    while pos < dist:
        end = min(dist, pos + dash)
        draw.line(
            (x1 + ux * pos, y1 + uy * pos, x1 + ux * end, y1 + uy * end),
            fill=fill,
            width=width,
        )
        pos += step


def _draw_dashed_rounded_rect(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    fill,
    *,
    width: int = 5,
    dash: int = 18,
    gap: int = 12,
) -> None:
    x0, y0, x1, y1 = box
    _draw_dashed_line(draw, (x0, y0), (x1, y0), fill, width=width, dash=dash, gap=gap)
    _draw_dashed_line(draw, (x1, y0), (x1, y1), fill, width=width, dash=dash, gap=gap)
    _draw_dashed_line(draw, (x1, y1), (x0, y1), fill, width=width, dash=dash, gap=gap)
    _draw_dashed_line(draw, (x0, y1), (x0, y0), fill, width=width, dash=dash, gap=gap)


def _draw_pill(
    draw: ImageDraw.ImageDraw,
    cx: int,
    cy: int,
    text: str,
    font,
    *,
    fill,
    text_fill,
    outline=None,
    pad_x: int = 24,
    pad_y: int = 10,
    centered: bool = True,
) -> tuple[int, int, int, int]:
    tb = draw.textbbox((0, 0), text, font=font)
    tw = max(1, tb[2] - tb[0])
    th = max(1, tb[3] - tb[1])
    pw = tw + pad_x * 2
    ph = th + pad_y * 2
    x0 = cx - pw // 2 if centered else cx
    y0 = cy - ph // 2 if centered else cy
    x1 = x0 + pw
    y1 = y0 + ph
    draw.rounded_rectangle((x0, y0, x1, y1), radius=ph // 2, fill=fill, outline=outline, width=2 if outline else 0)
    tx = x0 + (pw - tw) // 2 - tb[0]
    ty = y0 + (ph - th) // 2 - tb[1]
    draw.text((tx, ty), text, font=font, fill=text_fill)
    return (x0, y0, x1, y1)


def _draw_node_icon(
    draw: ImageDraw.ImageDraw,
    cx: int,
    cy: int,
    radius: int,
    idx: int,
    accent_color: tuple[int, int, int],
) -> None:
    """绘制极简白色节点几何图标（无需外部 SVG 依赖）。"""
    draw.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), fill=(28, 34, 46), outline=accent_color, width=2)
    r = max(6, int(radius * 0.45))
    kind = idx % 4
    white = (248, 250, 252)
    if kind == 0:
        # Stacked layers
        for dy in (-r // 2, 0, r // 2):
            draw.rounded_rectangle((cx - r, cy + dy - 2, cx + r, cy + dy + 2), radius=2, fill=white)
    elif kind == 1:
        # Diamond / spark
        pts = [(cx, cy - r), (cx + r, cy), (cx, cy + r), (cx - r, cy)]
        draw.polygon(pts, fill=white)
    elif kind == 2:
        # Terminal chevron + bar
        draw.line((cx - r + 2, cy - r // 2, cx - 2, cy), fill=white, width=3)
        draw.line((cx - r + 2, cy + r // 2, cx - 2, cy), fill=white, width=3)
        draw.line((cx + 1, cy + r // 2, cx + r - 1, cy + r // 2), fill=white, width=3)
    else:
        # Connected dual node
        d = max(4, r // 2)
        draw.line((cx - d, cy, cx + d, cy), fill=white, width=2)
        draw.ellipse((cx - r, cy - 4, cx - r + 8, cy + 4), fill=white)
        draw.ellipse((cx + r - 8, cy - 4, cx + r, cy + 4), fill=white)


def reveal_times(count: int, duration: float, cues: list[dict]) -> list[float]:
    """条目优先在讲到下一句时出现，条目多于句子时在句内分布，留白时不弹新内容。"""
    if not cues:
        return [duration * 0.76 * i / max(1, count - 1) for i in range(count)]
    starts = []
    for i in range(count):
        if count <= len(cues):
            index = round(i * (len(cues) - 1) / max(1, count - 1))
            start = cues[index]["startSec"]
        else:
            position = i * len(cues) / count
            cue = cues[int(position)]
            start = cue["startSec"] + (position % 1) * (cue["endSec"] - cue["startSec"])
        starts.append(min(start, max(0, duration - 0.40)))
    return starts


def _stream_raw_mp4(
    out_mp4: Path,
    total_frames: int,
    frame_fn: Callable[[int], bytes],
    *,
    static_after: int | None = None,
    reveals: list[float] | None = None,
    width: int = CANVAS_W,
    height: int = CANVAS_H,
    fps: int = FPS,
) -> Path:
    """通过 ffmpeg rawvideo pipe 流式编码 H.264，静态保持帧复用避免重复绘图。"""
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    frames = max(1, int(total_frames))
    with artifact_path(out_mp4) as temp_mp4:
        cmd = [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{width}x{height}",
            "-r",
            str(fps),
            "-i",
            "pipe:0",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-pix_fmt",
            "yuv420p",
            "-r",
            str(fps),
            "-video_track_timescale",
            "15360",
            "-movflags",
            "+faststart",
            str(temp_mp4),
        ]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        assert proc.stdin is not None
        cached_bytes: bytes | None = None
        try:
            for idx in range(frames):
                # 讲解较长，条目间可能有数秒静帧，仅在动效时间窗内重绘。
                active = not reveals or idx <= fps or any(0 <= idx / fps - t <= 0.5 for t in reveals)
                if cached_bytes is None or (active and (static_after is None or idx <= static_after)):
                    cached_bytes = frame_fn(idx)
                proc.stdin.write(cached_bytes)
        finally:
            proc.stdin.close()
        stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
        if proc.stderr:
            proc.stderr.close()
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError("ffmpeg rawvideo 编码失败：\n" + stderr[-1200:])
    return out_mp4


def render_chapter_bumper_clip(
    badge: str,
    title: str,
    duration: float,
    out_mp4: Path,
    accent: str = "lime",
) -> Path:
    """原语 1：黑底居中荧光胶囊 + 居中大号白灰标题缓动缩放过场页。"""
    dur = max(0.5, float(duration))
    total_frames = max(1, int(round(dur * FPS)))
    anim_frames = max(1, min(total_frames, int(round(min(0.80, dur * 0.7) * FPS))))
    accent_color = resolve_accent(accent)

    clean_badge = str(badge or "STEP").strip() or "STEP"
    clean_title = str(title or "核心拆解").strip() or "核心拆解"

    f_badge = packaging.find_font(34, bold=True, language="zh")
    f_title = packaging.find_font(78, bold=True, language="zh")

    base_bg = _dark_grid_base(CANVAS_W, CANVAS_H)
    # 预先把标题与胶囊渲染到透明层以支持干净的缓动缩放与淡入
    overlay_layer = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay_layer)
    _draw_pill(
        od,
        CANVAS_W // 2,
        405,
        clean_badge,
        f_badge,
        fill=(*accent_color, 255),
        text_fill=(10, 11, 14, 255),
        pad_x=32,
        pad_y=12,
        centered=True,
    )
    lines = packaging.wrap_lines(od, clean_title, f_title, 1240, language="zh", max_lines=2) or [clean_title[:16]]
    ty = 472
    for ln in lines:
        tb = od.textbbox((0, 0), ln, font=f_title)
        tw = tb[2] - tb[0]
        th = tb[3] - tb[1]
        od.text(((CANVAS_W - tw) // 2 - tb[0], ty - tb[1]), ln, font=f_title, fill=(242, 244, 248, 255))
        ty += th + 24

    def render_frame(idx: int) -> bytes:
        progress = 1.0 if idx >= anim_frames - 1 else idx / max(1, anim_frames - 1)
        eased = _ease_out_cubic(progress)
        scale = 0.88 + 0.12 * eased
        canvas = base_bg.copy()
        draw = ImageDraw.Draw(canvas)

        # 底部细荧光装饰线展开
        bar_w = int(220 * eased)
        if bar_w > 4:
            draw.rounded_rectangle(
                (CANVAS_W // 2 - bar_w // 2, ty + 22, CANVAS_W // 2 + bar_w // 2, ty + 28),
                radius=3,
                fill=_lerp_color(BG_DARK, accent_color, eased),
            )

        if abs(scale - 1.0) < 0.002:
            comp = Image.alpha_composite(canvas.convert("RGBA"), overlay_layer)
        else:
            sw = max(2, int(CANVAS_W * scale))
            sh = max(2, int(CANVAS_H * scale))
            scaled = overlay_layer.resize((sw, sh), Image.Resampling.BILINEAR)
            if eased < 0.99:
                alpha = scaled.getchannel("A").point(lambda v: int(v * eased))
                scaled.putalpha(alpha)
            stage = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
            stage.paste(scaled, ((CANVAS_W - sw) // 2, (CANVAS_H - sh) // 2), scaled)
            comp = Image.alpha_composite(canvas.convert("RGBA"), stage)
        return comp.convert("RGB").tobytes()

    return _stream_raw_mp4(out_mp4, total_frames, render_frame, static_after=anim_frames - 1)


def render_split_agenda_clip(
    title: str,
    items: list[str],
    duration: float,
    out_mp4: Path,
    *,
    rec_video_path: Path | None = None,
    accent: str = "lime",
    cues: list[dict] | None = None,
) -> Path:
    """原语 2：左 35% 圆角人像框（或极简图标卡）+ 右 65% 纯白极简大纲页，条目逐条滑入。"""
    dur = max(0.5, float(duration))
    total_frames = max(1, int(round(dur * FPS)))
    accent_color = resolve_accent(accent)

    split_x = 672  # 35% of 1920
    box_x, box_y, box_w, box_h = 48, 140, 580, 800
    clean_title = str(title or "今日核心内容").strip() or "今日核心内容"
    clean_items = [str(x).strip() for x in (items or []) if str(x).strip()][:5]
    if not clean_items:
        clean_items = ["核心流程拆解", "实操要点与演示", "避坑边界总结"]

    stagger_sec = min(0.24, (dur * 0.45) / max(1, len(clean_items)))
    item_anim_sec = min(0.38, dur * 0.35)
    starts = reveal_times(len(clean_items), dur, cues) if cues is not None else [
        0.08 + i * stagger_sec for i in range(len(clean_items))
    ]
    anim_end_sec = min(dur, starts[-1] + item_anim_sec + 0.12)
    static_after = max(0, min(total_frames - 1, int(math.ceil(anim_end_sec * FPS))))

    f_tag = packaging.find_font(24, bold=True, language="zh")
    f_title = packaging.find_font(54, bold=True, language="zh")
    f_num = packaging.find_font(26, bold=True, language="en")
    f_item = packaging.find_font(34, bold=False, language="zh")

    has_cam = bool(rec_video_path and Path(rec_video_path).is_file())

    def _draw_agenda_canvas(idx: int, *, transparent_cam: bool) -> Image.Image:
        t = idx / FPS
        mode = "RGBA" if transparent_cam else "RGB"
        canvas = Image.new(mode, (CANVAS_W, CANVAS_H), (*BG_DARK, 255) if transparent_cam else BG_DARK)
        draw = ImageDraw.Draw(canvas)

        # 右 65% 纯白极简大纲底板 (#F7F8FA)
        right_fill = (*BG_LIGHT, 255) if transparent_cam else BG_LIGHT
        draw.rectangle((split_x, 0, CANVAS_W, CANVAS_H), fill=right_fill)

        # 左 35% 圆角人像框或极简深色图标卡
        if transparent_cam:
            # 将圆角框内 Alpha 挖空，使底层人像透出
            mask = Image.new("L", (CANVAS_W, CANVAS_H), 255)
            ImageDraw.Draw(mask).rounded_rectangle(
                (box_x, box_y, box_x + box_w, box_y + box_h), radius=24, fill=0
            )
            r_ch, g_ch, b_ch, _ = canvas.split()
            canvas = Image.merge("RGBA", (r_ch, g_ch, b_ch, mask))
            draw = ImageDraw.Draw(canvas)
            draw.rounded_rectangle(
                (box_x, box_y, box_x + box_w, box_y + box_h),
                radius=24,
                outline=(*accent_color, 210),
                width=3,
            )
        else:
            draw.rounded_rectangle(
                (box_x, box_y, box_x + box_w, box_y + box_h),
                radius=24,
                fill=BG_CARD,
                outline=BORDER_DARK,
                width=2,
            )
            cx, cy = box_x + box_w // 2, box_y + box_h // 2 - 20
            draw.ellipse((cx - 72, cy - 72, cx + 72, cy + 72), fill=(26, 31, 42), outline=accent_color, width=3)
            # Play / agenda geometric icon
            draw.polygon([(cx - 18, cy - 26), (cx + 28, cy), (cx - 18, cy + 26)], fill=accent_color)
            _draw_pill(
                draw,
                cx,
                cy + 128,
                "AGENDA",
                f_tag,
                fill=(28, 33, 44),
                text_fill=accent_color,
                outline=BORDER_DARK,
                pad_x=22,
                pad_y=8,
                centered=True,
            )

        # 右侧顶部荧光小标签与大纲标题
        rx = split_x + 88
        max_rw = CANVAS_W - rx - 88
        _draw_pill(
            draw,
            rx,
            128,
            "TODAY'S ROADMAP",
            f_tag,
            fill=(*accent_color, 255) if transparent_cam else accent_color,
            text_fill=(*TEXT_INK, 255) if transparent_cam else TEXT_INK,
            pad_x=20,
            pad_y=8,
            centered=False,
        )
        title_lines = packaging.wrap_lines(draw, clean_title, f_title, max_rw, language="zh", max_lines=2) or [clean_title]
        curr_y = 198
        ink_fill = (*TEXT_INK, 255) if transparent_cam else TEXT_INK
        for ln in title_lines:
            draw.text((rx, curr_y), ln, font=f_title, fill=ink_fill)
            tb = draw.textbbox((0, 0), ln, font=f_title)
            curr_y += (tb[3] - tb[1]) + 16

        curr_y += 28
        row_gap = 20
        avail_h = max(300, 960 - curr_y)
        row_h = min(112, max(82, (avail_h - row_gap * max(0, len(clean_items) - 1)) // max(1, len(clean_items))))

        for item_idx, text in enumerate(clean_items):
            start_t = starts[item_idx]
            local = (t - start_t) / max(0.05, item_anim_sec)
            if local <= 0.0:
                continue
            eased = _ease_out_cubic(local)
            dx = int(68 * (1.0 - eased))
            ix = rx + dx
            iy = curr_y + item_idx * (row_h + row_gap)

            card_bg = _lerp_color(BG_LIGHT, (255, 255, 255), eased)
            card_border = _lerp_color(BG_LIGHT, (218, 223, 232), eased)
            txt_col = _lerp_color(BG_LIGHT, TEXT_INK, eased)
            num_bg = _lerp_color(BG_LIGHT, accent_color, eased)

            draw.rounded_rectangle(
                (ix, iy, ix + max_rw, iy + row_h),
                radius=18,
                fill=(*card_bg, 255) if transparent_cam else card_bg,
                outline=(*card_border, 255) if transparent_cam else card_border,
                width=2,
            )
            num_box = (ix + 22, iy + (row_h - 46) // 2, ix + 74, iy + (row_h + 46) // 2)
            draw.rounded_rectangle(num_box, radius=12, fill=(*num_bg, 255) if transparent_cam else num_bg)
            num_str = f"{item_idx + 1:02d}"
            ntb = draw.textbbox((0, 0), num_str, font=f_num)
            draw.text(
                (num_box[0] + (52 - (ntb[2] - ntb[0])) // 2 - ntb[0], num_box[1] + (46 - (ntb[3] - ntb[1])) // 2 - ntb[1]),
                num_str,
                font=f_num,
                fill=ink_fill,
            )

            item_lines = packaging.wrap_lines(draw, text, f_item, max_rw - 122, language="zh", max_lines=2)
            line_text = " ".join(item_lines) if len(item_lines) <= 1 else item_lines[0]
            if len(item_lines) == 2:
                lh = draw.textbbox((0, 0), item_lines[0], font=f_item)
                lh_px = lh[3] - lh[1]
                ty = iy + max(12, (row_h - lh_px * 2 - 8) // 2)
                for ln in item_lines:
                    draw.text((ix + 96, ty), ln, font=f_item, fill=(*txt_col, 255) if transparent_cam else txt_col)
                    ty += lh_px + 8
            else:
                tb = draw.textbbox((0, 0), line_text, font=f_item)
                ty = iy + (row_h - (tb[3] - tb[1])) // 2 - tb[1]
                draw.text((ix + 96, ty), line_text, font=f_item, fill=(*txt_col, 255) if transparent_cam else txt_col)

        return canvas

    if not has_cam:
        return _stream_raw_mp4(
            out_mp4,
            total_frames,
            lambda idx: _draw_agenda_canvas(idx, transparent_cam=False).tobytes(),
            static_after=static_after,
            reveals=starts,
        )

    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(out_mp4) as temp_mp4:
        fc = (
            f"[0:v]scale={box_w}:{box_h}:force_original_aspect_ratio=increase,"
            f"crop={box_w}:{box_h},fps={FPS},tpad=stop_mode=clone:stop_duration={dur:.3f},"
            f"pad={CANVAS_W}:{CANVAS_H}:{box_x}:{box_y}:color=#0A0B0E[bg];"
            f"[bg][1:v]overlay=0:0:shortest=1,format=yuv420p[vout]"
        )
        cmd = [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-i",
            str(rec_video_path),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            f"{CANVAS_W}x{CANVAS_H}",
            "-r",
            str(FPS),
            "-i",
            "pipe:0",
            "-filter_complex",
            fc,
            "-map",
            "[vout]",
            "-an",
            "-t",
            f"{dur:.3f}",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-r",
            str(FPS),
            "-video_track_timescale",
            "15360",
            "-movflags",
            "+faststart",
            str(temp_mp4),
        ]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        assert proc.stdin is not None
        cached_rgba: bytes | None = None
        try:
            for idx in range(total_frames):
                if idx >= static_after and cached_rgba is not None:
                    raw = cached_rgba
                else:
                    raw = _draw_agenda_canvas(idx, transparent_cam=True).tobytes()
                    if idx >= static_after:
                        cached_rgba = raw
                proc.stdin.write(raw)
        finally:
            proc.stdin.close()
        stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
        if proc.stderr:
            proc.stderr.close()
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError("split_agenda 人像合成失败：\n" + stderr[-1200:])
    return out_mp4


def _normalize_graph_nodes(seg: dict) -> list[dict]:
    raw_nodes = seg.get("graphNodes") or seg.get("graph_nodes")
    nodes: list[dict] = []
    if isinstance(raw_nodes, list):
        for item in raw_nodes:
            if isinstance(item, dict) and str(item.get("title") or "").strip():
                badges = [str(b).strip() for b in (item.get("badges") or []) if str(b).strip()][:3]
                nodes.append({
                    "title": str(item["title"]).strip(),
                    "subtitle": str(item.get("subtitle") or "").strip(),
                    "badges": badges,
                    "group": str(item.get("group") or "").strip(),
                })
    if not nodes:
        raw_items = seg.get("cardItems") or seg.get("card_items") or []
        for idx, item in enumerate(raw_items):
            txt = str(item).strip()
            if txt:
                nodes.append({"title": txt, "subtitle": "", "badges": [], "group": "A" if idx % 2 == 0 else "B"})
    if not nodes:
        fallback = str(seg.get("cardTitle") or seg.get("label") or seg.get("narration") or "核心节点").strip()
        nodes.append({"title": fallback[:32], "subtitle": "", "badges": [], "group": ""})
    return nodes[:6]


def render_knowledge_graph_clip(
    seg: dict,
    duration: float,
    out_mp4: Path,
    accent: str = "lime",
    cues: list[dict] | None = None,
) -> Path:
    """原语 3：纯黑底动态知识图谱（compare / tree / flow / unlock_cards），保留左下角 220x220 安全区。"""
    dur = max(0.5, float(duration))
    total_frames = max(1, int(round(dur * FPS)))
    accent_color = resolve_accent(accent)

    layout = str(seg.get("graphLayout") or seg.get("graph_layout") or "flow").strip().lower()
    if layout not in ("compare", "tree", "flow", "unlock_cards"):
        layout = "flow"

    nodes = _normalize_graph_nodes(seg)
    title = str(seg.get("cardTitle") or seg.get("card_title") or seg.get("label") or "知识结构图谱").strip()
    callout = str(seg.get("callout") or "").strip()

    # 内容安全区：避开左侧 210px 导航栏与左下角 220x220 圆头像
    area_x0, area_y0, area_x1, area_y1 = 256, 224, 1848, 960
    area_w = area_x1 - area_x0
    area_h = area_y1 - area_y0

    # 计算每个节点卡片几何位置 [(x, y, w, h, node_dict)]
    boxes: list[tuple[int, int, int, int, dict]] = []
    edges: list[tuple[tuple[int, int], tuple[int, int], int]] = []  # (p1, p2, target_node_idx)

    n = len(nodes)
    if layout == "compare":
        groups = [nd.get("group") for nd in nodes if nd.get("group")]
        unique_groups = list(dict.fromkeys(groups))
        if len(unique_groups) >= 2:
            g0, g1 = unique_groups[0], unique_groups[1]
            left_nodes = [nd for nd in nodes if nd.get("group") == g0][:3]
            right_nodes = [nd for nd in nodes if nd.get("group") != g0][:3]
        else:
            half = max(1, (n + 1) // 2)
            left_nodes = nodes[:half]
            right_nodes = nodes[half:] or [{"title": "传统人工方案", "subtitle": "", "badges": ["对比"], "group": "B"}]
        col_w = 640
        left_x = area_x0 + 48
        right_x = area_x1 - col_w - 48
        for col_idx, col_list in enumerate((left_nodes, right_nodes)):
            cx0 = left_x if col_idx == 0 else right_x
            cnt = len(col_list)
            card_h = min(195, max(135, (area_h - 40 - 24 * max(0, cnt - 1)) // max(1, cnt)))
            top_y = area_y0 + max(10, (area_h - (cnt * card_h + max(0, cnt - 1) * 24)) // 2)
            for ri, nd in enumerate(col_list):
                boxes.append((cx0, top_y + ri * (card_h + 24), col_w, card_h, nd))
        for li in range(min(len(left_nodes), len(right_nodes))):
            lb = boxes[li]
            rb = boxes[len(left_nodes) + li]
            edges.append(((lb[0] + lb[2], lb[1] + lb[3] // 2), (rb[0], rb[1] + rb[3] // 2), len(left_nodes) + li))

    elif layout == "tree":
        root_nd = {"title": title, "subtitle": callout or "核心主题", "badges": ["ROOT"], "group": "root"}
        root_w, root_h = 520, 148
        root_x = area_x0 + (area_w - root_w) // 2
        root_y = area_y0 + 18
        boxes.append((root_x, root_y, root_w, root_h, root_nd))
        children = nodes[:5]
        cnt = len(children)
        gap_x = 28
        cw = min(360, (area_w - gap_x * max(0, cnt - 1)) // max(1, cnt))
        total_cw = cnt * cw + max(0, cnt - 1) * gap_x
        start_cx = area_x0 + (area_w - total_cw) // 2
        cy = root_y + root_h + 132
        ch = min(290, area_y1 - cy - 20)
        for ci, nd in enumerate(children):
            bx = start_cx + ci * (cw + gap_x)
            boxes.append((bx, cy, cw, ch, nd))
            edges.append(((root_x + root_w // 2, root_y + root_h), (bx + cw // 2, cy), ci + 1))

    elif layout == "unlock_cards":
        cols = 2 if n <= 4 else 3
        rows = math.ceil(n / cols)
        gap_x, gap_y = 34, 32
        cw = (area_w - gap_x * (cols - 1)) // cols
        ch = min(290, (area_h - gap_y * max(0, rows - 1)) // max(1, rows))
        top_y = area_y0 + max(0, (area_h - (rows * ch + max(0, rows - 1) * gap_y)) // 2)
        for i, nd in enumerate(nodes):
            r, c = divmod(i, cols)
            bx = area_x0 + c * (cw + gap_x)
            by = top_y + r * (ch + gap_y)
            boxes.append((bx, by, cw, ch, nd))
            if i > 0 and c > 0:
                prev = boxes[i - 1]
                edges.append(((prev[0] + prev[2], prev[1] + prev[3] // 2), (bx, by + ch // 2), i))

    else:  # flow
        cols = n if n <= 4 else 3
        rows = math.ceil(n / cols)
        gap_x, gap_y = 44, 48
        cw = min(430, (area_w - gap_x * max(0, cols - 1)) // max(1, cols))
        ch = min(280, (area_h - gap_y * max(0, rows - 1)) // max(1, rows))
        total_w = cols * cw + max(0, cols - 1) * gap_x
        start_x = area_x0 + (area_w - total_w) // 2
        top_y = area_y0 + max(0, (area_h - (rows * ch + max(0, rows - 1) * gap_y)) // 2)
        for i, nd in enumerate(nodes):
            r, c = divmod(i, cols)
            bx = start_x + c * (cw + gap_x)
            by = top_y + r * (ch + gap_y)
            boxes.append((bx, by, cw, ch, nd))
            if i > 0:
                prev = boxes[i - 1]
                if c > 0:
                    edges.append(((prev[0] + prev[2], prev[1] + prev[3] // 2), (bx, by + ch // 2), i))
                else:
                    edges.append(((prev[0] + prev[2] // 2, prev[1] + prev[3]), (bx + cw // 2, by), i))

    stagger = min(0.28, (dur * 0.55) / max(1, len(boxes)))
    node_anim = min(0.35, dur * 0.32)
    starts = reveal_times(len(boxes), dur, cues) if cues is not None else [
        0.06 + i * stagger for i in range(len(boxes))
    ]
    anim_end = min(dur, starts[-1] + node_anim + 0.09)
    static_after = max(0, min(total_frames - 1, int(math.ceil(anim_end * FPS))))

    f_pill = packaging.find_font(24, bold=True, language="zh")
    f_header = packaging.find_font(50, bold=True, language="zh")
    f_node_title = packaging.find_font(30 if len(boxes) <= 4 else 26, bold=True, language="zh")
    f_node_sub = packaging.find_font(22, bold=False, language="zh")
    f_badge = packaging.find_font(20, bold=True, language="zh")

    base_bg = _dark_grid_base(CANVAS_W, CANVAS_H)

    def render_frame(idx: int) -> bytes:
        t = idx / FPS
        canvas = base_bg.copy()
        draw = ImageDraw.Draw(canvas)

        # 顶部标题与标签
        head_p = _ease_out_cubic(t / 0.25)
        hx = area_x0
        hy = 64 + int(16 * (1.0 - head_p))
        if callout:
            _draw_pill(
                draw,
                hx,
                hy,
                callout,
                f_pill,
                fill=_lerp_color(BG_DARK, accent_color, head_p),
                text_fill=BG_DARK,
                pad_x=20,
                pad_y=7,
                centered=False,
            )
            hy += 56
        draw.text((hx, hy), title, font=f_header, fill=_lerp_color(BG_DARK, TEXT_WHITE, head_p))

        # 虚线连线先画在底层
        for p1, p2, target_i in edges:
            start_t = starts[target_i] + 0.02
            local = (t - start_t) / max(0.05, node_anim)
            if local <= 0.0:
                continue
            ep = _ease_out_cubic(local)
            cur_p2 = (p1[0] + (p2[0] - p1[0]) * ep, p1[1] + (p2[1] - p1[1]) * ep)
            _draw_dashed_line(draw, p1, cur_p2, _lerp_color(BG_DARK, accent_color, 0.75 * ep), width=3, dash=10, gap=8)

        # 绘制每个节点卡片
        for bi, (bx, by, bw, bh, nd) in enumerate(boxes):
            start_t = starts[bi]
            local = (t - start_t) / max(0.05, node_anim)
            if local <= 0.0:
                continue
            ep = _ease_out_cubic(local)
            pop = _ease_out_back(local)
            dy = int(22 * (1.0 - ep))
            cy = by + dy

            fill_col = _lerp_color(BG_DARK, BG_CARD, ep)
            is_first_or_accent = (bi == 0 and layout in ("tree", "unlock_cards")) or bool(nd.get("badges"))
            border_col = _lerp_color(BG_DARK, accent_color if is_first_or_accent else BORDER_DARK, ep)
            draw.rounded_rectangle((bx, cy, bx + bw, cy + bh), radius=20, fill=fill_col, outline=border_col, width=2)

            if layout == "unlock_cards":
                draw.rounded_rectangle((bx + 20, cy + 4, bx + bw - 20, cy + 8), radius=2, fill=_lerp_color(BG_DARK, accent_color, ep))

            # 白色节点图标
            icon_r = max(18, int(24 * min(1.0, pop)))
            _draw_node_icon(draw, bx + 44, cy + 46, icon_r, bi, _lerp_color(BG_DARK, accent_color, ep))

            # 节点标题
            title_col = _lerp_color(BG_DARK, TEXT_WHITE, ep)
            t_lines = packaging.wrap_lines(draw, nd["title"], f_node_title, bw - 108, language="zh", max_lines=2)
            ty = cy + 28
            for ln in t_lines:
                draw.text((bx + 84, ty), ln, font=f_node_title, fill=title_col)
                tb = draw.textbbox((0, 0), ln, font=f_node_title)
                ty += (tb[3] - tb[1]) + 6

            # 副标题
            if nd.get("subtitle") and ty < cy + bh - 46:
                sub_col = _lerp_color(BG_DARK, TEXT_MUTED, ep)
                s_lines = packaging.wrap_lines(draw, nd["subtitle"], f_node_sub, bw - 56, language="zh", max_lines=2)
                sy = max(ty + 8, cy + 84)
                for ln in s_lines:
                    if sy > cy + bh - 50:
                        break
                    draw.text((bx + 28, sy), ln, font=f_node_sub, fill=sub_col)
                    tb = draw.textbbox((0, 0), ln, font=f_node_sub)
                    sy += (tb[3] - tb[1]) + 4

            # 荧光高亮胶囊标签
            badge_x = bx + 28
            badge_y = cy + bh - 48
            for b_txt in (nd.get("badges") or [])[:3]:
                tb = draw.textbbox((0, 0), b_txt, font=f_badge)
                pw = (tb[2] - tb[0]) + 24
                if badge_x + pw > bx + bw - 20:
                    break
                _draw_pill(
                    draw,
                    badge_x,
                    badge_y,
                    b_txt,
                    f_badge,
                    fill=_lerp_color(BG_DARK, accent_color, ep),
                    text_fill=BG_DARK,
                    pad_x=12,
                    pad_y=5,
                    centered=False,
                )
                badge_x += pw + 10

        return canvas.tobytes()

    return _stream_raw_mp4(out_mp4, total_frames, render_frame, static_after=static_after, reveals=starts)


def render_chapter_sidebar_png(
    chapters: list[dict],
    active_chapter_id: str | None,
    out_png: Path,
    accent: str = "lime",
) -> Path:
    """原语 4：1920x1080 透明 RGBA PNG，最左侧 210px 绘制深色半透明「知识解锁」章节导航栏。"""
    accent_color = resolve_accent(accent)
    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    # 仅在最左侧 210px 绘制半透明深色面板
    draw.rectangle((0, 0, SIDEBAR_W, CANVAS_H), fill=(10, 11, 14, 215))
    draw.line((SIDEBAR_W - 1, 0, SIDEBAR_W - 1, CANVAS_H), fill=(255, 255, 255, 26), width=1)

    f_hdr = packaging.find_font(22, bold=True, language="zh")
    f_badge = packaging.find_font(18, bold=True, language="zh")
    f_title = packaging.find_font(20, bold=False, language="zh")
    f_title_bold = packaging.find_font(20, bold=True, language="zh")

    draw.ellipse((22, 42, 34, 54), fill=(*accent_color, 255))
    draw.text((44, 35), "知识解锁", font=f_hdr, fill=(240, 242, 248, 240))
    draw.line((20, 78, SIDEBAR_W - 20, 78), fill=(255, 255, 255, 24), width=1)

    clean_chapters = [ch for ch in (chapters or []) if isinstance(ch, dict)]
    active_idx = -1
    if active_chapter_id is not None:
        for i, ch in enumerate(clean_chapters):
            if str(ch.get("id") or "") == str(active_chapter_id):
                active_idx = i
                break

    # 章节卡片仅排布在 y=102..820 区间，避免遮挡左下角 180x180 圆形头像（y=872..1052）
    y = 102
    max_y = 830
    for idx, ch in enumerate(clean_chapters[:6]):
        if y + 92 > max_y:
            break
        badge_txt = str(ch.get("badge") or f"章节 {idx + 1}").strip()
        ch_title = str(ch.get("title") or "").strip() or badge_txt
        is_active = idx == active_idx
        is_past = active_idx >= 0 and idx < active_idx

        if is_active:
            card_fill = (24, 29, 38, 242)
            card_outline = (*accent_color, 245)
            badge_fill = (*accent_color, 255)
            badge_text_col = (10, 11, 14, 255)
            title_col = (248, 250, 252, 255)
            t_font = f_title_bold
        elif is_past:
            card_fill = (20, 22, 28, 180)
            card_outline = (54, 58, 68, 170)
            badge_fill = (44, 48, 58, 210)
            badge_text_col = (118, 124, 138, 220)
            title_col = (115, 120, 132, 200)
            t_font = f_title
        else:
            card_fill = (18, 20, 26, 135)
            card_outline = (42, 46, 56, 120)
            badge_fill = (32, 36, 44, 175)
            badge_text_col = (186, 192, 204, 185)
            title_col = (176, 182, 194, 175)
            t_font = f_title

        lines = packaging.wrap_lines(draw, ch_title, t_font, SIDEBAR_W - 44, language="zh", max_lines=2)
        card_h = 56 + max(1, len(lines)) * 28
        draw.rounded_rectangle((14, y, SIDEBAR_W - 14, y + card_h), radius=14, fill=card_fill, outline=card_outline, width=2 if is_active else 1)

        label = f"✓ {badge_txt}" if is_past else badge_txt
        _draw_pill(draw, 24, y + 12, label, f_badge, fill=badge_fill, text_fill=badge_text_col, pad_x=10, pad_y=4, centered=False)

        ty = y + 48
        for ln in lines:
            draw.text((24, ty), ln, font=t_font, fill=title_col)
            ty += 28
        y += card_h + 14

    out_png.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(out_png) as temp_png:
        canvas.save(temp_png, format="PNG")
    return out_png


def render_screen_callout_png(
    callout_box: dict | None,
    callout_text: str,
    out_png: Path,
    accent: str = "lime",
) -> Path:
    """原语 5：1920x1080 透明 RGBA PNG，根据归一化坐标绘制橙色虚线高亮框 + 荧光标注胶囊。"""
    accent_color = resolve_accent(accent)
    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    f_label = packaging.find_font(28, bold=True, language="zh")

    box_dict = callout_box if isinstance(callout_box, dict) else None
    text = str(callout_text or "").strip() or str((box_dict or {}).get("label") or "").strip()

    has_box = False
    px, py, pw, ph = 0, 0, 0, 0
    if box_dict is not None:
        try:
            nx = float(box_dict.get("x", 0.0))
            ny = float(box_dict.get("y", 0.0))
            nw = float(box_dict.get("w", 0.0))
            nh = float(box_dict.get("h", 0.0))
        except (TypeError, ValueError):
            nx = ny = nw = nh = 0.0
        if nw > 0.0 and nh > 0.0:
            has_box = True
            px = max(8, min(CANVAS_W - 24, int(round(nx * CANVAS_W))))
            py = max(8, min(CANVAS_H - 24, int(round(ny * CANVAS_H))))
            pw = max(24, min(CANVAS_W - px - 8, int(round(nw * CANVAS_W))))
            ph = max(24, min(CANVAS_H - py - 8, int(round(nh * CANVAS_H))))
            draw.rounded_rectangle((px, py, px + pw, py + ph), radius=14, fill=(255, 132, 36, 28))
            _draw_dashed_rounded_rect(draw, (px, py, px + pw, py + ph), CALLOUT_ORANGE, width=5, dash=18, gap=12)

    if text:
        tb = draw.textbbox((0, 0), text, font=f_label)
        pill_w = (tb[2] - tb[0]) + 40
        pill_h = (tb[3] - tb[1]) + 20
        if has_box:
            lx = max(SIDEBAR_W + 16, min(CANVAS_W - pill_w - 24, px))
            ly = py - pill_h - 12 if py - pill_h - 12 >= 18 else min(CANVAS_H - pill_h - 18, py + ph + 12)
        else:
            lx = SIDEBAR_W + 48
            ly = 44
        _draw_pill(
            draw,
            lx,
            ly,
            text,
            f_label,
            fill=(*accent_color, 245),
            text_fill=(10, 11, 14, 255),
            pad_x=20,
            pad_y=10,
            centered=False,
        )

    out_png.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(out_png) as temp_png:
        canvas.save(temp_png, format="PNG")
    return out_png


def render_concept_visual_clip(
    seg: dict,
    broll_img: Path | None,
    duration: float,
    out_mp4: Path,
    accent: str = "lime",
    cues: list[dict] | None = None,
) -> Path:
    """原语 6：暗底居中圆角概念图 + 荧光重点条，留出左下角圆头像安全区。"""
    dur = max(0.5, float(duration))
    total_frames = max(1, int(round(dur * FPS)))
    anim_frames = max(1, min(total_frames, int(round(min(0.65, dur * 0.6) * FPS))))
    accent_color = resolve_accent(accent)

    callout = str(seg.get("callout") or seg.get("cardTitle") or seg.get("label") or "核心概念").strip()
    title = str(seg.get("cardTitle") or seg.get("label") or "").strip()
    items = [str(x).strip() for x in (seg.get("cardItems") or seg.get("card_items") or []) if str(x).strip()][:4]

    f_pill = packaging.find_font(28, bold=True, language="zh")
    f_title = packaging.find_font(52, bold=True, language="zh")
    f_body = packaging.find_font(32, bold=False, language="zh")

    # 主内容区避开左侧 210px 导航栏与左下角 220x220 头像安全区
    centered = cues is not None and not seg.get("chapterId") and not seg.get("pipCamera")
    cx = CANVAS_W // 2 if centered else 1065
    bg = _dark_grid_base(CANVAS_W, CANVAS_H)

    has_img = bool(broll_img and Path(broll_img).is_file())
    card_img: Image.Image | None = None
    card_pos = (0, 0)
    if has_img:
        with Image.open(Path(broll_img)) as raw_im:
            src = raw_im.convert("RGB")
            sw, sh = src.size
            max_w, max_h = (1780 if centered else 1360), 740
            scale = min(max_w / max(1, sw), max_h / max(1, sh))
            fw, fh = max(2, int(sw * scale)), max(2, int(sh * scale))
            fg = src.resize((fw, fh), Image.Resampling.LANCZOS).convert("RGBA")
            mask = Image.new("L", (fw, fh), 0)
            ImageDraw.Draw(mask).rounded_rectangle((0, 0, fw, fh), radius=26, fill=255)
            card_img = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
            card_img.paste(fg, (0, 0), mask)
            card_pos = (cx - fw // 2, 575 - fh // 2)

            # 微弱环境暗化背景
            amb_s = max(CANVAS_W / max(1, sw), CANVAS_H / max(1, sh))
            amb = src.resize((int(sw * amb_s), int(sh * amb_s)), Image.Resampling.BILINEAR)
            ax = max(0, (amb.width - CANVAS_W) // 2)
            ay = max(0, (amb.height - CANVAS_H) // 2)
            amb = amb.crop((ax, ay, ax + CANVAS_W, ay + CANVAS_H)).filter(ImageFilter.GaussianBlur(radius=32))
            bg = Image.alpha_composite(amb.convert("RGBA"), Image.new("RGBA", (CANVAS_W, CANVAS_H), (*BG_DARK, 222))).convert("RGB")

    # 预先构造静帧概念图/卡图层用于平滑缩放动画
    fg_layer = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    fd = ImageDraw.Draw(fg_layer)
    if cues is None or has_img or callout != title:
        _draw_pill(
            fd, cx, 96, callout, f_pill, fill=(*accent_color, 255),
            text_fill=(10, 11, 14, 255), pad_x=28, pad_y=10, centered=True,
        )
    demo = cues is not None and not has_img and seg.get("visualType") in ("screen_walkthrough", "screen_demo")
    rows = []
    starts = []
    if card_img is not None:
        fx, fy = card_pos
        fw, fh = card_img.size
        fd.rounded_rectangle((fx - 3, fy - 3, fx + fw + 3, fy + fh + 3), radius=28, outline=(*accent_color, 185), width=3)
        fg_layer.paste(card_img, (fx, fy), card_img)
    else:
        if cues and not items:
            items = [cue["text"] for cue in cues[:4]]
        cw = 1280
        ch = 200 + 112 * max(1, len(items)) if cues is not None else 660
        fx, fy = cx - cw // 2, (CANVAS_H - ch) // 2
        fd.rounded_rectangle((fx, fy, fx + cw, fy + ch), radius=28, fill=(*BG_CARD, 255), outline=(*accent_color, 185), width=3)
        fd.rounded_rectangle((fx + 44, fy + 44, fx + 54, fy + 114), radius=5, fill=(*accent_color, 255))
        head_txt = title or str(seg.get("narration") or "核心概念")[:24]
        head_txt = (packaging.wrap_lines(fd, head_txt, f_title, cw - 110, language="zh", max_lines=1) or [""])[0]
        fd.text((fx + 74, fy + 48), head_txt, font=f_title, fill=(*TEXT_WHITE, 255))
        iy = fy + 158
        for it in items or [str(seg.get("narration") or "")[:48]]:
            if iy > fy + ch - 80:
                break
            lines = packaging.wrap_lines(fd, it, f_body, cw - (340 if demo else 212), language="zh", max_lines=2)
            rows.append((iy, lines))
            iy += 112
        if cues is not None:
            starts = reveal_times(len(rows), dur, cues)

    def render_frame(idx: int) -> bytes:
        layer = fg_layer
        if rows:
            layer = fg_layer.copy()
            draw = ImageDraw.Draw(layer)
            for i, (row_y, lines) in enumerate(rows):
                progress = _ease_out_cubic((idx / FPS - starts[i]) / 0.28) if starts else 1.0
                if progress <= 0:
                    continue
                active = bool(starts) and (i + 1 == len(starts) or idx / FPS < starts[i + 1])
                y = row_y + int(14 * (1 - progress))
                border = accent_color if active else (52, 60, 76)
                draw.rounded_rectangle(
                    (fx + 44, y, fx + cw - 44, y + 94), radius=16,
                    fill=_lerp_color(BG_CARD, (26, 30, 40), progress),
                    outline=_lerp_color(BG_CARD, border, progress), width=2 if active else 1,
                )
                fg = _lerp_color(BG_CARD, TEXT_WHITE, progress)
                draw.text((fx + 72, y + 26), f"{i + 1:02d}", font=f_body, fill=accent_color if active else fg)
                for j, line in enumerate(lines):
                    draw.text((fx + 140, y + (7 if len(lines) == 2 else 26) + 39 * j), line, font=f_body, fill=fg)
                if demo and not active:
                    # 完成的步骤只保留勾选标志，强调当前操作。
                    x = fx + cw - 113
                    draw.line([(x - 13, y + 47), (x - 3, y + 57), (x + 17, y + 35)], accent_color, width=5)
            if demo and starts:
                current = max((i for i, t in enumerate(starts) if t <= idx / FPS), default=0)
                age = idx / FPS - starts[current]
                # 用示意指针在步骤间移动。选择后静止到下一句，避免在留白里干扰阅读。
                if age >= 0:
                    move = _ease_out_cubic(age / 0.23)
                    origin = rows[current - 1][0] if current else rows[0][0] + 84
                    px = fx + cw - 113 + int((1 - move) * 72)
                    py = int(origin + (rows[current][0] - origin) * move) + 43
                    if 0.2 <= age < 0.46:
                        pulse = (age - 0.2) / 0.26
                        radius = round(9 + 31 * pulse)
                        draw.ellipse((px - radius, py - radius, px + radius, py + radius),
                                     outline=_lerp_color(accent_color, BG_CARD, pulse), width=4)
                    points = [(px + dx, py + dy) for dx, dy in (
                        (0, 0), (3, 41), (14, 31), (23, 49), (33, 44), (23, 26), (38, 24),
                    )]
                    draw.polygon(points, fill=TEXT_WHITE, outline=BG_DARK, width=2)
        progress = 1.0 if idx >= anim_frames - 1 else idx / max(1, anim_frames - 1)
        eased = _ease_out_cubic(progress)
        scale = 0.92 + 0.08 * eased
        if abs(scale - 1.0) < 0.002:
            comp = Image.alpha_composite(bg.convert("RGBA"), layer)
        else:
            sw = max(2, int(CANVAS_W * scale))
            sh = max(2, int(CANVAS_H * scale))
            scaled = layer.resize((sw, sh), Image.Resampling.BILINEAR)
            if eased < 0.99:
                alpha = scaled.getchannel("A").point(lambda v: int(v * eased))
                scaled.putalpha(alpha)
            stage = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
            stage.paste(scaled, ((CANVAS_W - sw) // 2, (CANVAS_H - sh) // 2), scaled)
            comp = Image.alpha_composite(bg.convert("RGBA"), stage)
        return comp.convert("RGB").tobytes()

    tail = 0.49 if demo else 0.28
    static_after = max(anim_frames - 1, math.ceil((starts[-1] + tail) * FPS)) if starts else anim_frames - 1
    return _stream_raw_mp4(out_mp4, total_frames, render_frame, static_after=static_after, reveals=starts)


def speed_fit_screen_video(
    src_mp4: Path, target_dur: float, out_mp4: Path, *, cues: list[dict] | None = None,
) -> Path:
    """经典模式按 0.5x–2.5x 适配整段，跟做模式把完整操作安排在动作句期间，末帧留给结果观察。"""
    if not Path(src_mp4).is_file():
        raise FileNotFoundError(f"找不到录屏文件：{src_mp4}")
    dur = max(0.5, float(target_dur))
    still = src_mp4.suffix.lower() == ".png"
    src_dur = 1 / FPS if still else _probe_duration(Path(src_mp4))
    if src_dur <= 0.0:
        raise ValueError("录屏文件时长无效")

    begin = 0.0
    if cues is None:
        speed = max(0.5, min(2.5, src_dur / dur))
    else:
        # 最后一条操作结束后把结果留在屏幕上，允许后续反应句继续讲。
        actions = [c for c in cues if c.get("tone") == "action"]
        begin = actions[0]["startSec"] if actions else 0.0
        finish = (actions or cues)[-1]["endSec"] if cues else dur - min(0.8, dur * 0.2)
        speed = max(0.5, src_dur / max(0.1, min(finish, dur) - begin))
    fitted_dur = src_dur / speed

    vf_parts = [f"setpts=(PTS-STARTPTS)/{speed:.6f}"]
    if cues is not None:
        vf_parts.append(f"tpad=start_mode=clone:start_duration={begin:.4f}:stop_mode=clone:stop=-1")
    elif fitted_dur < dur - 0.02:
        pad_sec = dur - fitted_dur + 0.5
        vf_parts.append(f"tpad=stop_mode=clone:stop_duration={pad_sec:.3f}")
    vf_parts.extend([
        f"scale={CANVAS_W - SIDEBAR_W}:{CANVAS_H}:force_original_aspect_ratio=decrease",
        f"pad={CANVAS_W - SIDEBAR_W}:{CANVAS_H}:(ow-iw)/2:(oh-ih)/2:color=#0A0B0E",
        f"pad={CANVAS_W}:{CANVAS_H}:{SIDEBAR_W}:0:color=#0A0B0E",
        "setsar=1",
        f"fps={FPS}",
        "format=yuv420p",
    ])

    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(out_mp4) as temp_mp4:
        cmd = [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-i",
            str(src_mp4),
            "-vf",
            ",".join(vf_parts),
            "-an",
            "-t",
            f"{dur:.3f}",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-video_track_timescale",
            "15360",
            "-movflags",
            "+faststart",
            str(temp_mp4),
        ]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("录屏变速对齐失败：\n" + r.stderr[-1200:])
    return out_mp4


def _synth_pop(sr: int) -> np.ndarray:
    dur = 0.09
    t = np.arange(int(dur * sr), dtype=np.float32) / sr
    freq = 440.0 + 540.0 * (1.0 - np.exp(-t * 36.0))
    phase = 2.0 * np.pi * np.cumsum(freq) / sr
    env = np.exp(-t * 44.0) * np.minimum(1.0, t / 0.004)
    wave = 0.42 * np.sin(phase) * env
    return np.stack([wave, wave * 0.96], axis=1)


def _synth_whoosh(sr: int) -> np.ndarray:
    dur = 0.28
    n = int(dur * sr)
    t = np.arange(n, dtype=np.float32) / sr
    u = t / dur
    env = np.sin(np.pi * u) ** 1.5
    rng = np.random.default_rng(1337)
    noise = rng.normal(0.0, 1.0, size=n).astype(np.float32)
    # 平滑带通感：两阶移动平均差分
    lp1 = np.convolve(noise, np.ones(18, dtype=np.float32) / 18.0, mode="same")
    lp2 = np.convolve(noise, np.ones(72, dtype=np.float32) / 72.0, mode="same")
    air = (lp1 - lp2) * 0.55
    sub = 0.16 * np.sin(2.0 * np.pi * (160.0 + 220.0 * np.sin(np.pi * u)) * t)
    mono = (air + sub) * env
    pan_l = np.sqrt(1.0 - 0.35 * u)
    pan_r = np.sqrt(0.65 + 0.35 * u)
    return np.stack([mono * pan_l, mono * pan_r], axis=1)


def _synth_step_chime(sr: int) -> np.ndarray:
    dur = 0.42
    n = int(dur * sr)
    t = np.arange(n, dtype=np.float32) / sr
    note1 = 0.32 * np.sin(2.0 * np.pi * 1046.5 * t) * np.exp(-t * 10.0) * np.minimum(1.0, t / 0.005)
    t2 = np.maximum(0.0, t - 0.055)
    mask2 = (t >= 0.055).astype(np.float32)
    note2 = 0.30 * np.sin(2.0 * np.pi * 1567.98 * t2) * np.exp(-t2 * 8.5) * np.minimum(1.0, t2 / 0.005) * mask2
    shimmer = 0.08 * np.sin(2.0 * np.pi * 2093.0 * t2) * np.exp(-t2 * 14.0) * mask2
    left = note1 * 0.92 + (note2 + shimmer) * 0.78
    right = note1 * 0.78 + (note2 + shimmer) * 0.95
    return np.stack([left, right], axis=1)


def synthesize_sfx_track(
    events: list[dict | tuple],
    total_duration_sec: float,
    out_wav: Path,
) -> Path:
    """用 numpy + soundfile 合成 44100Hz 立体声 UI 音效轨（pop / whoosh / step_chime）。"""
    sr = 44100
    dur = max(0.2, float(total_duration_sec))
    total_samples = max(1, int(round(dur * sr)))
    buf = np.zeros((total_samples, 2), dtype=np.float32)

    templates = {
        "pop": _synth_pop(sr),
        "whoosh": _synth_whoosh(sr),
        "step_chime": _synth_step_chime(sr),
    }

    for ev in events or []:
        if isinstance(ev, (tuple, list)) and len(ev) >= 2:
            raw_t, raw_kind = ev[0], ev[1]
            gain = float(ev[2]) if len(ev) >= 3 else 1.0
        elif isinstance(ev, dict):
            raw_t = ev.get("time", ev.get("timeSec", ev.get("t", 0.0)))
            raw_kind = ev.get("kind", ev.get("type", "pop"))
            gain = float(ev.get("gain", 1.0))
        else:
            continue
        try:
            t_sec = max(0.0, float(raw_t))
        except (TypeError, ValueError):
            continue
        kind = str(raw_kind or "pop").strip().lower()
        sample = templates.get(kind)
        if sample is None:
            continue
        start_idx = int(round(t_sec * sr))
        if start_idx >= total_samples:
            continue
        end_idx = min(total_samples, start_idx + len(sample))
        take = end_idx - start_idx
        if take > 0:
            buf[start_idx:end_idx] += sample[:take] * max(0.0, min(1.5, gain))

    peak = float(np.max(np.abs(buf)))
    if peak > 0.95:
        buf = buf * (0.95 / peak)

    out_wav.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(out_wav) as temp_wav:
        sf.write(str(temp_wav), buf, sr, subtype="PCM_16")
    return out_wav

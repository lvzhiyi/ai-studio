"""成片后期包装：安全区硬字幕、BGM 混音与人声闪避（Ducking）、竖屏封面合成。"""
from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

from . import storyboard as sbmod
from . import video
from .artifacts import artifact_path
from .config import ROOT

SAFE_ZONES: dict[str, tuple[float, float, float]] = {
    "universal": (0.06, 0.17, 0.24),
    "douyin": (0.05, 0.17, 0.22),
    "tiktok": (0.06, 0.18, 0.25),
    "instagram": (0.06, 0.16, 0.24),
}

SUBTITLE_STYLES = ("pill", "clean", "bold_outline")
BGM_PRESETS = ("none", "warm_lofi", "light_acoustic", "upbeat_pop", "ambient_piano")

_LATIN_BOLD_FONTS = (
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/HelveticaNeue.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
)
_CJK_FONT_CANDIDATES = (
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)


def _pick_bool(raw: dict, snake: str, camel: str, default: bool) -> bool:
    for key in (snake, camel):
        if key in raw and isinstance(raw[key], bool):
            return raw[key]
    return default


def _pick_str(raw: dict, snake: str, camel: str, default: str = "") -> str:
    for key in (snake, camel):
        val = raw.get(key)
        if isinstance(val, str):
            return val.strip()
    return default


def normalize_packaging(
    raw: dict | None,
    *,
    fallback_title: str = "",
    fallback_subtitle: str = "",
) -> dict:
    """规范化后期包装配置（兼容 snake_case 与 camelCase）。"""
    data = raw if isinstance(raw, dict) else {}
    safe_zone = _pick_str(data, "safe_zone", "safeZone", "universal")
    if safe_zone not in SAFE_ZONES:
        safe_zone = "universal"

    subtitle_style = _pick_str(data, "subtitle_style", "subtitleStyle", "pill")
    if subtitle_style not in SUBTITLE_STYLES:
        subtitle_style = "pill"

    bgm_preset = _pick_str(data, "bgm_preset", "bgmPreset", "warm_lofi")
    if bgm_preset not in BGM_PRESETS:
        bgm_preset = "warm_lofi"

    raw_vol = data.get("bgm_volume", data.get("bgmVolume", 0.18))
    try:
        vol = float(raw_vol)
    except (TypeError, ValueError):
        vol = 0.18
    if not np.isfinite(vol):
        vol = 0.18
    vol = round(max(0.04, min(0.5, vol)), 3)

    cover_title = _pick_str(data, "cover_title", "coverTitle", "")[:60]
    if not cover_title:
        cover_title = fallback_title.strip()[:60]

    cover_subtitle = _pick_str(data, "cover_subtitle", "coverSubtitle", "")[:40]
    if not cover_subtitle:
        cover_subtitle = fallback_subtitle.strip()[:40]

    return {
        "hard_subtitles": _pick_bool(data, "hard_subtitles", "hardSubtitles", True),
        "safe_zone": safe_zone,
        "subtitle_style": subtitle_style,
        "bgm_preset": bgm_preset,
        "bgm_volume": vol,
        "bgm_ducking": _pick_bool(data, "bgm_ducking", "bgmDucking", True),
        "generate_cover": _pick_bool(data, "generate_cover", "generateCover", True),
        "cover_title": cover_title,
        "cover_subtitle": cover_subtitle,
    }


def find_font(size: int, *, bold: bool = False, language: str = "zh") -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """按语言与字重查找本机可用字体，兜底返回 Pillow 默认字体。"""
    if language == "en" and bold:
        for path in _LATIN_BOLD_FONTS:
            if Path(path).is_file():
                try:
                    return ImageFont.truetype(path, size)
                except OSError:
                    continue

    for path in _CJK_FONT_CANDIDATES:
        if not Path(path).is_file():
            continue
        indices = (1, 0) if bold and path.endswith(".ttc") else (0,)
        for idx in indices:
            try:
                return ImageFont.truetype(path, size, index=idx)
            except OSError:
                continue
    return ImageFont.load_default()


def _text_width(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont) -> int:
    if not text:
        return 0
    left, _, right, _ = draw.textbbox((0, 0), text, font=font)
    return max(0, right - left)


def wrap_lines(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.ImageFont,
    max_width: int,
    language: str = "zh",
    max_lines: int = 2,
) -> list[str]:
    """按像素宽度折行（英文按词、中文按字，超出 max_lines 末行截断加省略号）。"""
    clean = " ".join(text.strip().split())
    if not clean:
        return []

    tokens = clean.split(" ") if (language == "en" and " " in clean) else list(clean)
    sep = " " if (language == "en" and " " in clean) else ""

    lines: list[str] = []
    idx = 0
    while idx < len(tokens) and len(lines) < max_lines:
        cur = ""
        while idx < len(tokens):
            tok = tokens[idx]
            cand = f"{cur}{sep}{tok}" if cur else tok
            if _text_width(draw, cand, font) <= max_width:
                cur = cand
                idx += 1
            elif not cur:
                # 单个超长词逐字符切分
                part = ""
                for ch in tok:
                    if _text_width(draw, part + ch, font) <= max_width or not part:
                        part += ch
                    else:
                        break
                cur = part
                rest = tok[len(part):]
                if rest:
                    tokens[idx] = rest
                else:
                    idx += 1
                break
            else:
                break
        lines.append(cur)

    if idx < len(tokens) and lines:
        last = lines[-1]
        while last and _text_width(draw, last + "…", font) > max_width:
            last = last[:-1].rstrip()
        lines[-1] = (last + "…") if last else "…"
    return lines


def render_subtitle_cue(
    text: str,
    width: int,
    height: int,
    *,
    style: str,
    safe_zone: str,
    language: str,
    out_path: Path,
) -> tuple[int, int]:
    """渲染单条硬字幕透明 RGBA PNG，并返回在画面安全区内的叠加坐标 (x, y)。"""
    left_r, right_r, bottom_r = SAFE_ZONES.get(safe_zone, SAFE_ZONES["universal"])
    safe_x0 = int(width * left_r)
    safe_w = max(120, int(width * (1.0 - left_r - right_r)))
    safe_bottom_y = int(height * (1.0 - bottom_r))

    font_size = max(24, int(width * (0.042 if language == "en" else 0.048)))
    font = find_font(font_size, bold=True, language=language)

    pad_x = max(18, int(font_size * 0.55))
    pad_y = max(10, int(font_size * 0.35))
    stroke = 4 if style == "bold_outline" else (3 if style == "clean" else 1)

    dummy = Image.new("RGBA", (16, 16), (0, 0, 0, 0))
    d0 = ImageDraw.Draw(dummy)
    lines = wrap_lines(d0, text, font, max(80, safe_w - pad_x * 2), language=language, max_lines=2)
    if not lines:
        lines = [text.strip()[:30]]

    line_gap = max(6, int(font_size * 0.25))
    metrics = [d0.textbbox((0, 0), ln, font=font, stroke_width=stroke) for ln in lines]
    text_w = max((m[2] - m[0] for m in metrics), default=40)
    line_heights = [max(font_size, m[3] - m[1]) for m in metrics]
    total_text_h = sum(line_heights) + line_gap * max(0, len(lines) - 1)

    box_w = min(safe_w, text_w + pad_x * 2 + 8)
    box_h = total_text_h + pad_y * 2 + 8

    canvas = Image.new("RGBA", (box_w, box_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    if style == "pill":
        radius = min(22, box_h // 3)
        draw.rounded_rectangle(
            [(0, 0), (box_w - 1, box_h - 1)],
            radius=radius,
            fill=(15, 18, 24, 185),
            outline=(255, 255, 255, 40),
            width=1,
        )

    fill_color = (255, 228, 94, 255) if style == "bold_outline" else (255, 255, 255, 255)
    stroke_color = (10, 12, 16, 240)

    cur_y = pad_y + 2
    for ln, lh, m in zip(lines, line_heights, metrics):
        lw = m[2] - m[0]
        tx = max(pad_x, (box_w - lw) // 2) - m[0]
        ty = cur_y - m[1]
        if style in ("clean", "bold_outline"):
            draw.text((tx, ty + 2), ln, font=font, fill=(0, 0, 0, 140), stroke_width=stroke, stroke_fill=(0, 0, 0, 140))
        draw.text((tx, ty), ln, font=font, fill=fill_color, stroke_width=stroke, stroke_fill=stroke_color)
        cur_y += lh + line_gap

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, format="PNG")

    x = max(safe_x0, safe_x0 + (safe_w - box_w) // 2)
    y = max(24, safe_bottom_y - box_h)
    return x, y


def _midi_hz(midi: float) -> float:
    return 440.0 * (2.0 ** ((midi - 69.0) / 12.0))


def _synthesize_bgm(preset: str, duration: float, out_path: Path) -> Path:
    """用 numpy + soundfile 合成温和免版权氛围立体声 WAV。"""
    import soundfile as sf

    sr = 44100
    loop_sec = min(max(duration + 2.0, 12.0), 32.0)
    # 保证 4 个和弦整数拍循环
    n = int(loop_sec * sr)
    t = np.arange(n, dtype=np.float32) / sr

    if preset == "light_acoustic":
        chords = [(55, 59, 62, 67), (50, 57, 62, 66), (52, 55, 59, 64), (48, 55, 60, 64)]
        pulse_hz = 2.0
    elif preset == "upbeat_pop":
        chords = [(53, 57, 60, 65), (55, 59, 62, 67), (52, 55, 59, 64), (57, 60, 64, 69)]
        pulse_hz = 112.0 / 60.0
    elif preset == "ambient_piano":
        chords = [(48, 55, 64, 67), (53, 60, 65, 69), (57, 64, 67, 71), (55, 62, 67, 71)]
        pulse_hz = 0.5
    else:  # warm_lofi
        chords = [(48, 55, 59, 64), (45, 52, 55, 60), (41, 48, 52, 57), (43, 50, 55, 59)]
        pulse_hz = 1.25

    chord_len = loop_sec / len(chords)
    left = np.zeros(n, dtype=np.float32)
    right = np.zeros(n, dtype=np.float32)

    for ci, notes in enumerate(chords):
        start_s = ci * chord_len
        end_s = (ci + 1) * chord_len
        mask = (t >= start_s) & (t < end_s)
        if not np.any(mask):
            continue
        lt = t[mask] - start_s
        fade_in = np.minimum(1.0, lt / 0.18)
        fade_out = np.minimum(1.0, (chord_len - lt) / 0.22)
        env = fade_in * fade_out

        pad_l = np.zeros_like(lt)
        pad_r = np.zeros_like(lt)
        for ni, midi in enumerate(notes):
            hz = _midi_hz(midi)
            # 轻柔基频 + 少许二次谐波，避免刺耳
            wave = 0.72 * np.sin(2 * np.pi * hz * lt) + 0.18 * np.sin(4 * np.pi * hz * lt)
            if ni == 0:
                pad_l += 0.45 * wave
                pad_r += 0.45 * wave
            else:
                pan = 0.38 if ni % 2 == 1 else 0.62
                pulse = 0.78 + 0.22 * np.sin(2 * np.pi * pulse_hz * lt + ni * 0.8)
                pad_l += (1.0 - pan) * 0.42 * wave * pulse
                pad_r += pan * 0.42 * wave * pulse

        left[mask] += env * pad_l
        right[mask] += env * pad_r

    # 简单一阶低通平滑高频 + 尾端极短交叉淡化避免循环咔哒声
    stereo = np.stack([left, right], axis=1)
    for k in range(1, min(len(stereo), 4)):
        stereo[k:] = 0.82 * stereo[k:] + 0.18 * stereo[:-k]
    edge = min(int(0.08 * sr), n // 8)
    if edge > 0:
        ramp = np.linspace(0.0, 1.0, edge, dtype=np.float32)[:, None]
        stereo[:edge] *= ramp
        stereo[-edge:] *= ramp[::-1]

    peak = float(np.max(np.abs(stereo))) or 1.0
    stereo = stereo * (0.28 / peak)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_path), stereo, sr, subtype="PCM_16")
    return out_path


def resolve_bgm(preset: str, duration: float, temp_dir: Path) -> Path | None:
    """解析自定义 BGM 音频，若未放置则现场合成免版权氛围 BGM。"""
    if preset == "none" or preset not in BGM_PRESETS:
        return None
    bgm_dir = ROOT / "assets" / "bgm"
    for ext in ("wav", "mp3", "m4a"):
        candidate = bgm_dir / f"{preset}.{ext}"
        if candidate.is_file():
            return candidate
    return _synthesize_bgm(preset, duration, temp_dir / f"bgm_{preset}.wav")


def apply_video_packaging(
    src_video: Path,
    cues: list[tuple[float, float, str]],
    out_video: Path,
    packaging: dict,
    *,
    width: int,
    height: int,
    duration: float,
    language: str = "zh",
    srt: Path | None = None,
) -> Path:
    """将硬字幕、BGM（含人声闪避）及软字幕轨道合成到竖屏成片中。"""
    pack = normalize_packaging(packaging)
    use_subtitles = pack["hard_subtitles"] and bool(cues)

    with tempfile.TemporaryDirectory(dir=out_video.parent) as tmp:
        temp_dir = Path(tmp)
        bgm_path = resolve_bgm(pack["bgm_preset"], duration, temp_dir)
        use_bgm = bgm_path is not None

        if not use_subtitles and not use_bgm:
            return video.concat([src_video], srt, out_video, language=language)

        cmd: list[str] = ["ffmpeg", "-y", "-i", str(src_video)]
        next_idx = 1

        bgm_idx: int | None = None
        if use_bgm:
            cmd += ["-i", str(bgm_path)]
            bgm_idx = next_idx
            next_idx += 1

        cue_overlays: list[tuple[int, int, int, float, float]] = []
        if use_subtitles:
            for ci, (start, end, txt) in enumerate(cues):
                png = temp_dir / f"cue_{ci:03d}.png"
                x, y = render_subtitle_cue(
                    txt,
                    width,
                    height,
                    style=pack["subtitle_style"],
                    safe_zone=pack["safe_zone"],
                    language=language,
                    out_path=png,
                )
                cmd += ["-i", str(png)]
                cue_overlays.append((next_idx, x, y, max(0.0, start), max(start + 0.05, end)))
                next_idx += 1

        has_srt = bool(srt and srt.exists() and srt.stat().st_size > 0)
        srt_idx: int | None = None
        if has_srt:
            cmd += ["-i", str(srt)]
            srt_idx = next_idx
            next_idx += 1

        filters: list[str] = []
        if cue_overlays:
            cur_v = "0:v"
            for i, (idx, x, y, s, e) in enumerate(cue_overlays):
                nxt_v = f"v{i}"
                filters.append(f"[{cur_v}][{idx}:v]overlay=x={x}:y={y}:enable='between(t,{s:.3f},{e:.3f})'[{nxt_v}]")
                cur_v = nxt_v
            v_map = f"[{cur_v}]"
        else:
            v_map = "0:v:0"

        if bgm_idx is not None:
            dur = max(0.5, duration)
            fade_d = min(1.2, dur * 0.25)
            fade_st = max(0.0, dur - fade_d)
            vol = pack["bgm_volume"]
            filters.append(
                f"[{bgm_idx}:a]aloop=loop=-1:size=2000000000,atrim=0:{dur:.3f},asetpts=PTS-STARTPTS,"
                f"volume={vol:.3f},afade=t=in:st=0:d=0.600,afade=t=out:st={fade_st:.3f}:d={fade_d:.3f}[bgmv]"
            )
            if pack["bgm_ducking"]:
                filters.append(
                    "[0:a]asplit=2[va][vsc];"
                    "[bgmv][vsc]sidechaincompress=threshold=0.025:ratio=6:attack=35:release=350:makeup=1[bgmd];"
                    "[va][bgmd]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]"
                )
            else:
                filters.append(
                    "[0:a][bgmv]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]"
                )
            a_map = "[aout]"
        else:
            a_map = "0:a:0"

        filter_graph = ";\n".join(filters)
        cmd += ["-filter_complex", filter_graph, "-map", v_map, "-map", a_map]

        if cue_overlays:
            cmd += ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-video_track_timescale", "15360"]
        else:
            cmd += ["-c:v", "copy"]

        if bgm_idx is not None:
            cmd += ["-c:a", "aac", "-ar", "44100", "-ac", "2"]
        else:
            cmd += ["-c:a", "copy"]

        if srt_idx is not None:
            sub_lang = "eng" if language == "en" else "chi"
            cmd += ["-map", f"{srt_idx}:0", "-c:s", "mov_text", f"-metadata:s:s:0", f"language={sub_lang}"]

        cmd.append(str(out_video))
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("ffmpeg 后期包装出错：\n" + r.stderr[-1500:])
        return out_video


def _pick_cover_base(out_dir: Path, sb: dict, temp_dir: Path) -> Path | None:
    opening = out_dir / "opening" / "selected.png"
    if opening.is_file():
        return opening
    first = sbmod.shot_name(sb["shots"][0]) if sb.get("shots") else "01"
    img = out_dir / "images" / f"{first}.png"
    if img.is_file():
        return img
    clip = out_dir / "clips" / f"{first}.mp4"
    if clip.is_file():
        extracted = temp_dir / "frame.png"
        r = subprocess.run(
            ["ffmpeg", "-y", "-ss", "0.3", "-i", str(clip), "-frames:v", "1", str(extracted)],
            capture_output=True,
            text=True,
        )
        if r.returncode == 0 and extracted.is_file():
            return extracted
    return None


def generate_cover(
    out_dir: Path,
    sb: dict,
    out_path: Path,
    packaging: dict,
    *,
    language: str = "zh",
) -> Path | None:
    """生成 1080x1920 竖屏封面（含暗角渐变、角标胶囊与大字标题，兼容 9:16 与 3:4 裁切安全区）。"""
    pack = normalize_packaging(packaging, fallback_title=str(sb.get("title", "")))
    with tempfile.TemporaryDirectory(dir=out_dir) as tmp:
        base_path = _pick_cover_base(out_dir, sb, Path(tmp))
        if base_path is None:
            return None

        w, h = 1080, 1920
        with Image.open(base_path) as raw_img:
            bg = ImageOps.fit(raw_img.convert("RGBA"), (w, h), method=Image.Resampling.LANCZOS)

        # 顶部轻微暗角（0%-22%）+ 中下部渐强遮罩（52%-100%）
        grad = np.zeros((h, 1, 4), dtype=np.uint8)
        top_end = int(h * 0.22)
        grad[:top_end, 0, 3] = np.linspace(110, 0, top_end, dtype=np.uint8)
        bot_start = int(h * 0.52)
        grad[bot_start:, 0, 3] = np.linspace(0, 210, h - bot_start, dtype=np.uint8)
        overlay_rgba = np.broadcast_to(grad, (h, w, 4)).copy()
        bg = Image.alpha_composite(bg, Image.fromarray(overlay_rgba, mode="RGBA"))

        draw = ImageDraw.Draw(bg)
        safe_x = 84
        safe_w = w - safe_x * 2

        title = pack["cover_title"] or str(sb.get("title", "")).strip() or "Vlog"
        subtitle = pack["cover_subtitle"]

        title_size = 76 if language == "en" else 88
        title_font = find_font(title_size, bold=True, language=language)
        sub_font = find_font(36 if language == "en" else 40, bold=True, language=language)

        title_lines = wrap_lines(draw, title, title_font, safe_w - 28, language=language, max_lines=2)
        title_metrics = [draw.textbbox((0, 0), ln, font=title_font, stroke_width=5) for ln in title_lines]
        line_gap = 18
        title_heights = [max(title_size, m[3] - m[1]) for m in title_metrics]
        total_title_h = sum(title_heights) + line_gap * max(0, len(title_lines) - 1)

        # 置于兼容 9:16 播放与 3:4 信息流裁切的安全位置
        block_bottom = int(h * 0.77)
        title_top = max(int(h * 0.58), block_bottom - total_title_h)

        if subtitle:
            sm = draw.textbbox((0, 0), subtitle, font=sub_font)
            sw = min(safe_w - 32, (sm[2] - sm[0]) + 40)
            sh = max(52, (sm[3] - sm[1]) + 24)
            pill_y = title_top - sh - 24
            draw.rounded_rectangle(
                [(safe_x, pill_y), (safe_x + sw, pill_y + sh)],
                radius=sh // 2,
                fill=(255, 210, 63, 235),
            )
            draw.text(
                (safe_x + 20 - sm[0], pill_y + (sh - (sm[3] - sm[1])) // 2 - sm[1]),
                subtitle,
                font=sub_font,
                fill=(20, 22, 28, 255),
            )

        # 左侧强调竖条
        draw.rounded_rectangle(
            [(safe_x, title_top + 6), (safe_x + 12, title_top + total_title_h - 4)],
            radius=6,
            fill=(255, 210, 63, 255),
        )

        cur_y = title_top
        for ln, lh, m in zip(title_lines, title_heights, title_metrics):
            tx = safe_x + 30 - m[0]
            ty = cur_y - m[1]
            draw.text((tx, ty + 4), ln, font=title_font, fill=(0, 0, 0, 165), stroke_width=5, stroke_fill=(0, 0, 0, 165))
            draw.text((tx, ty), ln, font=title_font, fill=(255, 255, 255, 255), stroke_width=5, stroke_fill=(14, 16, 22, 245))
            cur_y += lh + line_gap

        out_path.parent.mkdir(parents=True, exist_ok=True)
        with artifact_path(out_path) as temp:
            bg.convert("RGB").save(temp, format="PNG")
    return out_path

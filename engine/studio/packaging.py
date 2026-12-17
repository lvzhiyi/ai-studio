"""成片后期包装：安全区硬字幕、BGM 混音与人声闪避（Ducking）、多比例封面合成与规格检查转码。"""
from __future__ import annotations

import json
import mimetypes
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

from . import storyboard as sbmod
from . import video
from .artifacts import artifact_path
from .config import ROOT

COVER_RATIOS: dict[str, tuple[int, int]] = {
    "6:7": (1080, 1260),
    "3:4": (1080, 1440),
    "16:9": (1920, 1080),
    "4:3": (1200, 900),
    "9:16": (1080, 1920),
}
VIDEO_SUFFIXES = {".mp4", ".mov", ".webm", ".mkv", ".m4v"}
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp"}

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


def resolve_output_rel(
    rel_path: str,
    *,
    allow_prefixes: tuple[str, ...] | None = None,
    output_root: Path | None = None,
) -> Path:
    """将相对 output/ 的路径解析为安全绝对路径，拦截越权遍历与符号链接。"""
    if not isinstance(rel_path, str):
        raise ValueError("路径必须是字符串")
    clean = rel_path.strip().replace("\\", "/")
    if not clean or clean.startswith("/") or "\0" in clean:
        raise ValueError("无效的相对路径")
    parts = [p for p in clean.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        raise ValueError("路径不允许包含 . 或 ..")
    normalized = "/".join(parts)
    if allow_prefixes and not any(normalized.startswith(prefix) for prefix in allow_prefixes):
        raise ValueError("目标路径不在允许的子目录内")

    base = (output_root or (ROOT / "output")).resolve()
    target = (base / normalized).resolve()
    try:
        target.relative_to(base)
    except ValueError as exc:
        raise ValueError("路径越界") from exc

    cur = base
    for part in parts:
        cur = cur / part
        if cur.exists() and cur.is_symlink():
            raise ValueError("不允许访问符号链接路径")
    return target


def _extract_frame_from_video(clip: Path, out_png: Path) -> Path | None:
    for ts in ("0.3", "0"):
        r = subprocess.run(
            ["ffmpeg", "-y", "-ss", ts, "-i", str(clip), "-frames:v", "1", str(out_png)],
            capture_output=True,
            text=True,
        )
        if r.returncode == 0 and out_png.is_file() and out_png.stat().st_size > 0:
            return out_png
    return None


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
        return _extract_frame_from_video(clip, temp_dir / "frame.png")
    return None


def _fit_cover_typography(
    draw: ImageDraw.ImageDraw,
    *,
    width: int,
    height: int,
    ratio_key: str,
    title: str,
    subtitle: str,
    language: str,
) -> dict:
    """在安全区内自适应字号与折行，保证五种比例下标题与角标均不溢出。"""
    safe_x = max(48, int(width * 0.078))
    safe_w = max(120, width - safe_x * 2)
    safe_top = max(36, int(height * (0.14 if ratio_key == "9:16" else 0.09)))
    block_bottom = int(
        height * (0.77 if ratio_key == "9:16" else 0.85 if ratio_key in ("3:4", "6:7") else 0.88)
    )
    avail_h = max(100, block_bottom - safe_top)

    if (width, height) == (1080, 1920):
        init_size = 76 if language == "en" else 88
    else:
        init_size = max(44, min(88, int(min(width, height) * (0.070 if language == "en" else 0.080))))

    best: dict | None = None
    for title_size in range(init_size, 26, -6):
        title_font = find_font(title_size, bold=True, language=language)
        stroke_w = max(2, min(5, round(title_size / 18)))
        text_max_w = max(80, safe_w - 44)
        title_lines = wrap_lines(draw, title, title_font, text_max_w, language=language, max_lines=2) or [title[:12]]
        title_metrics = [draw.textbbox((0, 0), ln, font=title_font, stroke_width=stroke_w) for ln in title_lines]
        line_gap = max(8, int(title_size * 0.20))
        title_heights = [max(title_size, m[3] - m[1]) for m in title_metrics]
        total_title_h = sum(title_heights) + line_gap * max(0, len(title_lines) - 1)

        sub_block = None
        sub_block_h = 0
        if subtitle:
            sub_size = max(20, int(title_size * 0.45))
            sub_font = find_font(sub_size, bold=True, language=language)
            sub_text = subtitle
            while sub_size > 16:
                sm = draw.textbbox((0, 0), sub_text, font=sub_font)
                if (sm[2] - sm[0]) + 44 <= safe_w - 16:
                    break
                sub_size -= 3
                sub_font = find_font(sub_size, bold=True, language=language)
            sm = draw.textbbox((0, 0), sub_text, font=sub_font)
            if (sm[2] - sm[0]) + 44 > safe_w - 16:
                lines_sub = wrap_lines(draw, sub_text, sub_font, max(60, safe_w - 60), language=language, max_lines=1)
                sub_text = lines_sub[0] if lines_sub else sub_text[:12]
                sm = draw.textbbox((0, 0), sub_text, font=sub_font)
            sw = min(safe_w - 16, (sm[2] - sm[0]) + 40)
            sh = max(36, (sm[3] - sm[1]) + 22)
            sub_gap = max(14, int(title_size * 0.26))
            sub_block_h = sh + sub_gap
            sub_block = {"text": sub_text, "font": sub_font, "metrics": sm, "w": sw, "h": sh, "gap": sub_gap}

        best = {
            "safe_x": safe_x,
            "safe_w": safe_w,
            "safe_top": safe_top,
            "block_bottom": block_bottom,
            "title_font": title_font,
            "stroke_w": stroke_w,
            "title_lines": title_lines,
            "title_metrics": title_metrics,
            "title_heights": title_heights,
            "line_gap": line_gap,
            "total_title_h": total_title_h,
            "sub_block": sub_block,
            "sub_block_h": sub_block_h,
        }
        if total_title_h + sub_block_h <= avail_h:
            break

    assert best is not None
    return best


def _render_cover_canvas(
    base_path: Path,
    out_path: Path,
    *,
    width: int,
    height: int,
    ratio_key: str,
    cover_title: str,
    cover_subtitle: str,
    language: str = "zh",
    fit: str = "cover",
) -> Path:
    with Image.open(base_path) as raw_img:
        rgba = raw_img.convert("RGBA")
        if str(fit).lower() == "contain":
            bg = ImageOps.pad(rgba, (width, height), method=Image.Resampling.LANCZOS, color=(14, 16, 22, 255))
        else:
            bg = ImageOps.fit(rgba, (width, height), method=Image.Resampling.LANCZOS)

    # 顶部轻微暗角（0%-22%）+ 中下部渐强遮罩（50%-100%）
    grad = np.zeros((height, 1, 4), dtype=np.uint8)
    top_end = int(height * 0.22)
    grad[:top_end, 0, 3] = np.linspace(110, 0, top_end, dtype=np.uint8)
    bot_start = int(height * 0.50)
    grad[bot_start:, 0, 3] = np.linspace(0, 210, height - bot_start, dtype=np.uint8)
    overlay_rgba = np.broadcast_to(grad, (height, width, 4)).copy()
    bg = Image.alpha_composite(bg, Image.fromarray(overlay_rgba, mode="RGBA"))

    draw = ImageDraw.Draw(bg)
    title = cover_title.strip()[:60] or "Vlog"
    subtitle = cover_subtitle.strip()[:40]

    layout = _fit_cover_typography(
        draw,
        width=width,
        height=height,
        ratio_key=ratio_key,
        title=title,
        subtitle=subtitle,
        language=language,
    )
    safe_x = layout["safe_x"]
    safe_top = layout["safe_top"]
    block_bottom = layout["block_bottom"]
    total_title_h = layout["total_title_h"]
    sub_block = layout["sub_block"]
    sub_block_h = layout["sub_block_h"]

    min_title_top = max(safe_top + sub_block_h, int(height * (0.58 if ratio_key == "9:16" else 0.52)))
    title_top = max(safe_top + sub_block_h, min(min_title_top, block_bottom - total_title_h))
    if title_top + total_title_h > block_bottom:
        title_top = max(safe_top + sub_block_h, block_bottom - total_title_h)

    if sub_block is not None:
        sm = sub_block["metrics"]
        sw = sub_block["w"]
        sh = sub_block["h"]
        pill_y = max(safe_top, title_top - sh - sub_block["gap"])
        draw.rounded_rectangle(
            [(safe_x, pill_y), (safe_x + sw, pill_y + sh)],
            radius=sh // 2,
            fill=(255, 210, 63, 235),
        )
        draw.text(
            (safe_x + 20 - sm[0], pill_y + (sh - (sm[3] - sm[1])) // 2 - sm[1]),
            sub_block["text"],
            font=sub_block["font"],
            fill=(20, 22, 28, 255),
        )

    bar_w = max(8, min(12, round(width * 0.011)))
    draw.rounded_rectangle(
        [(safe_x, title_top + 4), (safe_x + bar_w, title_top + max(18, total_title_h - 4))],
        radius=max(3, bar_w // 2),
        fill=(255, 210, 63, 255),
    )

    cur_y = title_top
    stroke_w = layout["stroke_w"]
    title_font = layout["title_font"]
    for ln, lh, m in zip(layout["title_lines"], layout["title_heights"], layout["title_metrics"]):
        tx = safe_x + bar_w + 18 - m[0]
        ty = cur_y - m[1]
        draw.text((tx, ty + 4), ln, font=title_font, fill=(0, 0, 0, 165), stroke_width=stroke_w, stroke_fill=(0, 0, 0, 165))
        draw.text((tx, ty), ln, font=title_font, fill=(255, 255, 255, 255), stroke_width=stroke_w, stroke_fill=(14, 16, 22, 245))
        cur_y += lh + layout["line_gap"]

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(out_path) as temp:
        bg.convert("RGB").save(temp, format="PNG")
    return out_path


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
        title = pack["cover_title"] or str(sb.get("title", "")).strip() or "Vlog"
        return _render_cover_canvas(
            base_path,
            out_path,
            width=1080,
            height=1920,
            ratio_key="9:16",
            cover_title=title,
            cover_subtitle=pack["cover_subtitle"],
            language=language,
        )


def adapt_cover(
    source_path: Path,
    out_path: Path,
    *,
    ratio: str = "9:16",
    width: int | None = None,
    height: int | None = None,
    cover_title: str = "",
    cover_subtitle: str = "",
    language: str = "zh",
    fit: str = "cover",
) -> dict:
    """按目标比例生成平台适配封面，支持从图片或视频首帧衍生。"""
    if width is not None and height is not None:
        w = int(width)
        h = int(height)
        if not (240 <= w <= 4096 and 240 <= h <= 4096):
            raise ValueError("封面尺寸须在 240~4096 像素之间")
        ratio_key = next((k for k, v in COVER_RATIOS.items() if v == (w, h)), f"{w}x{h}")
    else:
        if ratio not in COVER_RATIOS:
            raise ValueError(f"不支持的封面比例：{ratio}（支持 {', '.join(COVER_RATIOS)}）")
        ratio_key = ratio
        w, h = COVER_RATIOS[ratio]

    if not source_path.is_file():
        raise FileNotFoundError(f"封面源文件不存在：{source_path.name}")

    lang = "en" if language == "en" else "zh"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out_path.parent) as tmp:
        base = source_path
        if source_path.suffix.lower() in VIDEO_SUFFIXES:
            extracted = _extract_frame_from_video(source_path, Path(tmp) / "extracted.png")
            if extracted is None:
                raise ValueError("无法从源视频提取封面帧")
            base = extracted
        _render_cover_canvas(
            base,
            out_path,
            width=w,
            height=h,
            ratio_key=ratio_key,
            cover_title=cover_title,
            cover_subtitle=cover_subtitle,
            language=lang,
            fit=fit,
        )

    return {
        "ratio": ratio_key,
        "width": w,
        "height": h,
        "sizeBytes": out_path.stat().st_size,
    }


def probe_media(path: Path) -> dict:
    """探测图片、视频或音频文件的纯技术参数。"""
    if not path.is_file():
        raise FileNotFoundError(f"媒体文件不存在：{path.name}")
    size_bytes = path.stat().st_size
    suffix = path.suffix.lower()

    if suffix in IMAGE_SUFFIXES:
        with Image.open(path) as im:
            w, h = im.size
            fmt = (im.format or suffix.lstrip(".")).lower()
        return {
            "kind": "image",
            "width": w,
            "height": h,
            "sizeBytes": size_bytes,
            "format": fmt,
            "hasAudio": False,
        }

    r = subprocess.run(
        [
            "ffprobe", "-v", "error", "-protocol_whitelist", "file",
            "-show_entries",
            "format=duration,size,bit_rate,format_name:stream=codec_type,codec_name,width,height,r_frame_rate,bit_rate,sample_rate"
            ":stream_disposition=attached_pic",
            "-of", "json", str(path),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if r.returncode != 0:
        raise ValueError("无法解析媒体文件技术规格")
    info = json.loads(r.stdout or "{}")
    streams = info.get("streams") or []
    fmt_info = info.get("format") or {}
    # 音频封面也会被 ffprobe 列为视频流，不能当作可发布的画面。
    v_stream = next((s for s in streams if s.get("codec_type") == "video"
                     and not s.get("disposition", {}).get("attached_pic")), None)
    a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration = float(fmt_info.get("duration") or 0.0)
    raw_br = fmt_info.get("bit_rate") or (v_stream or {}).get("bit_rate")
    bitrate_kbps = round(float(raw_br) / 1000.0, 1) if raw_br else (round(size_bytes * 8 / max(0.1, duration) / 1000.0, 1) if duration > 0 else 0.0)

    if v_stream is None and a_stream is not None:
        return {
            "kind": "audio",
            "durationSec": round(duration, 2),
            "bitrateKbps": bitrate_kbps,
            "audioCodec": a_stream.get("codec_name"),
            "audioSampleRate": int(a_stream["sample_rate"]) if a_stream.get("sample_rate") else None,
            "hasAudio": True,
            "sizeBytes": size_bytes,
            "format": str(fmt_info.get("format_name") or suffix.lstrip(".")),
        }

    if v_stream is None:
        raise ValueError("媒体文件中没有检测到视频或音频流")

    rate_raw = str(v_stream.get("r_frame_rate") or "30/1")
    num, _, den = rate_raw.partition("/")
    fps = round(float(num) / max(1.0, float(den or 1.0)), 2) if num else 30.0
    return {
        "kind": "video",
        "width": int(v_stream.get("width") or 0),
        "height": int(v_stream.get("height") or 0),
        "durationSec": round(duration, 2),
        "fps": fps,
        "bitrateKbps": bitrate_kbps,
        "videoCodec": v_stream.get("codec_name"),
        "audioCodec": a_stream.get("codec_name") if a_stream else None,
        "audioSampleRate": int(a_stream["sample_rate"]) if (a_stream and a_stream.get("sample_rate")) else None,
        "hasAudio": a_stream is not None,
        "sizeBytes": size_bytes,
        "format": str(fmt_info.get("format_name") or suffix.lstrip(".")),
    }


def probe_publish_mp4(path: Path) -> dict:
    """只接受包含视频轨的 MP4 成片，避免仅凭上传文件名和 MIME 判断。"""
    with path.open("rb") as file:
        header = file.read(12)
    # ffprobe 的 mov,mp4,m4a,3gp,3g2,mj2 是同一个解封装器，先检查文件品牌。
    if (header[4:8] != b"ftyp" or len(header) != 12
            or not header[8:].startswith((b"iso", b"mp4", b"M4V", b"avc1", b"dash", b"MSNV"))):
        raise ValueError("请上传有效的 MP4 成片")
    try:
        info = probe_media(path)
    except (ValueError, OverflowError, subprocess.TimeoutExpired) as exc:
        raise ValueError("无法解析 MP4 成片，请检查文件是否完整") from exc
    if (info["kind"] != "video" or "mp4" not in info["format"].split(",")
            or not info["videoCodec"] or not (info["width"] > 0 and info["height"] > 0 and info["durationSec"] > 0)):
        raise ValueError("MP4 成片缺少有效的视频轨或时长")
    return info


def check_video_spec(path: Path, spec: dict | None = None) -> dict:
    """检查视频是否符合给定技术参数，判断是否需要转码。"""
    rules = spec if isinstance(spec, dict) else {}
    metrics = probe_media(path)
    if metrics.get("kind") != "video":
        raise ValueError("目标文件不是视频")

    issues: list[str] = []
    warnings: list[str] = []
    needs_transcode = False

    w = int(metrics.get("width") or 0)
    h = int(metrics.get("height") or 0)
    fps = float(metrics.get("fps") or 0.0)
    duration = float(metrics.get("durationSec") or 0.0)
    bitrate = float(metrics.get("bitrateKbps") or 0.0)
    size_bytes = int(metrics.get("sizeBytes") or 0)
    codec = str(metrics.get("videoCodec") or "").lower()

    target_w = rules.get("width")
    target_h = rules.get("height")
    if isinstance(target_w, (int, float)) and isinstance(target_h, (int, float)) and target_w > 0 and target_h > 0:
        if w != int(target_w) or h != int(target_h):
            needs_transcode = True
            warnings.append(f"当前分辨率 {w}×{h}，目标规格 {int(target_w)}×{int(target_h)}")

    min_w = rules.get("minWidth")
    min_h = rules.get("minHeight")
    if isinstance(min_w, (int, float)) and w < int(min_w):
        issues.append(f"视频宽度 {w}px 低于最低要求 {int(min_w)}px")
        needs_transcode = True
    if isinstance(min_h, (int, float)) and h < int(min_h):
        issues.append(f"视频高度 {h}px 低于最低要求 {int(min_h)}px")
        needs_transcode = True

    min_dur = rules.get("minDurationSec")
    max_dur = rules.get("maxDurationSec")
    rec_min_dur = rules.get("recommendedMinDurationSec")
    if isinstance(min_dur, (int, float)) and duration < float(min_dur):
        issues.append(f"视频时长 {duration}s 低于最短限制 {float(min_dur)}s")
    elif isinstance(rec_min_dur, (int, float)) and duration < float(rec_min_dur):
        warnings.append(f"视频时长 {duration}s 低于建议时长 {float(rec_min_dur)}s")
    if isinstance(max_dur, (int, float)) and duration > float(max_dur):
        issues.append(f"视频时长 {duration}s 超过上限 {float(max_dur)}s")

    max_br = rules.get("maxBitrateKbps")
    if isinstance(max_br, (int, float)) and bitrate > float(max_br):
        warnings.append(f"视频码率 {bitrate}kbps 超过上限 {float(max_br)}kbps")
        needs_transcode = True

    max_size = rules.get("maxSizeBytes")
    if isinstance(max_size, (int, float)) and size_bytes > int(max_size):
        issues.append(f"文件体积 {size_bytes}B 超过上限 {int(max_size)}B")
        needs_transcode = True

    max_fps = rules.get("maxFps")
    if isinstance(max_fps, (int, float)) and fps > float(max_fps) + 0.5:
        warnings.append(f"帧率 {fps}fps 超过上限 {float(max_fps)}fps")
        needs_transcode = True

    allowed_codecs = rules.get("allowedCodecs")
    if isinstance(allowed_codecs, list) and allowed_codecs:
        allowed_lower = {str(c).lower() for c in allowed_codecs}
        if codec not in allowed_lower:
            issues.append(f"视频编码 {codec or 'unknown'} 不在允许范围内")
            needs_transcode = True

    return {
        "passed": len(issues) == 0,
        "needsTranscode": needs_transcode,
        "issues": issues,
        "warnings": warnings,
        "metrics": metrics,
    }


def transcode_video_spec(src_video: Path, out_video: Path, spec: dict | None = None) -> dict:
    """使用 FFmpeg 按纯技术参数转码视频（分辨率/帧率/码率上限/音频采样率）。"""
    rules = spec if isinstance(spec, dict) else {}
    metrics = probe_media(src_video)
    if metrics.get("kind") != "video":
        raise ValueError("仅支持对视频文件执行转码")

    src_w = max(2, int(metrics.get("width") or 720))
    src_h = max(2, int(metrics.get("height") or 1280))
    w = int(rules.get("width") or src_w)
    h = int(rules.get("height") or src_h)
    w = w if w % 2 == 0 else w - 1
    h = h if h % 2 == 0 else h - 1
    if not (240 <= w <= 3840 and 240 <= h <= 3840):
        raise ValueError("目标分辨率须在 240~3840 像素之间")

    fps = float(rules.get("fps") or metrics.get("fps") or 30.0)
    fps = max(15.0, min(60.0, fps))
    sample_rate = int(rules.get("audioSampleRate") or 48000)
    if sample_rate not in (32000, 44100, 48000):
        sample_rate = 48000

    fit = str(rules.get("fit") or "contain").lower()
    src_ratio = src_w / src_h
    dst_ratio = w / h
    if fit == "cover" or abs(src_ratio - dst_ratio) <= 0.03:
        vf = f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},setsar=1,fps={fps:g},format=yuv420p"
    else:
        vf = f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps={fps:g},format=yuv420p"

    out_video.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(out_video) as temp_mp4:
        cmd: list[str] = [
            "ffmpeg", "-v", "error", "-y",
            "-i", str(src_video),
            "-vf", vf,
            "-map", "0:v:0",
            "-c:v", "libx264", "-preset", "fast", "-crf", "20",
        ]
        max_br = rules.get("maxBitrateKbps")
        if isinstance(max_br, (int, float)) and int(max_br) >= 200:
            br = int(max_br)
            cmd += ["-maxrate", f"{br}k", "-bufsize", f"{br * 2}k"]

        if metrics.get("hasAudio"):
            cmd += ["-map", "0:a:0", "-c:a", "aac", "-ar", str(sample_rate), "-b:a", "128k"]
        else:
            cmd += ["-an"]

        cmd += ["-movflags", "+faststart", str(temp_mp4)]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0 or not temp_mp4.is_file():
            raise RuntimeError("FFmpeg 规格转码失败：" + r.stderr[-800:])

    return probe_media(out_video)


def build_publish_bundle_dir(
    out_dir: Path,
    spec: dict,
    *,
    output_root: Path | None = None,
) -> dict:
    """在 output/_publish 下生成标准化成品包目录（含 manifest、文案与媒体文件）。"""
    base = (output_root or (ROOT / "output")).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    manifest = spec.get("manifest")
    if isinstance(manifest, dict):
        with artifact_path(out_dir / "manifest.json") as temp:
            temp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    master_video_rel = spec.get("masterVideoRelPath")
    if isinstance(master_video_rel, str) and master_video_rel.strip():
        src = resolve_output_rel(master_video_rel, output_root=base)
        if src.is_file():
            ext = src.suffix.lower() or ".mp4"
            with artifact_path(out_dir / f"00-母版视频{ext}") as temp:
                shutil.copyfile(src, temp)

    master_audio_rel = spec.get("masterAudioRelPath")
    if isinstance(master_audio_rel, str) and master_audio_rel.strip():
        src = resolve_output_rel(master_audio_rel, output_root=base)
        if src.is_file():
            ext = src.suffix.lower() or ".m4a"
            with artifact_path(out_dir / f"00-关联音频{ext}") as temp:
                shutil.copyfile(src, temp)

    master_cover_rel = spec.get("masterCoverRelPath")
    if isinstance(master_cover_rel, str) and master_cover_rel.strip():
        src = resolve_output_rel(master_cover_rel, output_root=base)
        if src.is_file():
            ext = src.suffix.lower() or ".png"
            with artifact_path(out_dir / f"00-母版封面{ext}") as temp:
                shutil.copyfile(src, temp)

    targets = spec.get("targets") if isinstance(spec.get("targets"), list) else []
    for item in targets:
        if not isinstance(item, dict):
            continue
        dir_name = str(item.get("dirName") or "").strip()
        if not dir_name or "/" in dir_name or "\\" in dir_name or dir_name in (".", ".."):
            raise ValueError("无效的目录名称")
        sub = out_dir / dir_name
        sub.mkdir(parents=True, exist_ok=True)

        copy_text = item.get("copyText")
        if isinstance(copy_text, str):
            with artifact_path(sub / "发布文案.txt") as temp:
                temp.write_text(copy_text, encoding="utf-8")

        cover_rel = item.get("coverRelPath")
        cover_name = str(item.get("coverFileName") or "封面.png").strip()
        if "/" in cover_name or "\\" in cover_name or cover_name in (".", ".."):
            raise ValueError("无效的封面文件名")
        if isinstance(cover_rel, str) and cover_rel.strip():
            src = resolve_output_rel(cover_rel, output_root=base)
            if src.is_file():
                with artifact_path(sub / cover_name) as temp:
                    shutil.copyfile(src, temp)
        elif isinstance(item.get("coverSpec"), dict):
            cs = item["coverSpec"]
            src_rel = cs.get("sourceRelPath")
            if isinstance(src_rel, str) and src_rel.strip():
                src = resolve_output_rel(src_rel, output_root=base)
                if src.is_file():
                    adapt_cover(
                        src,
                        sub / cover_name,
                        ratio=str(cs.get("ratio") or "9:16"),
                        cover_title=str(cs.get("coverTitle") or ""),
                        cover_subtitle=str(cs.get("coverSubtitle") or ""),
                        language=str(cs.get("language") or "zh"),
                    )

        video_rel = item.get("videoRelPath")
        video_name = str(item.get("videoFileName") or "视频.mp4").strip()
        if "/" in video_name or "\\" in video_name or video_name in (".", ".."):
            raise ValueError("无效的视频文件名")
        if isinstance(video_rel, str) and video_rel.strip():
            src = resolve_output_rel(video_rel, output_root=base)
            if src.is_file():
                with artifact_path(sub / video_name) as temp:
                    shutil.copyfile(src, temp)

    files: list[dict] = []
    for p in sorted(out_dir.rglob("*")):
        if not p.is_file() or p.is_symlink():
            continue
        arc_path = p.relative_to(out_dir).as_posix()
        rel_path = p.relative_to(base).as_posix()
        mime, _ = mimetypes.guess_type(p.name)
        files.append({
            "arcPath": arc_path,
            "relPath": rel_path,
            "sizeBytes": p.stat().st_size,
            "mimeType": mime or "application/octet-stream",
        })

    return {
        "bundleRelDir": out_dir.relative_to(base).as_posix(),
        "files": files,
    }

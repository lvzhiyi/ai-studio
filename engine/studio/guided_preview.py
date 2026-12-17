"""把横屏带练素材包合成为可直接播放的本地预览，不依赖编辑器或 libass。"""
from __future__ import annotations

import re
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

from . import packaging, tutorial_mg, video
from .tutorial_mg import CANVAS_H, CANVAS_W, FPS, SIDEBAR_W

_RATE = 44100


def _asset(stage: Path, folder: str, path: str) -> Path:
    # 清单内绝对路径指向尚未发布的素材包，不可读到上一次导出的同名文件。
    src = stage / folder / Path(path).name
    if src.is_symlink() or not src.is_file():
        raise ValueError(f"预览素材缺失：{folder}/{src.name}")
    return src


def _srt_cues(path: Path) -> list[tuple[int, int, str]]:
    """读取本次导出的 SRT，保持分句留白，不对整段文案重新均分。"""
    def frame(stamp: str) -> int:
        h, m, s, ms = map(int, re.split(r"[:,]", stamp))
        return round((h * 3600 + m * 60 + s + ms / 1000) * FPS)

    cues = []
    for block in path.read_text(encoding="utf-8").strip().split("\n\n"):
        if block:
            _, times, text = block.split("\n", 2)
            start, end = times.split(" --> ")
            cues.append((frame(start), frame(end), " ".join(text.split())))
    return cues


def _caption(text: str, out: Path) -> None:
    # 横屏单行字幕应避开左侧章节栏、画中画及卡片正文。
    font = packaging.find_font(48, bold=True)
    x0, y0, x1, y1 = font.getbbox(text)
    w, h = x1 - x0 + 56, 84
    strip = Image.new("RGBA", (w, h))
    draw = ImageDraw.Draw(strip)
    draw.rounded_rectangle((0, 0, w - 1, h - 1), radius=16, fill=(10, 11, 14, 210))
    draw.text((28 - x0, (h - y1 - y0) // 2), text, font=font, fill="white")
    strip.thumbnail((CANVAS_W - SIDEBAR_W - 96, 92), Image.Resampling.LANCZOS)
    strip.save(out)


def _render_segment(
    stage: Path, clip: dict, work: Path, index: int,
    start_frame: int, end_frame: int, samples: int, cues: list[tuple[int, int, str]],
) -> None:
    voice = _asset(stage, "clips", clip.get("relPath") or clip["absPath"])
    camera = clip["kind"] == "video"
    if clip.get("screenFitPath"):
        base = _asset(stage, "broll_fit", clip["screenFitPath"])
    elif clip.get("mgAssetPath"):
        base = _asset(stage, "mg", clip["mgAssetPath"])
    elif camera and clip.get("visualType") in ("talking_full", "talking_head"):
        base = voice
    elif clip.get("broll"):
        broll = clip["broll"]
        base = _asset(stage, "broll", broll.get("relPath") or broll["absPath"])
    elif camera:
        base = voice
    else:
        base = tutorial_mg.render_concept_visual_clip(clip, None, clip["durationSec"], work / "card.mp4")

    inputs = [voice]
    filters = []

    def add(src: Path) -> int:
        inputs.append(src)
        return len(inputs) - 1

    src = 0 if base == voice else add(base)
    filters.append(
        f"[{src}:v]setpts=PTS-STARTPTS,fps={FPS},tpad=stop_mode=clone:stop=-1,"
        f"scale={CANVAS_W}:{CANVAS_H}:force_original_aspect_ratio=decrease,"
        f"pad={CANVAS_W}:{CANVAS_H}:(ow-iw)/2:(oh-ih)/2:color=0x0a0b0e,setsar=1,format=yuv420p[base]"
    )
    layer = "base"

    def overlay(stream: str, options: str = "") -> None:
        nonlocal layer
        nxt = f"v{len(filters)}"
        filters.append(f"[{layer}][{stream}]overlay{options}[{nxt}]")
        layer = nxt

    if clip.get("navOverlayPath"):
        overlay(f"{add(_asset(stage, 'overlays', clip['navOverlayPath']))}:v")
    if clip.get("calloutOverlayPath"):
        # 标注随第一条操作和提示音出现，结果停留时保留。
        action = next((c["startSec"] for c in clip.get("speechCues") or [] if c.get("tone") == "action"), 0)
        tag = add(_asset(stage, "overlays", clip["calloutOverlayPath"]))
        overlay(f"{tag}:v", f"=enable='gte(n,{round(action * FPS)})'")

    pip = camera and base != voice and clip.get("pipCamera")
    if pip:
        mask = Image.new("L", (720, 720))
        ImageDraw.Draw(mask).ellipse((0, 0, 719, 719), fill=255)
        mask.resize((180, 180), Image.Resampling.LANCZOS).save(work / "mask.png")
        filters.append(
            "[0:v]setpts=PTS-STARTPTS,scale=180:180:force_original_aspect_ratio=increase,"
            f"crop=180:180,setsar=1[cam];[cam][{add(work / 'mask.png')}:v]alphamerge[pip]"
        )
        overlay("pip", "=16:872")

    left = SIDEBAR_W if clip.get("navOverlayPath") or pip else 0
    for i, (start, end, text) in enumerate(cues):
        if end <= start_frame or start >= end_frame or end <= start:
            continue
        png = work / f"cue_{i}.png"
        _caption(text, png)
        visible = f"gte(n,{start - start_frame})*lt(n,{end - start_frame})"
        overlay(f"{add(png)}:v", f"=(W+{left}-w)/2:H-h-34:enable='{visible}'")

    # 在所有图层之后截断，以免较长的画中画延长主画面。
    filters.append(f"[{layer}]trim=end_frame={end_frame - start_frame}[out]")
    # 一次只解码一段及该段的贴片。独立输出无声视频和 PCM，最后只编码一次 AAC。
    cmd = ["ffmpeg", "-v", "error", "-y", "-filter_complex_threads", "2"]
    for path in inputs:
        cmd += ["-threads", "2", "-i", str(path)]
    video._run(cmd + [
        "-filter_complex", ";".join(filters), "-map", "[out]", "-c:v", "libx264",
        "-threads", "4", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
        "-movie_timescale", "15360", "-video_track_timescale", "15360", str(work / f"{index}.mp4"),
        "-map", "0:a:0", "-af", f"aresample={_RATE},apad,atrim=end_sample={samples}",
        "-ac", "2", "-c:a", "pcm_s16le", str(work / f"{index}.wav"),
    ])


def render_guided_preview(stage_dir: Path, clips: list[dict], output: Path) -> None:
    """在临时目录生成 1080p / 30fps 预览，按素材包的同一条全局时间轴混音。"""
    if not clips or any(c.get("kind") not in ("video", "audio") for c in clips):
        raise ValueError("生成预览前请为每一段添加口播或配音")
    cues = _srt_cues(stage_dir / "subtitles.srt")
    sfx = _asset(stage_dir, "sfx", "sfx_track.wav")
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        work = Path(tmp)
        frame = sample = 0
        cursor = 0.0
        for i, clip in enumerate(clips):
            # 累计边界再量化，防止逐段取整后画面相对人声逐渐漂移。
            cursor = clip.get("endSec", cursor + clip["durationSec"])
            end_frame = round(cursor * FPS)
            end_sample = round(cursor * _RATE)
            if end_frame <= frame:
                raise ValueError("预览片段的时间轴无效")
            _render_segment(stage_dir, clip, work, i, frame, end_frame, end_sample - sample, cues)
            frame, sample = end_frame, end_sample

        cmd = ["ffmpeg", "-v", "error", "-y"]
        for ext in ("mp4", "wav"):
            manifest = work / f"{ext}.txt"
            manifest.write_text("".join(f"file {i}.{ext}\n" for i in range(len(clips))), encoding="utf-8")
            cmd += ["-f", "concat", "-i", str(manifest)]
        video._run(cmd + [
            "-i", str(sfx), "-filter_complex",
            "[1:a][2:a]amix=inputs=2:duration=first:normalize=0:weights='1 0.36',"
            "alimiter=limit=0.95:level=0:latency=1[mix]",
            "-map", "0:v", "-map", "[mix]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
            "-movflags", "+faststart", str(output),
        ])
        video.require_video_duration(output, frame / FPS)

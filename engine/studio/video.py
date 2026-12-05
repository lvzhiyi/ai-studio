"""用 ffmpeg 把每个镜头的图片 + 配音拼成一条预览视频（剪辑前看节奏用）。"""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path
from math import isfinite


def _run(cmd: list[str]) -> None:
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("ffmpeg 出错：\n" + r.stderr[-1500:])


def make_clip(image: Path, audio: Path | None, seconds: float, out: Path, cfg: dict) -> Path:
    w, h, fps = cfg.get("width", 1080), cfg.get("height", 1920), cfg.get("fps", 30)
    vf = f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,format=yuv420p"
    cmd = ["ffmpeg", "-y", "-loop", "1", "-framerate", str(fps), "-i", str(image)]
    if audio:
        cmd += ["-i", str(audio), "-af", "apad"]
    else:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"]
    cmd += [
        "-t", f"{seconds:.3f}", "-vf", vf,
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-video_track_timescale", "15360",
        "-c:a", "aac", "-ar", "44100", "-ac", "2", str(out),
    ]
    _run(cmd)
    return out


def require_video_duration(src: Path, seconds: float) -> None:
    if not src.is_file():
        raise ValueError('没有生成动态视频片段')
    probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                            'stream=duration', '-of', 'csv=p=0', str(src)], capture_output=True, text=True)
    if probe.returncode or not probe.stdout.strip():
        raise ValueError('无法读取视频片段')
    duration = float(probe.stdout.strip())
    if not isfinite(duration) or duration < seconds - 0.05:
        raise ValueError('视频片段实际时长不足')


def _audio_fade_filters(seconds: float, fade_in: float, fade_out: float) -> list[str]:
    fi = min(fade_in, seconds / 4.0) if fade_in > 0.005 else 0.0
    fo = min(fade_out, seconds / 4.0) if fade_out > 0.005 else 0.0
    if fi <= 0.0 and fo <= 0.0:
        return []
    filters = [f"atrim=0:{seconds:.3f}", "asetpts=PTS-STARTPTS"]
    if fi > 0.0:
        filters.append(f"afade=t=in:st=0:d={fi:.3f}")
    if fo > 0.0:
        filters.append(f"afade=t=out:st={max(0.0, seconds - fo):.3f}:d={fo:.3f}")
    return filters


def extract_last_frame(src: Path, out: Path) -> Path:
    """提取视频片段最后一帧为 PNG，体积超过 4.5 MB 时等比缩放到 1080×1920 以内。"""
    if not src.is_file():
        raise ValueError("找不到用于提取尾帧的视频片段")
    out.parent.mkdir(parents=True, exist_ok=True)
    quick = subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-sseof", "-0.5", "-i", str(src), "-vf", "reverse", "-frames:v", "1", str(out)],
        capture_output=True, text=True,
    )
    if quick.returncode != 0 or not out.is_file() or out.stat().st_size == 0:
        _run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-vf", "reverse", "-frames:v", "1", str(out)])
    if not out.is_file() or out.stat().st_size == 0:
        raise RuntimeError("无法从上一段视频提取尾帧")
    if out.stat().st_size > 4_500_000:
        from PIL import Image
        with Image.open(out) as im:
            im.thumbnail((1080, 1920), Image.Resampling.LANCZOS)
            im.save(out, format="PNG", optimize=True)
    return out


def make_clip_from_video(src: Path, audio: Path | None, seconds: float, out: Path, cfg: dict,
                         *, strict: bool = False, speech: float = 0,
                         fade_in: float = 0.0, fade_out: float = 0.0) -> Path:
    """铺满画幅并统一编码；Vlog 拒绝补帧，未传入外部配音时保留模型原生音轨（无音轨则补静音轨）。"""
    w, h, fps = cfg.get("width", 1080), cfg.get("height", 1920), cfg.get("fps", 30)
    if strict:
        require_video_duration(src, seconds)
    pad = '' if strict else f'tpad=stop_mode=clone:stop_duration={seconds:.3f},'
    vf = f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},fps={fps},{pad}format=yuv420p"
    fade_filters = _audio_fade_filters(seconds, fade_in, fade_out)
    cmd = ["ffmpeg", "-y", "-i", str(src)]
    if audio:
        speed = speech / seconds if strict else 0
        base_af = f'atempo={speed:.6f},apad' if speed > 1 else 'apad'
        cmd += ["-i", str(audio), "-af", ",".join([base_af, *fade_filters])]
    elif strict and subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries',
                                    'stream=index', '-of', 'csv=p=0', str(src)], capture_output=True, text=True, check=True).stdout.strip():
        cmd += ['-map', '0:v:0', '-map', '0:a:0', '-af', ",".join(['apad', *fade_filters])]
    else:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"]
    if '-map' not in cmd:
        cmd += ['-map', '0:v:0', '-map', '1:a:0']
    cmd += [
        "-t", f"{seconds:.3f}", "-vf", vf,
        "-c:v", "libx264", "-preset", "veryfast", "-video_track_timescale", "15360",
        "-c:a", "aac", "-ar", "44100", "-ac", "2", str(out),
    ]
    _run(cmd)
    return out


def concat(clips: list[Path], srt: Path | None, out: Path, language: str = "zh") -> Path:
    listfile = out.parent / "_clips.txt"
    listfile.write_text("".join(f"file '{c.resolve()}'\n" for c in clips), encoding="utf-8")
    cmd = ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(listfile)]
    if srt and srt.exists():
        sub_lang = "eng" if language == "en" else "chi"
        cmd += ["-i", str(srt), "-map", "0", "-map", "1", "-c", "copy", "-c:s", "mov_text",
                "-metadata:s:s:0", f"language={sub_lang}"]
    else:
        cmd += ["-c", "copy"]
    cmd.append(str(out))
    _run(cmd)
    listfile.unlink(missing_ok=True)
    return out


def has_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None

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


def make_clip_from_video(src: Path, audio: Path | None, seconds: float, out: Path, cfg: dict,
                         *, strict: bool = False, speech: float = 0) -> Path:
    """铺满画幅并统一编码；Vlog 拒绝补帧，且无配音时保留模型环境音。"""
    w, h, fps = cfg.get("width", 1080), cfg.get("height", 1920), cfg.get("fps", 30)
    if strict:
        require_video_duration(src, seconds)
    pad = '' if strict else f'tpad=stop_mode=clone:stop_duration={seconds:.3f},'
    vf = f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},fps={fps},{pad}format=yuv420p"
    cmd = ["ffmpeg", "-y", "-i", str(src)]
    if audio:
        speed = speech / seconds if strict else 0
        audio_filter = f'atempo={speed:.6f},apad' if speed > 1 else 'apad'
        cmd += ["-i", str(audio), "-af", audio_filter]
    elif strict and subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries',
                                    'stream=index', '-of', 'csv=p=0', str(src)], capture_output=True, text=True, check=True).stdout.strip():
        cmd += ['-map', '0:v:0', '-map', '0:a:0', '-af', 'apad']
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


def concat(clips: list[Path], srt: Path | None, out: Path) -> Path:
    listfile = out.parent / "_clips.txt"
    listfile.write_text("".join(f"file '{c.resolve()}'\n" for c in clips), encoding="utf-8")
    cmd = ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(listfile)]
    if srt and srt.exists():
        cmd += ["-i", str(srt), "-map", "0", "-map", "1", "-c", "copy", "-c:s", "mov_text",
                "-metadata:s:s:0", "language=chi"]
    else:
        cmd += ["-c", "copy"]
    cmd.append(str(out))
    _run(cmd)
    listfile.unlink(missing_ok=True)
    return out


def has_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None

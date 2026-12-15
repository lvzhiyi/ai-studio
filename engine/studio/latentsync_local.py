"""本地 LatentSync 1.6 MLX。使用 lipsync-rs v0.1.3 准备底片，在独立 MLX 进程中渲染。"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

from . import avatar_local, config

INSTALL_DIR = config.ROOT / "models" / "latentsync-mlx"
_WEIGHTS = {
    "latentsync_unet_mlx.safetensors": 2536073768,
    "vae.safetensors": 167335279,
    "whisper_encoder.safetensors": 16423174,
}
_CACHE = ".latentsync-mlx.avatar"
_BATCH = 8
_FPS = avatar_local.BASE_VIDEO_FPS
_TIMEOUT = 85 * 60
# lipsync-rs avatar formatVersion=1。只拼接带时间轴的张量，静态遮罩和中性参考只保留一份。
_TEMPORAL = {
    "tracking.safetensors": ("m_bg_to_256", "m_bg_to_512", "bboxes"),
    "masks.safetensors": ("jaw_masks_256", "compact_masks_256"),
    "latents_512.safetensors": ("ref_latents_512", "masked_latents_512"),
}


def status() -> dict:
    root = INSTALL_DIR
    reason = None
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        reason = "本地 LatentSync MLX 需要 Apple Silicon Mac"
    elif not (root / "lipsync").is_file() or not os.access(root / "lipsync", os.X_OK) or not (root / "mlx.metallib").is_file():
        reason = "未安装本地 lipsync-rs 或缺少配套的 mlx.metallib"
    elif not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        reason = "缺少 ffmpeg 或 ffprobe"
    try:
        cached = all((root / name).stat().st_size == size for name, size in _WEIGHTS.items())
    except OSError:
        cached = False
    return {
        "available": reason is None,
        "cached": cached,
        "modelRepo": "mlpupil/latentsync-1.6-mlx",
        "reason": reason or (None if cached else "本地 LatentSync 1.6 MLX 权重不完整"),
    }


def _run(args: list, deadline: float, step: str) -> bytes:
    # 在 M5 24 GB 上，Winograd 卷积中间缓冲会让推理频繁换页。
    # 仅对子进程生效，保留当前引擎和 MuseTalk 的 MLX 配置。
    model_task = args[0] in (INSTALL_DIR / "lipsync", sys.executable)
    env = {**os.environ, "MLX_CONV_WINOGRAD": "0"} if model_task else None
    try:
        return subprocess.run(
            args, check=True, stdin=subprocess.DEVNULL, capture_output=True, env=env, cwd=config.ROOT,
            timeout=max(0, deadline - time.monotonic()),
        ).stdout
    except subprocess.TimeoutExpired as exc:
        raise ValueError(f"本地 LatentSync {step}超时，请缩短配音或底片后重试") from exc
    except subprocess.CalledProcessError as exc:
        raise ValueError(f"本地 LatentSync {step}失败（退出码 {exc.returncode}）") from exc
    except OSError as exc:
        raise ValueError(f"本地 LatentSync {step}失败，请检查本机程序及权限") from exc


def _merge(parts: list[Path], base: Path, dest: Path, count: int, deadline: float) -> None:
    from safetensors.numpy import load_file, save_file

    manifests = [json.loads((part / "manifest.json").read_text()) for part in parts]
    meta = manifests[0]
    sizes = [m["frameCount"] for m in manifests]
    if sum(sizes) != count or any(
        m["formatVersion"] != 1 or m["fps"] != _FPS or not m["hasLatents512"]
        or (m["width"], m["height"]) != (meta["width"], meta["height"])
        for m in manifests
    ):
        raise ValueError("LatentSync 底片缓存格式或帧数异常")
    dest.mkdir()
    for filename, keys in _TEMPORAL.items():
        chunks = [load_file(str(p / filename)) for p in parts]
        merged = dict(chunks[0])
        for key in keys:
            if any(chunk[key].shape[0] != size for chunk, size in zip(chunks, sizes)):
                raise ValueError("LatentSync 底片特征帧数异常")
            merged[key] = np.concatenate([chunk[key] for chunk in chunks], axis=0)
        save_file(merged, str(dest / filename))
        del chunks, merged
    # 使用整段原始 25 fps 底片，避免再压缩，也不在批次边界切断声音或扩散上下文。
    _run(["ffmpeg", "-v", "error", "-i", base, "-map", "0:v:0", "-c:v", "copy",
          dest / "source_frames.mov"], deadline, "合并底片")
    meta.update(name="avatar_base", frameCount=count)
    (dest / "manifest.json").write_text(json.dumps(meta))


def _probe(path: Path, deadline: float) -> dict:
    info = _run([
        "ffprobe", "-v", "error", "-show_entries",
        "stream=codec_type,width,height,nb_frames,avg_frame_rate,duration", "-of", "json", path,
    ], deadline, "读取媒体信息")
    return {s["codec_type"]: s for s in json.loads(info)["streams"]}


def _digest(base: Path) -> str:
    with base.open("rb") as stream:
        return "v1-512-" + hashlib.file_digest(stream, "sha256").hexdigest()


def invalidate(cache_dir: Path) -> None:
    shutil.rmtree(cache_dir / _CACHE, ignore_errors=True)


def _prepare(base: Path, cache_dir: Path, video: dict, deadline: float) -> Path:
    key = _digest(base)
    cache = cache_dir / _CACHE
    marker = cache / "source.sha256"
    if (marker.is_file() and marker.read_text() == key
            and all((cache / f).is_file() for f in (*_TEMPORAL, "manifest.json", "source_frames.mov"))):
        return cache
    count = int(video["nb_frames"])
    if not 1 <= count <= _FPS * avatar_local.MAX_BASE_VIDEO_SECONDS or video["avg_frame_rate"] != f"{_FPS}/1":
        raise ValueError("LatentSync 需要工作台转换的 25 fps 底片，请重新上传视频")
    with tempfile.TemporaryDirectory(dir=cache_dir) as tmp:
        stage = Path(tmp)
        # 逐批退出 CLI，释放 MLX 延迟求值时保留的 VAE 中间张量。
        parts = []
        clip = stage / "part.mp4"
        for start in range(0, count, _BATCH):
            frames = min(_BATCH, count - start)
            part = stage / f"{start}.avatar"
            _run([
                "ffmpeg", "-v", "error", "-y", "-ss", f"{start / _FPS:.2f}", "-i", base,
                "-frames:v", str(frames), "-an", "-c:v", "libx264", "-qp", "0",
                "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", clip,
            ], deadline, "读取底片")
            _run([
                INSTALL_DIR / "lipsync", "prepare", clip, "--out", part,
                "--only-512", "--no-deglare-glasses", "--vae", INSTALL_DIR / "vae.safetensors",
            ], deadline, f"预处理底片第 {start + 1} 至 {start + frames} 帧")
            parts.append(part)
        combined = stage / "combined.avatar"
        _merge(parts, base, combined, count, deadline)
        if not base.is_file() or _digest(base) != key:
            raise ValueError("预处理期间底片已更新，请重试")
        (combined / marker.name).write_text(key)
        invalidate(cache_dir)
        combined.replace(cache)
    return cache


def _validate_output(out: Path, audio: Path, source: dict, deadline: float) -> int:
    streams = _probe(out, deadline)
    video = streams.get("video", {})
    frames = int(video.get("nb_frames", 0))
    if (not frames or "audio" not in streams or video["avg_frame_rate"] != f"{_FPS}/1"
            or abs(frames / _FPS - float(streams["audio"]["duration"])) > 0.08
            or abs(frames / _FPS - float(_probe(audio, deadline)["audio"]["duration"])) > 0.08
            or any(video[k] != source[k] for k in ("width", "height"))):
        raise ValueError("LatentSync 输出尺寸、音轨或帧数异常，已保留原片")
    return frames


def render(base: Path, audio: Path, out: Path, *, cache_dir: Path) -> dict:
    ready = status()
    if not ready["available"] or not ready["cached"]:
        raise ValueError(ready["reason"])
    start = time.monotonic()
    deadline = start + _TIMEOUT
    if not avatar_local._GPU_LOCK.acquire(timeout=_TIMEOUT):
        raise ValueError("本地口型引擎繁忙，请稍后重试")
    try:
        video = _probe(base, deadline)["video"]
        avatar = _prepare(base, cache_dir, video, deadline)
        with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
            raw = Path(tmp) / "render.mp4"
            _run([sys.executable, "-m", "studio.latentsync_infer", avatar, audio, raw], deadline, "生成口型")
            frames = _validate_output(raw, audio, video, deadline)
            raw.replace(out)
    finally:
        avatar_local._GPU_LOCK.release()
    return {
        "asset": out.name, "hasVideo": True, "sourceKind": "video",
        "durationSec": round(frames / _FPS, 3), "frames": frames,
        "elapsedSec": round(time.monotonic() - start, 2),
    }

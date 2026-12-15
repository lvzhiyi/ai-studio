"""LatentSync 1.6 MLX 的独立低内存推理进程。

采样器与 lipsync-rs v0.1.3 的 DPM-Solver++ 2M 对齐。许可证见
third_party/lipsync-rs-LICENSE.md。声音、扩散和解码三阶段分别释放模型。
"""
from __future__ import annotations

import gc
import math
from pathlib import Path
import sys
import time

import cv2
import mlx.core as mx
import numpy as np
from safetensors.numpy import load_file

from .avatar_local import _start_ffmpeg_mux_pipe, pingpong_indices
from .latentsync_local import INSTALL_DIR
from .musetalk_mlx.models.vae import AutoencoderKL

_ALPHAS = np.cumprod(1.0 - np.linspace(math.sqrt(0.00085), math.sqrt(0.012), 1000) ** 2)
_N_STEPS = 10
_CHUNK = 12


def _sample(net, features, audio, noise, steps=_N_STEPS):
    """按时间窗口联合生成。正负条件依次求值，避免同时保留两份 3D U-Net 激活。"""
    n = len(audio)
    audio = mx.array(audio[None], dtype=mx.float16)
    silent = mx.zeros_like(audio)
    z = mx.broadcast_to(noise, (1, n, 64, 64, 4))
    cond = mx.array(features[None], dtype=mx.float16)
    cache = uncond_cache = prev = None
    last_lambda = 0.0
    stride = 1000 // steps
    for i in range(steps):
        t = 1 + stride * (steps - 1 - i)
        x = mx.concatenate((z, cond), axis=-1)
        reuse = i % 3 != 0
        eps, cache = net(x, t, audio, cache, reuse)
        mx.eval(eps)
        eps = eps.astype(mx.float32)
        if i < round(steps * 0.7):
            uncond, uncond_cache = net(x, t, silent, uncond_cache, reuse)
            mx.eval(uncond)
            eps = 2.5 * eps - 1.5 * uncond.astype(mx.float32)
        else:
            uncond_cache = None
        a, b = float(_ALPHAS[t]), float(_ALPHAS[max(0, t - stride)])
        z = z.astype(mx.float32)
        clean = (z - math.sqrt(1 - a) * eps) / math.sqrt(a)
        if i + 1 == steps:
            z = math.sqrt(b) * clean + math.sqrt(1 - b) * eps
        else:
            log_snr = 0.5 * math.log(a / (1 - a))
            h = 0.5 * math.log(b / (1 - b)) - log_snr
            estimate = clean
            if prev is not None:
                r = min(10.0, max(0.1, (log_snr - last_lambda) / h))
                estimate = clean + (0.5 / r) * (clean - prev)
            z = math.sqrt((1 - b) / (1 - a)) * z + math.sqrt(b) * (1 - math.exp(-h)) * estimate
            prev, last_lambda = clean, log_snr
        z = z.astype(mx.float16)
        mx.eval(z, clean)
    return np.array(z[0])


def _diffuse(avatar: Path, audio: np.ndarray, indices: list[int], staging: Path, chunk=_CHUNK):
    from .latentsync_unet import LatentSyncUNet

    fields = load_file(str(avatar / "latents_512.safetensors"))
    mx.random.seed(1247)
    noise = mx.random.normal((1, 1, 64, 64, 4)).astype(mx.float16)
    mx.eval(noise)
    net = LatentSyncUNet(INSTALL_DIR / "latentsync_unet_mlx.safetensors")
    for start in range(0, len(indices), chunk):
        part = staging / f"window_{start:05}.npy"
        subset = indices[start:start + chunk]
        inputs = np.concatenate([
            np.broadcast_to(fields["mask_latent_64"], (len(subset), 64, 64, 1)),
            fields["masked_latents_512"][subset],
            fields["ref_latents_512"][subset],
        ], axis=-1)
        result = _sample(net, inputs, audio[start:start + chunk], noise)
        if result.shape != (len(subset), 64, 64, 4) or not np.isfinite(result).all():
            raise ValueError("LatentSync 扩散结果非法")
        np.save(part, result, allow_pickle=False)
        print(f"frames {start + len(subset)}/{len(indices)}, peak MiB {mx.get_peak_memory() // 2**20}", flush=True)


def _face_to_frame(frame, rgb, mask, affine):
    """只对掩膜覆盖的脸部矩形做逆变换，保留原片其余像素。"""
    transform = cv2.invertAffineTransform(affine.reshape(2, 3))
    corners = np.array([[[0, 0], [512, 0], [0, 512], [512, 512]]], np.float32)
    bounds = cv2.transform(corners, transform)[0]
    left, top = np.maximum(0, np.floor(bounds.min(axis=0))).astype(int)
    right, bottom = np.minimum(frame.shape[1::-1], np.ceil(bounds.max(axis=0))).astype(int)
    if left >= right or top >= bottom:
        raise ValueError("LatentSync 人脸坐标超出底片")
    transform[:, 2] -= (left, top)
    size = (int(right - left), int(bottom - top))
    alpha = cv2.warpAffine(mask, transform, size)[..., None]
    face = cv2.warpAffine(rgb[:, :, ::-1], transform, size, flags=cv2.INTER_CUBIC)
    roi = frame[top:bottom, left:right]
    roi[:] = np.rint(roi * (1.0 - alpha) + face * alpha).astype(np.uint8)


def _decode(avatar: Path, wav: Path, out: Path, indices: list[int], staging: Path):
    vae = AutoencoderKL()
    vae.load_weights(str(INSTALL_DIR / "vae.safetensors"), strict=True)
    vae.eval()
    mx.eval(vae.parameters())
    affine = load_file(str(avatar / "tracking.safetensors"))["m_bg_to_512"]
    mask = load_file(str(avatar / "masks.safetensors"))["paste_mask_512"].astype(np.float32).clip(0, 1)
    cap = cv2.VideoCapture(str(avatar / "source_frames.mov"))
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    proc = _start_ffmpeg_mux_pipe(width, height, 25, wav, out, enhance=True)
    try:
        pos = next_frame = 0
        for part in sorted(staging.glob("window_*.npy")):
            for z in np.load(part, allow_pickle=False):
                index = indices[pos]
                if index != next_frame and not cap.set(cv2.CAP_PROP_POS_FRAMES, index):
                    raise ValueError("LatentSync 底片定位失败")
                ok, frame = cap.read()
                if not ok:
                    raise ValueError("LatentSync 底片读取失败")
                next_frame = index + 1
                decoded = vae.decode_nhwc(mx.array(z[None]) / vae.scaling_factor)
                rgb = np.array(mx.clip(decoded[0] * 127.5 + 127.5, 0, 255).astype(mx.uint8))
                _face_to_frame(frame, rgb, mask, affine[index])
                proc.stdin.write(frame.tobytes())
                pos += 1
            print(f"decode {pos}/{len(indices)}", flush=True)
        proc.stdin.close()
        if proc.wait() or pos != len(indices):
            raise ValueError("LatentSync 合成未完成")
    finally:
        cap.release()
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        if not proc.stdin.closed:
            proc.stdin.close()
        proc.stderr.close()


def main(avatar: Path, wav: Path, out: Path):
    from .latentsync_audio import encode_audio

    start = time.monotonic()
    mx.set_memory_limit(4480 * 2**20)
    mx.set_cache_limit(256 * 2**20)
    audio = encode_audio(wav, INSTALL_DIR / "whisper_encoder.safetensors")
    gc.collect()
    mx.clear_cache()
    count = len(load_file(str(avatar / "tracking.safetensors"))["bboxes"])
    cycle = pingpong_indices(count)
    indices = [cycle[i % len(cycle)] for i in range(len(audio))]
    _diffuse(avatar, audio, indices, out.parent)
    gc.collect()
    mx.clear_cache()
    _decode(avatar, wav, out, indices, out.parent)
    print(f"total {time.monotonic() - start:.2f}s", flush=True)


if __name__ == "__main__":
    main(*(Path(p) for p in sys.argv[1:]))

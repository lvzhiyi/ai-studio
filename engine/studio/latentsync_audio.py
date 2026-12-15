"""LatentSync 1.6 音频条件，复用本地 Whisper-tiny MLX 编码器。

预处理与窗口定义参考 lipsync-rs v0.1.3 (MIT)
https://github.com/tyrchen/lipsync-rs/tree/v0.1.3/crates/audio/src
"""

from __future__ import annotations

from pathlib import Path

import mlx.core as mx
import mlx.nn as nn
import numpy as np

from .musetalk_mlx.pipeline import load_audio_16k_mono
from .musetalk_mlx.whisper import log_mel
from .musetalk_mlx.whisper.whisper_encoder import WhisperEncoder


def _mel(pcm: np.ndarray) -> mx.array:
    """先按真实长度归一化频谱，再将 Mel 帧补零到 30 秒。"""
    if len(pcm) == log_mel.N_SAMPLES:
        return log_mel.log_mel_spectrogram(mx.array(pcm)).astype(mx.float16)

    n_frames = len(pcm) // log_mel.HOP
    n_fft = log_mel.N_FFT
    audio = log_mel._reflect_pad(mx.array(pcm), n_fft // 2)
    indices = mx.arange(n_frames)[:, None] * log_mel.HOP + mx.arange(n_fft)[None, :]
    spectrum = mx.fft.rfft(audio[indices] * log_mel._hann(n_fft), n=n_fft, axis=-1)
    power = spectrum.real**2 + spectrum.imag**2
    log = mx.log10(mx.maximum(power @ log_mel._mel_filters(), 1e-10))
    normalized = (mx.maximum(log, log.max() - 8.0) + 4.0) / 4.0
    zeros = mx.zeros((log_mel.N_FRAMES - n_frames, log_mel.N_MELS), dtype=normalized.dtype)
    return mx.concatenate([normalized, zeros], axis=0).T[None].astype(mx.float16)


def encode_audio(wav: Path, weights: Path) -> np.ndarray:
    """返回 25 fps 的音频条件，形状为 (帧数, 50, 384)，类型为 float16。"""
    pcm = load_audio_16k_mono(wav)
    frames = len(pcm) * 25 // log_mel.SAMPLE_RATE
    if frames == 0:
        raise ValueError("LatentSync 音频不足一帧（40 毫秒）")

    encoder = WhisperEncoder()
    if weights.is_dir():
        weights = weights / "whisper_encoder.safetensors"
    encoder.load_weights(str(weights), strict=True)
    # LatentSync 使用最后一层的原始输出，只在当前实例上跳过末尾归一化。
    encoder.layer_norm = nn.Identity()
    encoder.eval()

    # Whisper 每秒产生 50 个时间步，每段落到 CPU 后再编码下一段。
    steps = len(pcm) * 50 // log_mel.SAMPLE_RATE
    features = np.empty((steps, 5, 384), dtype=np.float16)
    for start in range(0, len(pcm), log_mel.N_SAMPLES):
        offset = start * 50 // log_mel.SAMPLE_RATE
        if offset == steps:
            break  # 末尾不足一个时间步
        chunk = pcm[start : start + log_mel.N_SAMPLES]
        size = len(chunk) * 50 // log_mel.SAMPLE_RATE
        features[offset : offset + size] = np.asarray(encoder(_mel(chunk))[0, :size])

    # 全片统一取窗，使 30 秒分段交界处也能使用相邻段特征。片首尾重复边界值。
    indices = 2 * np.arange(frames)[:, None] + np.arange(-4, 6)[None, :]
    return features[np.clip(indices, 0, steps - 1)].reshape(frames, 50, 384)

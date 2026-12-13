"""Torch-free MLX log-mel spectrogram matching HF WhisperFeatureExtractor."""

from __future__ import annotations

import mlx.core as mx
import numpy as np

N_FFT = 400
HOP = 160
N_MELS = 80
SAMPLE_RATE = 16000
CHUNK = 30
N_SAMPLES = SAMPLE_RATE * CHUNK  # 480000
N_FRAMES = N_SAMPLES // HOP  # 3000

_MEL: mx.array | None = None


def _slaney_mel_filter_bank_np() -> np.ndarray:
    """Pure NumPy fallback matching Slaney-norm 80-bin mel filterbank (201, 80)."""
    def hz_to_mel(hz: np.ndarray | float) -> np.ndarray | float:
        f_sp = 200.0 / 3.0
        min_log_hz = 1000.0
        min_log_mel = min_log_hz / f_sp
        logstep = np.log(6.4) / 27.0
        if np.ndim(hz) == 0:
            if float(hz) >= min_log_hz:
                return min_log_mel + np.log(float(hz) / min_log_hz) / logstep
            return float(hz) / f_sp
        hz_arr = np.asarray(hz, dtype=np.float64)
        out = hz_arr / f_sp
        high = hz_arr >= min_log_hz
        out[high] = min_log_mel + np.log(hz_arr[high] / min_log_hz) / logstep
        return out

    def mel_to_hz(mel: np.ndarray) -> np.ndarray:
        f_sp = 200.0 / 3.0
        min_log_hz = 1000.0
        min_log_mel = min_log_hz / f_sp
        logstep = np.log(6.4) / 27.0
        out = f_sp * mel
        high = mel >= min_log_mel
        out[high] = min_log_hz * np.exp(logstep * (mel[high] - min_log_mel))
        return out

    fft_freqs = np.linspace(0.0, SAMPLE_RATE / 2.0, N_FFT // 2 + 1, dtype=np.float64)
    mel_pts = np.linspace(hz_to_mel(0.0), hz_to_mel(8000.0), N_MELS + 2, dtype=np.float64)
    hz_pts = mel_to_hz(mel_pts)
    f_diff = np.diff(hz_pts)
    slopes = hz_pts[np.newaxis, :] - fft_freqs[:, np.newaxis]
    down = -slopes[:, :-2] / f_diff[:-1]
    up = slopes[:, 2:] / f_diff[1:]
    fb = np.maximum(0.0, np.minimum(down, up))
    enorm = 2.0 / (hz_pts[2 : N_MELS + 2] - hz_pts[:N_MELS])
    fb *= enorm[np.newaxis, :]
    return fb.astype(np.float32)


def _mel_filters() -> mx.array:
    global _MEL
    if _MEL is None:
        try:
            from transformers.audio_utils import mel_filter_bank

            fb = mel_filter_bank(
                N_FFT // 2 + 1,
                N_MELS,
                0.0,
                8000.0,
                SAMPLE_RATE,
                norm="slaney",
                mel_scale="slaney",
            ).astype(np.float32)
        except Exception:
            fb = _slaney_mel_filter_bank_np()
        _MEL = mx.array(fb)
    return _MEL


def _hann(n: int) -> mx.array:
    k = mx.arange(n, dtype=mx.float32)
    return 0.5 - 0.5 * mx.cos(2.0 * mx.pi * k / n)


def pad_or_trim(audio: mx.array, length: int = N_SAMPLES) -> mx.array:
    n = audio.shape[-1]
    if n > length:
        return audio[..., :length]
    if n < length:
        return mx.concatenate(
            [audio, mx.zeros((length - n,), dtype=audio.dtype)], axis=-1
        )
    return audio


def _reflect_pad(x: mx.array, pad: int) -> mx.array:
    left = x[1 : pad + 1][::-1]
    right = x[-pad - 1 : -1][::-1]
    return mx.concatenate([left, x, right], axis=0)


def log_mel_spectrogram(audio: mx.array) -> mx.array:
    """1-D mx.array @ 16 kHz -> (1, 80, 3000) log-mel matching HF Whisper."""
    audio = pad_or_trim(audio.astype(mx.float32))
    x = _reflect_pad(audio, N_FFT // 2)
    n_frames = 1 + (x.shape[0] - N_FFT) // HOP
    idx = mx.arange(N_FFT)[None, :] + (mx.arange(n_frames)[:, None] * HOP)
    frames = x[idx] * _hann(N_FFT)[None, :]

    spec = mx.fft.rfft(frames, n=N_FFT, axis=-1)
    power = (spec.real**2 + spec.imag**2)[:-1]

    mel = power @ _mel_filters()
    log = mx.log10(mx.maximum(mel, 1e-10))
    log = mx.maximum(log, log.max() - 8.0)
    log = (log + 4.0) / 4.0
    return log.T[None]

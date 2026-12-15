"""本地口型引擎共用配音处理。只产生临时驱动音频，源录音始终保留。"""
from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np


@dataclass(frozen=True)
class LocalAvatarOptions:
    enhance: bool = True
    shorten_pauses: bool = True
    tempo: float = 1.0

    @classmethod
    def parse(cls, value: object) -> LocalAvatarOptions:
        if value is None:
            # 旧版客户端没有后期处理选项，沿用原声及原版画面。
            return cls(False, False, 1.0)
        if not isinstance(value, dict):
            raise ValueError("本地数字分身设置应为对象")
        enhance = value.get("enhance", True)
        shorten = value.get("shortenPauses", True)
        tempo = value.get("tempo", 1.0)
        if not isinstance(enhance, bool) or not isinstance(shorten, bool):
            raise ValueError("口型增强和缩短停顿应为布尔值")
        if type(tempo) not in (int, float) or not 0.9 <= tempo <= 1.25:
            raise ValueError("配音后期变速应为 0.9 到 1.25 之间的数字")
        return cls(enhance, shorten, float(tempo))


def quiet_intervals(audio: np.ndarray, rate: int) -> list[tuple[int, int]]:
    """以 10 ms 为单位检测持续安静处。返回采样点区间，忽略短促闭塞音。"""
    hop = rate // 100
    count = len(audio) // hop
    if count < 15:
        return []
    blocks = audio[:count * hop].reshape(count, hop)
    rms = np.sqrt(np.mean(blocks * blocks, axis=1))
    # 轻声录音降低阈值，避免剪掉低音量的字尾。高噪声时宁可保留气口。
    threshold = min(0.01, max(0.0001, float(np.percentile(rms, 95)) * 0.075))
    edges = np.diff(np.r_[0, (rms < threshold).astype(np.int8), 0])
    return [
        (int(i) * hop, len(audio) if j == count else int(j) * hop)
        for i, j in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1))
        if j - i >= (8 if i == 0 or j == count else 15)
    ]


def compact_pauses(audio: np.ndarray, rate: int) -> np.ndarray:
    """仅删除安静段的中间部分，保留首尾辅音、自然换气及长句边界。"""
    pieces = []
    start = 0
    fade = round(rate * 0.007)
    ramp = np.linspace(0, 1, fade, dtype=np.float32)
    for left, right in quiet_intervals(audio, rate):
        if left == 0 and right == len(audio):
            return audio
        seconds = (right - left) / rate
        # 长句之间比短停顿多保留 100 ms。首尾少量留白便于剪辑。
        keep = 0.28 if seconds >= 0.50 else 0.18
        if left == 0 or right == len(audio):
            keep = 0.12
        remove = right - left - round(keep * rate)
        if remove < 0.05 * rate:
            continue
        mid = (left + right - remove - fade) // 2
        resume = mid + remove
        pieces.append(audio[start:mid])
        pieces.append(audio[mid:mid + fade] * (1 - ramp) + audio[resume:resume + fade] * ramp)
        start = resume + fade
    if not pieces:
        return audio
    pieces.append(audio[start:])
    return np.concatenate(pieces)


def prepare_audio(source: Path, temp_dir: Path, options: LocalAvatarOptions) -> Path:
    """变速仅作用于原始配音的一份副本。口型驱动和封装共用同一份结果。"""
    if not options.shorten_pauses and options.tempo == 1:
        return source
    rate = 48000
    raw = subprocess.run([
        "ffmpeg", "-v", "error", "-i", str(source), "-vn", "-ac", "1", "-ar", str(rate),
        "-f", "f32le", "pipe:1",
    ], check=True, capture_output=True).stdout
    samples = np.frombuffer(raw, dtype="<f4")
    if not len(samples):
        raise ValueError("无法读取配音")
    compact = compact_pauses(samples, rate) if options.shorten_pauses else samples
    if compact is samples and options.tempo == 1:
        return source
    target = temp_dir / "drive.wav"
    tempo = ["-af", f"atempo={options.tempo:.6f}"] if options.tempo != 1 else []
    subprocess.run([
        "ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(rate), "-ac", "1", "-i", "pipe:0",
        *tempo, "-c:a", "pcm_s16le", str(target),
    ], input=compact.tobytes(), check=True, capture_output=True)
    return target


def mouth_activity(audio_16k: np.ndarray, n_frames: int, fps: int) -> np.ndarray:
    """停顿中央回到底片嘴形，发声前预留张嘴时间，短促的辅音保持模型驱动。"""
    weights = np.ones(n_frames, dtype=np.float32)
    for left, right in quiet_intervals(audio_16k, 16000):
        i = (left * fps) // 16000
        j = min(n_frames, (right * fps + 15999) // 16000)
        times = (np.arange(i, j) + 0.5) / fps
        elapsed = times - left / 16000
        remaining = right / 16000 - times
        close = np.clip(elapsed / 0.08, 0, 1) if left else 1.0
        reopen = np.clip(remaining / 0.09, 0, 1) if right < len(audio_16k) else 1.0
        t = np.minimum(close, reopen)
        weights[i:j] = 1 - t * t * (3 - 2 * t)
    return weights

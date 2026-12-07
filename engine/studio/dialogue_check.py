"""视频生成提示词兜底净化与成片台词语音活动检测。"""
from __future__ import annotations

import re
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np

_BACKGROUND_SECTION = re.compile(
    r"【人物背景[^】]*】\n.*?(?=\n【|\Z)",
    re.DOTALL,
)
_FRAME_MS = 30
_STEP_MS = 10


def sanitize_video_prompt(prompt: str, background: str = "") -> str:
    """兜底剥离不应由视频模型朗读的人物背景段落。"""
    cleaned = _BACKGROUND_SECTION.sub("", prompt or "")
    bg = (background or "").strip()
    if bg:
        cleaned = cleaned.replace(bg, "")
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    return cleaned


def estimate_speech_sec(line: str, lang: str = "zh") -> float:
    if lang == "en":
        return len(re.findall(r"[A-Za-z0-9']+", line)) / 2.4
    return len(re.findall(r"[\u4e00-\u9fffA-Za-z0-9]", line)) / 3.8


def check_clip_dialogue(wav_path: Path, line: str, lang: str = "zh") -> dict:
    """分析 24kHz/任意单双声道 PCM WAV 的人声频段活跃时长，校验是否漏说或多说非台词语句。"""
    with wave.open(str(wav_path), "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        sw = w.getsampwidth()
        raw = w.readframes(w.getnframes())

    if sw != 2 or sr <= 0 or not raw:
        active_sec = 0.0
    else:
        pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32)
        if ch > 1:
            pcm = pcm.reshape(-1, ch).mean(axis=1)
        pcm = pcm / 32768.0
        win = max(1, int(sr * _FRAME_MS / 1000))
        step = max(1, int(sr * _STEP_MS / 1000))
        if len(pcm) < win:
            active_sec = 0.0
        else:
            freqs = np.fft.rfftfreq(win, 1.0 / sr)
            band = (freqs >= 300.0) & (freqs <= 3400.0)
            hann = np.hanning(win).astype(np.float32)
            energies: list[float] = []
            for start in range(0, len(pcm) - win + 1, step):
                seg = pcm[start : start + win] * hann
                spec = np.abs(np.fft.rfft(seg))
                band_energy = float(np.sqrt(np.mean(spec[band] ** 2))) / win
                energies.append(band_energy)
            arr = np.asarray(energies, dtype=np.float32)
            noise_floor = float(np.percentile(arr, 15))
            threshold = max(0.0025, noise_floor * 3.0)
            active_frames = int(np.sum(arr >= threshold))
            active_sec = active_frames * (_STEP_MS / 1000.0)

    clean_line = (line or "").strip()
    if not clean_line:
        if active_sec >= 1.2:
            return {
                "status": "warn",
                "reason": "unexpected_speech_in_silent_shot",
                "expected_sec": 0.0,
                "active_sec": round(active_sec, 2),
            }
        return {"status": "ok", "expected_sec": 0.0, "active_sec": round(active_sec, 2)}

    expected = estimate_speech_sec(clean_line, lang)
    if active_sec < 0.25:
        return {
            "status": "warn",
            "reason": "speech_missing",
            "expected_sec": round(expected, 2),
            "active_sec": round(active_sec, 2),
        }
    if active_sec > max(expected * 2.0 + 1.5, expected + 3.2):
        return {
            "status": "warn",
            "reason": "speech_too_long",
            "expected_sec": round(expected, 2),
            "active_sec": round(active_sec, 2),
        }
    return {"status": "ok", "expected_sec": round(expected, 2), "active_sec": round(active_sec, 2)}


def check_media_dialogue(media_path: Path, line: str, lang: str = "zh") -> dict:
    """从 MP4 或音频提取 24kHz 单声道 WAV 后执行台词语音活动检测。"""
    if media_path.suffix.lower() == ".wav":
        return check_clip_dialogue(media_path, line, lang)

    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", str(media_path)],
        capture_output=True,
        text=True,
    )
    if probe.returncode != 0 or not probe.stdout.strip():
        clean_line = (line or "").strip()
        if clean_line:
            return {
                "status": "warn",
                "reason": "speech_missing",
                "expected_sec": round(estimate_speech_sec(clean_line, lang), 2),
                "active_sec": 0.0,
            }
        return {"status": "ok", "expected_sec": 0.0, "active_sec": 0.0}

    with tempfile.TemporaryDirectory(dir=media_path.parent) as tmp:
        wav = Path(tmp) / "dialogue_check.wav"
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", str(media_path), "-vn", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(wav)],
            capture_output=True,
            text=True,
        )
        if r.returncode != 0 or not wav.is_file():
            raise RuntimeError(f"提取音轨失败：{r.stderr[-400:]}")
        return check_clip_dialogue(wav, line, lang)

"""口播工坊的分句配音和段内时钟。字幕、画面和音效共用同一组时间点。"""
from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Callable

import numpy as np
import soundfile as sf

from . import subtitle

_AUDIBLE = 80 / 32768  # 与云端 PCM16 分句的低电平门限相同


def is_english(text: str) -> bool:
    """按讲解短句判定，中文里的英文缩写和产品名不会切换朗读语言。"""
    return bool(re.search(r"[A-Za-z]", text) and not re.search(r"[\u3400-\u9fff]", text))


def native_captions(lines: list[tuple[float, float, str]]) -> list[tuple[float, float, str]]:
    """原声镜头未提供双语行时，画面和 SRT 按相同的词界拆分。"""
    result = []
    for line in lines:
        english = is_english(line[2])
        result.extend(subtitle.build_cues([line], max_chars=36 if english else 24, language="en" if english else "zh"))
    return result


TONE_HINTS = {
    "question": "像在和身边的人聊天，带着好奇提问，尾音微扬。",
    "explain": "自然地给身边的人解释，语气放松，句尾收住。",
    "action": "边操作边讲，动作词清晰利落，给对方跟上的时间。",
    "reaction": "像刚看到结果，短促、自然地回应，不夸张。",
    "emphasis": "稍微放慢，清楚地强调关键结论。",
    "closing": "自然总结，语气平实，句尾放松下落。",
}


def validate_beats(value: object) -> list[dict]:
    if value is None:
        return []
    if not isinstance(value, list) or not 1 <= len(value) <= 8:
        raise ValueError("每段配音需要 1–8 条讲解短句")
    beats = []
    for item in value:
        if not isinstance(item, dict) or not isinstance(item.get("text"), str) or not item["text"].strip():
            raise ValueError("讲解短句不能为空")
        pause = item.get("pauseAfterMs")
        tone = item.get("tone")
        if type(pause) is not int or not 0 <= pause <= 3000:
            raise ValueError("讲解短句停顿须为 0–3000 毫秒的整数")
        if not isinstance(tone, str) or tone not in TONE_HINTS:
            raise ValueError("讲解短句语气无效")
        beats.append({"text": item["text"].strip(), "pauseAfterMs": pause, "tone": tone})
    return beats


def synthesize_beats(
    beats: list[dict],
    out_wav: Path,
    say: Callable[[str, Path, str], None],
) -> list[dict]:
    """按实际采样数定位，包含最后一句的看结果时间。全段拼好后才做一次响度处理。"""
    pieces = []
    cues = []
    cursor = 0
    rate = None
    for i, beat in enumerate(beats):
        wav = out_wav.parent / f"beat_{i}.wav"
        say(beat["text"], wav, TONE_HINTS[beat["tone"]])
        audio, sr = sf.read(wav, dtype="float32", always_2d=True)
        if rate is not None and rate != sr:
            raise ValueError("讲解短句的采样率不一致")
        if not len(audio) or not np.isfinite(audio).all():
            raise ValueError("讲解短句音频无效")
        rate = sr
        # 和云端配音保持一致，只去合成器额外的头尾低电平，保留 30 ms 边缘和所有句中停顿。
        mono = audio.mean(axis=1)
        active = np.flatnonzero(np.abs(mono) >= _AUDIBLE)
        if not active.size:
            raise ValueError("讲解短句音频全程静音，请检查音色")
        pad = round(rate * 0.03)
        speech = mono[max(0, active[0] - pad):active[-1] + 1 + pad]
        pieces.append(speech)
        cues.append({
            "text": beat["text"],
            "tone": beat["tone"],
            "startSec": round(cursor / rate, 6),
            "endSec": round((cursor + len(speech)) / rate, 6),
        })
        gap = round(rate * beat["pauseAfterMs"] / 1000)
        pieces.append(np.zeros(gap, dtype=np.float32))
        cursor += len(speech) + gap
    sf.write(out_wav, np.concatenate(pieces), rate, subtype="PCM_16")
    return cues


def voice_bounds(wav: Path) -> tuple[float, float]:
    """返回原配音总时长和最后一个有效发声点，只允许在末尾静音区补视频帧。"""
    if not wav.is_file() or wav.is_symlink():
        raise ValueError("找不到讲解原配音，请重新配音后生成数字分身")
    with sf.SoundFile(wav) as audio:
        end = audio.frames
        while end:
            start = max(0, end - audio.samplerate)
            audio.seek(start)
            block = audio.read(end - start, dtype="float32", always_2d=True)
            active = np.flatnonzero((np.abs(block) >= _AUDIBLE).any(axis=1))
            if active.size:
                speech_end = start + int(active[-1]) + 1
                return audio.frames / audio.samplerate, speech_end / audio.samplerate
            end = start
    raise ValueError("讲解原配音全程静音，请重新合成声音")


def pad_to_video_frame(wav: Path, fps: int) -> float:
    """只在导出副本末尾补静音，避免每个音频片段上轨时各自截掉不足一帧的尾巴。"""
    audio = sf.info(wav)
    samples, remainder = divmod(audio.samplerate, fps)
    if remainder:
        raise ValueError("导出音频采样率无法与画面帧率对齐")
    # 合成画面最短半秒，44100 Hz / 30 fps = 每帧 1470 个采样点。
    frames = max(math.ceil(fps / 2), math.ceil(audio.frames / samples))
    pad = frames * samples - audio.frames
    if pad:
        # FFmpeg 的 WAV 头包含 LIST 信息，libsndfile 不支持直接追加。
        pcm, rate = sf.read(wav, dtype="int16", always_2d=True)
        sf.write(wav, np.pad(pcm, ((0, pad), (0, 0))), rate, subtype="PCM_16")
    return frames / fps


def segment_cues(value: object, duration: float) -> list[dict]:
    """仅消费完整、单调的时间轴。旧音频或不匹配的数据回退到原来的整段字幕。"""
    if not isinstance(value, list) or not 1 <= len(value) <= 8:
        return []
    cues = []
    last = 0.0
    for item in value:
        if not isinstance(item, dict) or not isinstance(item.get("text"), str) or not item["text"].strip():
            return []
        start, end = item.get("startSec"), item.get("endSec")
        if any(type(t) not in (int, float) or not math.isfinite(t) for t in (start, end)):
            return []
        # AAC 封装或视频末帧量化可能带来少许偏差，字幕不能越过段尾。
        if not last <= start < end <= duration + 0.1 or start >= duration:
            return []
        last = min(end, duration)
        cues.append({"text": item["text"].strip(), "startSec": start, "endSec": last, "tone": item.get("tone")})
    return cues

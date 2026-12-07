"""音色统一（Voice Conversion）：把音画一体直出的人声转换为角色绑定的稳定声线，同时保持原口型时间轴不变。"""
from __future__ import annotations

import hashlib
import shutil
import subprocess
import tempfile
import time
import wave
from pathlib import Path

from . import remote_media
from .artifacts import artifact_path
from .config import ROOT

_REF_TEXT_ZH = "今天天气真不错，阳光照在窗边很舒服。我刚泡了一杯热茶，准备慢慢记录一下今天的日常片段。"
_REF_TEXT_EN = "The morning light feels so warm by the window today. I just made a cup of tea and started recording a few quiet moments from my day."
_PEAK_SILENCE_THRESHOLD = 80


class SeedVcLocal:
    """独立目录子进程调用本地 Seed-VC（~/ai-engines/seed-vc）。"""

    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.dir = Path(cfg.get("engine_dir", "~/ai-engines/seed-vc")).expanduser()
        self.label = "本地 · Seed-VC"

    def available(self) -> bool:
        return (self.dir / "inference.py").is_file() and bool(shutil.which("uv"))

    def convert(self, source: Path, target: Path, out: Path) -> dict:
        steps = int(self.cfg.get("diffusion_steps", 25))
        timeout = int(self.cfg.get("timeout_sec", 300))
        started = time.monotonic()
        with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
            cmd = [
                "uv", "run", "--project", str(self.dir), "python", "inference.py",
                "--source", str(source),
                "--target", str(target),
                "--output", tmp,
                "--diffusion-steps", str(steps),
                "--length-adjust", "1.0",
                "--fp16", "True",
            ]
            r = subprocess.run(cmd, cwd=self.dir, capture_output=True, text=True, timeout=timeout)
            if r.returncode != 0:
                raise RuntimeError(f"Seed-VC 失败（退出码 {r.returncode}）：{r.stderr[-600:]}")
            wavs = sorted(Path(tmp).glob("*.wav"))
            if not wavs:
                raise RuntimeError("Seed-VC 未生成输出音频")
            with artifact_path(out) as temp:
                shutil.move(str(wavs[0]), temp)
        return {"sec": round(time.monotonic() - started, 1)}


def make_engine(cfg: dict):
    """按配置和授权状态选择音色转换引擎；未启用或不可用时返回 None。"""
    vcfg = cfg.get("vc", {})
    if not vcfg.get("enabled", True):
        return None
    mode = str(vcfg.get("engine", "auto")).strip().lower()
    if mode == "remote":
        return remote_media.RemoteVoiceConvert(vcfg) if remote_media.enabled("video") else None
    if mode == "seed_vc":
        eng = SeedVcLocal(vcfg)
        return eng if eng.available() else None
    if remote_media.enabled("video"):
        return remote_media.RemoteVoiceConvert(vcfg)
    eng = SeedVcLocal(vcfg)
    return eng if eng.available() else None


def _normalize_wav(src: Path, dst: Path, sample_rate: int = 24000) -> Path:
    r = subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", str(src), "-vn", "-ac", "1", "-ar", str(sample_rate), "-c:a", "pcm_s16le", str(dst)],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0 or not dst.is_file():
        raise RuntimeError(f"音频标准化失败：{r.stderr[-600:]}")
    return dst


def resolve_reference(shot: dict, sb: dict, cfg: dict) -> tuple[Path, str] | None:
    """获取或生成并缓存当前角色音色对应的 24kHz 单声道参考干声。"""
    from .tts import Voice

    tts_cfg = cfg.get("tts", {})
    voice = (
        shot.get("voice")
        or sb.get("defaults", {}).get("voice")
        or ""
    ).strip()

    rel = (shot.get("voice_ref") or sb.get("defaults", {}).get("voice_ref") or "").strip()
    if rel:
        output_root = (ROOT / "output").resolve()
        src_ref = (ROOT / rel).resolve()
        if not src_ref.is_relative_to(output_root) or not src_ref.is_file():
            raise ValueError(f"找不到音色参考音频：{rel}")
        digest = hashlib.sha256(src_ref.read_bytes()).hexdigest()[:16]
        cache_path = ROOT / "output" / "_voice_refs" / f"ref-{digest}.wav"
        label = voice or "clone"
        if cache_path.is_file() and cache_path.stat().st_size > 44:
            return cache_path, label
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache_path.parent) as tmp:
            norm_wav = Path(tmp) / "norm.wav"
            _normalize_wav(src_ref, norm_wav, sample_rate=24000)
            with artifact_path(cache_path) as temp:
                shutil.copyfile(norm_wav, temp)
        return cache_path, label

    if not voice:
        return None

    lang = sb.get("defaults", {}).get("language", "zh")
    emotion = (shot.get("emotion") or "").strip()
    key = hashlib.sha256(f"{tts_cfg.get('model', '')}|{lang}|{voice}|{emotion}".encode("utf-8")).hexdigest()[:16]
    cache_path = ROOT / "output" / "_voice_refs" / f"{key}.wav"
    if cache_path.is_file() and cache_path.stat().st_size > 44:
        return cache_path, voice

    cache_path.parent.mkdir(parents=True, exist_ok=True)
    ref_text = _REF_TEXT_EN if lang == "en" else _REF_TEXT_ZH
    lang_code = "english" if lang == "en" else "chinese"
    with tempfile.TemporaryDirectory(dir=cache_path.parent) as tmp:
        raw_wav = Path(tmp) / "raw.wav"
        norm_wav = Path(tmp) / "norm.wav"
        Voice(tts_cfg).say(ref_text, raw_wav, voice=voice, instruct=emotion or None, lang_code=lang_code)
        _normalize_wav(raw_wav, norm_wav, sample_rate=24000)
        with artifact_path(cache_path) as temp:
            shutil.copyfile(norm_wav, temp)
    return cache_path, voice


def _extract_audio_wav(clip: Path, dst: Path) -> bool:
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", str(clip)],
        capture_output=True,
        text=True,
    )
    if probe.returncode != 0 or not probe.stdout.strip():
        return False
    _normalize_wav(clip, dst, sample_rate=24000)
    with wave.open(str(dst), "rb") as w:
        frames = w.readframes(w.getnframes())
    if not frames:
        return False
    samples = memoryview(frames).cast("h")
    peak = max(abs(min(samples)), abs(max(samples)))
    return peak >= _PEAK_SILENCE_THRESHOLD


def _probe_video_duration(clip: Path) -> float:
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "csv=p=0", str(clip)],
        capture_output=True,
        text=True,
    )
    if probe.returncode != 0 or not probe.stdout.strip():
        raise RuntimeError("无法读取视频时长")
    return float(probe.stdout.strip())


def _mux_converted_audio(clip: Path, converted_wav: Path, orig_dur: float) -> None:
    with artifact_path(clip) as temp:
        r = subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y", "-i", str(clip), "-i", str(converted_wav),
                "-map", "0:v:0", "-map", "1:a:0",
                "-af", f"apad=whole_dur={orig_dur:.6f},alimiter=limit=0.95",
                "-t", f"{orig_dur:.6f}",
                "-c:v", "copy", "-c:a", "aac", "-ar", "44100", "-ac", "2", str(temp),
            ],
            capture_output=True,
            text=True,
        )
        if r.returncode != 0:
            raise RuntimeError(f"回封转换音轨失败：{r.stderr[-600:]}")


def unify_clip_voice(clip: Path, shot: dict, sb: dict, cfg: dict, *, overwrite_backup: bool = False) -> dict:
    """将已有台词视频片段的人声转换为角色绑定音色，保留原视频流与时间轴。"""
    if not (shot.get("line") or "").strip():
        return {"status": "skipped", "reason": "no_line"}
    engine = make_engine(cfg)
    if engine is None:
        return {"status": "skipped", "reason": "no_engine"}

    with tempfile.TemporaryDirectory(dir=clip.parent) as tmp:
        tmp_dir = Path(tmp)
        src_wav = tmp_dir / "source.wav"
        dst_wav = tmp_dir / "converted.wav"
        if not _extract_audio_wav(clip, src_wav):
            return {"status": "skipped", "reason": "no_audible_audio"}
        ref = resolve_reference(shot, sb, cfg)
        if ref is None:
            return {"status": "skipped", "reason": "no_voice"}
        ref_wav, voice_label = ref
        orig_backup = clip.with_suffix(".orig.wav")
        if overwrite_backup or not orig_backup.is_file():
            shutil.copyfile(src_wav, orig_backup)
        res = engine.convert(src_wav, ref_wav, dst_wav)
        orig_dur = _probe_video_duration(clip)
        _mux_converted_audio(clip, dst_wav, orig_dur)
    return {"status": "ok", "engine": engine.label, "voice": voice_label, "sec": res["sec"]}

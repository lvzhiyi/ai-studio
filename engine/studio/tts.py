"""本地配音：Qwen3-TTS（mlx-audio，跑在 Apple Silicon 上）。

支持 CustomVoice（9 个内置音色）、Base（参考音频克隆）和 VoiceDesign（文本描述捏音色）。
"""
from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path

DEFAULT_CUSTOM_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-bf16"
DEFAULT_CLONE_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16"
DEFAULT_DESIGN_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-bf16"

BUILTIN_VOICES: tuple[dict[str, str], ...] = (
    {"id": "Vivian", "label": "明亮微锐女声（中文）", "lang": "zh"},
    {"id": "Serena", "label": "温柔女声（中文）", "lang": "zh"},
    {"id": "Uncle_Fu", "label": "沉稳低沉男声 / 旁白（中文）", "lang": "zh"},
    {"id": "Dylan", "label": "清爽北京男声（北京话）", "lang": "zh"},
    {"id": "Eric", "label": "活泼成都男声（四川话）", "lang": "zh"},
    {"id": "Ryan", "label": "节奏感男声（英文）", "lang": "en"},
    {"id": "Aiden", "label": "阳光美式男声（英文）", "lang": "en"},
    {"id": "Ono_Anna", "label": "轻快俏皮女声（日文）", "lang": "ja"},
    {"id": "Sohee", "label": "温暖情感女声（韩文）", "lang": "ko"},
)
BUILTIN_VOICE_IDS: tuple[str, ...] = tuple(item["id"] for item in BUILTIN_VOICES)


def _run_generate(out_path: Path, text: str, **gen_kwargs) -> Path:
    from mlx_audio.tts.generate import generate_audio  # 延迟导入：check 等命令不需要加载

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        cwd = os.getcwd()
        os.chdir(tmp)  # generate_audio 把文件写到当前目录
        try:
            from .prompt_trace import record
            for key, value in [('音色要求', gen_kwargs.get('instruct')), ('声音参考文本', gen_kwargs.get('ref_text')), ('配音台词', text)]:
                record(key, gen_kwargs.get('model'), value)
            generate_audio(
                text=text,
                file_prefix="line",
                audio_format="wav",
                join_audio=True,
                verbose=False,
                **gen_kwargs,
            )
        finally:
            os.chdir(cwd)

        wavs = sorted(Path(tmp).glob("*.wav"))
        if not wavs:
            raise RuntimeError(f"配音没有生成文件：{text}")
        if len(wavs) == 1:
            shutil.move(str(wavs[0]), out_path)
        else:
            _concat(wavs, out_path)
    return out_path


class Voice:
    def __init__(self, cfg: dict):
        self.cfg = cfg

    def say(
        self,
        text: str,
        out_path: Path,
        voice: str | None = None,
        instruct: str | None = None,
        lang_code: str | None = None,
        ref_audio: str | Path | None = None,
        ref_text: str | None = None,
    ) -> Path:
        """把一句台词合成为 wav；传入 ref_audio 时自动走 Base 克隆模型。"""
        resolved_lang = lang_code or self.cfg.get("lang_code", "chinese")
        if ref_audio is not None:
            ref_path = Path(ref_audio)
            if not ref_path.is_file():
                raise FileNotFoundError(f"找不到参考音频：{ref_path}")
            clean_ref_text = (ref_text or "").strip()
            if not clean_ref_text:
                raise ValueError("声音克隆需要填写参考音频对应的文本")
            return _run_generate(
                out_path,
                text=text,
                model=self.cfg.get("clone_model") or DEFAULT_CLONE_MODEL,
                voice=None,
                instruct=None,
                lang_code=resolved_lang,
                ref_audio=str(ref_path),
                ref_text=clean_ref_text,
                stt_model=None,
            )

        return _run_generate(
            out_path,
            text=text,
            model=self.cfg.get("model") or DEFAULT_CUSTOM_MODEL,
            voice=voice or self.cfg.get("default_voice", "Vivian"),
            lang_code=resolved_lang,
            instruct=instruct or None,
        )

    def design(
        self,
        text: str,
        out_path: Path,
        instruct: str,
        lang_code: str | None = None,
    ) -> Path:
        """用 VoiceDesign 模型根据文本描述生成参考音色干声。"""
        clean_text = (text or "").strip()
        clean_instruct = (instruct or "").strip()
        if not clean_text or not clean_instruct:
            raise ValueError("生成参考音色需要同时提供音色描述和样句文本")
        return _run_generate(
            out_path,
            text=clean_text,
            model=self.cfg.get("design_model") or DEFAULT_DESIGN_MODEL,
            voice=None,
            instruct=clean_instruct,
            lang_code=lang_code or self.cfg.get("lang_code", "chinese"),
        )


def _concat(files: list[Path], out_path: Path) -> None:
    import numpy as np
    import soundfile as sf

    parts, sr = [], None
    for f in files:
        data, sr = sf.read(f)
        parts.append(data)
    sf.write(out_path, np.concatenate(parts), sr)


def duration(path: Path) -> float:
    """音频时长（秒）。"""
    try:
        import soundfile as sf
        return float(sf.info(path).duration)
    except ImportError:
        import wave
        with wave.open(str(path)) as w:
            return w.getnframes() / w.getframerate()

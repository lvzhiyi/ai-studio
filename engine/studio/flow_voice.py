"""本机出镜原声试听提示。只比较音色，不鉴别身份或修改镜头。"""
from __future__ import annotations

import math
import os
from pathlib import Path
import subprocess
import sys
from threading import Lock

from . import config

# 针对 Qwen3-TTS Base 说话人编码器的试听提示阈值，不能当作身份置信度。
REVIEW_BELOW = 0.965
_check_lock = Lock()


def _compare(reference: Path, shot: Path) -> float:
    import mlx.core as mx
    import numpy as np
    from mlx_audio.tts.utils import load_model
    from .flow_studio import _extract_mono_pcm
    from .tts import DEFAULT_CLONE_MODEL

    model = load_model(model_path=DEFAULT_CLONE_MODEL, lazy=True)

    def features(path: Path) -> np.ndarray:
        pcm = _extract_mono_pcm(path, sr=24000)
        vector = np.asarray(model.extract_speaker_embedding(mx.array(pcm)), dtype=np.float32).ravel()
        norm = np.linalg.norm(vector)
        if not np.isfinite(norm) or norm <= 0:
            raise ValueError("音色特征不可用")
        return vector / norm

    return float(features(reference) @ features(shot))


def review(voice_id: str, shot: Path, alignment: dict) -> None:
    """原声与参考差异大或无法检测时提醒试听，保留对时阶段已有的提醒。"""
    from .web import assets

    try:
        folder = assets.folder("local", "voices", voice_id)
        reference = folder / "ref.wav"
        if (folder / ".removed").exists() or reference.is_symlink() or not reference.is_file():
            raise ValueError("无参考音频")
        # 与 Web 工作线程隔离，使用完成即释放模型，不下载权重、不存储声音特征。
        with _check_lock:
            result = subprocess.run(
                [sys.executable, "-m", "studio.flow_voice", str(reference.resolve()), str(shot.resolve())],
                cwd=config.ROOT, timeout=45, capture_output=True, check=True,
                env={**os.environ, "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"},
            )
        score = float(result.stdout.strip().splitlines()[-1])
        if math.isfinite(score) and score >= REVIEW_BELOW:
            return
        note = "出镜原声与固定音色差异较大，请试听镜头与演示的衔接"
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        note = "本机未能核对出镜音色，请对照固定音色试听"
    alignment["status"] = "warning"
    alignment["message"] = "。".join(filter(None, [alignment.get("message"), note]))


if __name__ == "__main__":
    print(_compare(Path(sys.argv[1]), Path(sys.argv[2])))

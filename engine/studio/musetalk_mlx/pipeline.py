"""MuseTalk 1.5 pure MLX inference pipeline (Apple Silicon, zero PyTorch)."""

from __future__ import annotations

import json
import math
import os
import subprocess
import threading
from pathlib import Path

import cv2
import mlx.core as mx
import mlx.nn as nn
import numpy as np

from .config import DEFAULT_REPO_ID, RESIZED_IMG, UNET_TIMESTEP, VAE_SCALING_FACTOR
from .models.unet import UNet2DConditionModel
from .models.vae import AutoencoderKL
from .whisper.audio2feature import apply_pe, get_whisper_chunk
from .whisper.log_mel import N_SAMPLES, log_mel_spectrogram
from .whisper.whisper_encoder import WhisperEncoder

_REQUIRED_FILES = (
    "config.json",
    "unet.safetensors",
    "vae.safetensors",
    "whisper_encoder.safetensors",
)
_PIPE_LOCK = threading.Lock()
_PIPE_CACHE: dict[str, "MuseTalkPipeline"] = {}


def default_repo_id() -> str:
    return (os.environ.get("STUDIO_MUSETALK_MODEL") or DEFAULT_REPO_ID).strip() or DEFAULT_REPO_ID


def is_model_cached(repo_id: str | None = None) -> bool:
    """Return True if all required MuseTalk MLX weights exist in local HF cache."""
    repo = repo_id or default_repo_id()
    try:
        from huggingface_hub import snapshot_download

        local_dir = Path(
            snapshot_download(
                repo,
                allow_patterns=["config.json", "*.safetensors"],
                local_files_only=True,
            )
        )
    except Exception:
        return False
    return all((local_dir / name).is_file() for name in _REQUIRED_FILES)


def resolve_model_dir(repo_id: str | None = None) -> Path:
    """Resolve local weights directory, downloading from Hugging Face on first use."""
    from huggingface_hub import snapshot_download

    repo = repo_id or default_repo_id()
    local_dir = Path(
        snapshot_download(
            repo,
            allow_patterns=["config.json", "*.safetensors"],
        )
    )
    missing = [name for name in _REQUIRED_FILES if not (local_dir / name).is_file()]
    if missing:
        raise RuntimeError(f"MuseTalk 模型权重不完整，缺少：{', '.join(missing)}")
    return local_dir


def get_mask_tensor(size: int = RESIZED_IMG) -> np.ndarray:
    m = np.zeros((size, size), dtype=np.float32)
    m[: size // 2, :] = 1.0
    return m


def preprocess_img(img_bgr: np.ndarray, *, half_mask: bool = False, size: int = RESIZED_IMG) -> np.ndarray:
    """256x256 BGR uint8 -> normalized (1, 3, 256, 256) float32 NCHW."""
    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    chw = np.transpose(rgb, (2, 0, 1))
    if half_mask:
        chw = chw * (get_mask_tensor(size) > 0.5)
    chw = (chw - 0.5) / 0.5
    return chw[None]


def load_audio_16k_mono(wav_path: Path) -> np.ndarray:
    """Decode any audio file into 1-D 16kHz float32 PCM via ffmpeg (no librosa)."""
    proc = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(wav_path),
            "-f",
            "f32le",
            "-ac",
            "1",
            "-ar",
            "16000",
            "pipe:1",
        ],
        capture_output=True,
        check=True,
    )
    wav = np.frombuffer(proc.stdout, dtype=np.float32)
    if wav.size == 0:
        raise ValueError("音频内容为空，无法驱动口型同步")
    return wav


def _tune_mlx_cache() -> None:
    if hasattr(mx, "set_cache_limit"):
        mx.set_cache_limit(1024**3)
    elif hasattr(mx, "metal") and hasattr(mx.metal, "set_cache_limit"):
        mx.metal.set_cache_limit(1024**3)


class MuseTalkPipeline:
    """Single-step latent-space lip-sync pipeline running natively on Apple MLX."""

    def __init__(
        self,
        vae: AutoencoderKL,
        unet: UNet2DConditionModel,
        whisper_encoder: WhisperEncoder,
        *,
        scaling_factor: float = VAE_SCALING_FACTOR,
        dtype: mx.Dtype = mx.float16,
    ):
        self.vae = vae
        self.unet = unet
        self.whisper_encoder = whisper_encoder
        self.scaling_factor = float(scaling_factor)
        self._dtype = dtype

    @classmethod
    def from_pretrained_mlx(cls, dist_dir: str | Path) -> "MuseTalkPipeline":
        _tune_mlx_cache()
        dist = Path(dist_dir)
        meta = json.loads((dist / "config.json").read_text(encoding="utf-8"))
        dtype_name = str(meta.get("dtype") or "float16").lower()
        dtype = mx.float16 if dtype_name == "float16" else mx.bfloat16

        vae = AutoencoderKL()
        vae.load_weights(str(dist / "vae.safetensors"), strict=True)
        vae.eval()
        mx.eval(vae.parameters())

        unet = UNet2DConditionModel()
        quant = meta.get("quantization")
        if quant:
            nn.quantize(unet, group_size=quant["group_size"], bits=quant["bits"])
        unet.load_weights(str(dist / "unet.safetensors"), strict=True)
        unet.eval()
        mx.eval(unet.parameters())

        enc = WhisperEncoder()
        enc.load_weights(str(dist / "whisper_encoder.safetensors"), strict=True)
        enc.eval()
        mx.eval(enc.parameters())

        return cls(
            vae,
            unet,
            enc,
            scaling_factor=float(meta.get("scaling_factor") or VAE_SCALING_FACTOR),
            dtype=dtype,
        )

    def extract_audio_chunks(self, wav_path: Path | np.ndarray, *, fps: int = 25) -> mx.array:
        """Convert audio file into per-frame Whisper cross-attn chunks (N, 50, 384)."""
        wav = wav_path if isinstance(wav_path, np.ndarray) else load_audio_16k_mono(wav_path)
        segs = [wav[i : i + N_SAMPLES] for i in range(0, max(len(wav), 1), N_SAMPLES)]
        feats = []
        for seg in segs:
            mel = log_mel_spectrogram(mx.array(seg)).astype(self._dtype)
            feats.append(self.whisper_encoder(mel))
        stacked = mx.concatenate(feats, axis=1)
        min_samples = max(len(wav), math.ceil(16000 / max(fps, 1)))
        chunks = get_whisper_chunk(stacked, min_samples, fps=fps)
        mx.eval(chunks)
        return chunks

    def get_latents_for_unet(self, crop_bgr: np.ndarray) -> mx.array:
        """256x256 BGR face crop -> (1, 8, 32, 32) latent (masked concat ref)."""
        if crop_bgr.shape[:2] != (RESIZED_IMG, RESIZED_IMG):
            crop_bgr = cv2.resize(crop_bgr, (RESIZED_IMG, RESIZED_IMG), interpolation=cv2.INTER_AREA)
        masked = mx.array(preprocess_img(crop_bgr, half_mask=True)).astype(self._dtype)
        ref = mx.array(preprocess_img(crop_bgr, half_mask=False)).astype(self._dtype)
        ml = self.scaling_factor * self.vae.encode(masked).mean
        rl = self.scaling_factor * self.vae.encode(ref).mean
        out = mx.concatenate([ml, rl], axis=1)
        mx.eval(out)
        return out

    def generate_faces_batch(self, latent_batch: mx.array, audio_chunks: mx.array) -> np.ndarray:
        """Run UNet + VAE decode on a batch of frames -> (B, 256, 256, 3) BGR uint8."""
        lat = latent_batch.astype(self._dtype)
        audio = apply_pe(audio_chunks.astype(self._dtype)).astype(self._dtype)
        t = mx.array([UNET_TIMESTEP], dtype=self._dtype)
        pred_lat = self.unet(lat, t, audio)
        img = self.vae.decode(pred_lat / self.scaling_factor)
        img = mx.clip(img / 2.0 + 0.5, 0.0, 1.0).transpose(0, 2, 3, 1)
        rgb = np.array(img, dtype=np.float32)
        u8 = np.clip(np.round(rgb * 255.0), 0, 255).astype(np.uint8)
        return u8[..., ::-1].copy()


def get_pipeline(repo_id: str | None = None) -> MuseTalkPipeline:
    """Get or initialize cached MuseTalkPipeline singleton for this process."""
    repo = repo_id or default_repo_id()
    with _PIPE_LOCK:
        cached = _PIPE_CACHE.get(repo)
        if cached is not None:
            return cached
        model_dir = resolve_model_dir(repo)
        pipe = MuseTalkPipeline.from_pretrained_mlx(model_dir)
        _PIPE_CACHE[repo] = pipe
        return pipe

"""在专用 Colab GPU 运行时执行。仅在离线模型自检通过后写入 ready。"""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile


ROOT = Path("/content/ai-studio-latentsync")
SOURCE = ROOT / "LatentSync"
PYTHON = ROOT / "venv/bin/python"
REVISION = "a229c3948406bc2cf6eaf4873e662e70c6a04746"
WEIGHTS = "https://huggingface.co/ByteDance/LatentSync-1.6/resolve/c42c7e6c8e9c213626389fa7d9a3c444b8536353"
VAE = "https://huggingface.co/stabilityai/sd-vae-ft-mse/resolve/31f26fdeee1355a5c34592e401dd41e45d25a493"
BUFFALO = "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip"

# 上游 requirements.txt 中的推理依赖，使用 PyPI Linux 版 PyTorch（CUDA 12.4、
# cuDNN 9）和无 GUI 的 OpenCV。避免在同一个环境混装多个 cv2 发行包。
PACKAGES = """
torch==2.5.1 torchvision==0.20.1 diffusers==0.32.2 transformers==4.48.0
decord==0.6.0 accelerate==0.26.1 einops==0.7.0 omegaconf==2.3.0
opencv-python-headless==4.9.0.80 ffmpeg-python==0.2.0 imageio==2.31.1
imageio-ffmpeg==0.5.1 huggingface-hub==0.30.2 numpy==1.26.4 kornia==0.8.0
insightface==0.7.3 onnxruntime-gpu==1.21.0 DeepCache==0.1.1 onnx==1.17.0
albumentations==1.4.3 matplotlib==3.9.4 soundfile==0.13.1 more-itertools==10.6.0
"""


def install():
    uv = ROOT / "tools/bin/uv"
    if not uv.exists():
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--target", ROOT / "tools",
                        "--no-deps", "uv==0.8.22"], check=True)
    if not PYTHON.exists():
        subprocess.run([uv, "venv", "--python", "3.10.18", ROOT / "venv"], check=True)

    # InsightFace 0.7.3 需要用推理环境的 NumPy 头文件编译 Cython 扩展。
    command = [uv, "pip", "install", "--python", PYTHON, "--exclude-newer", "2025-09-30"]
    subprocess.run([*command, "numpy==1.26.4", "Cython==3.0.12", "setuptools==75.8.0",
                    "wheel==0.45.1"], check=True)
    subprocess.run([*command, "--no-build-isolation-package", "insightface",
                    *PACKAGES.split()], check=True)

    if not (SOURCE / ".git").is_dir():
        subprocess.run(["git", "init", "-q", SOURCE], check=True)
    git = ["git", "-C", SOURCE]
    head = subprocess.run([*git, "rev-parse", "HEAD"], text=True, capture_output=True)
    if head.stdout.strip() != REVISION:
        subprocess.run([*git, "fetch", "-q", "--depth=1",
                        "https://github.com/bytedance/LatentSync.git", REVISION], check=True)
        subprocess.run([*git, "checkout", "-q", "--detach", REVISION], check=True)


def matches(path, digest):
    if not path.is_file():
        return False
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(4 * 1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest() == digest


def download(url, path):
    subprocess.run(["curl", "-fsSL", "--proto", "=https", "--retry", "3",
                    "--connect-timeout", "30", "-o", path, url], check=True)


def prepare_weights():
    files = [
        (WEIGHTS, "checkpoints", "latentsync_unet.pt",
         "0a478e89eb660f82da4c35dbdde8a5adfb27f99d1b4e50edd03729e1e98316d3"),
        (WEIGHTS, "checkpoints", "whisper/tiny.pt",
         "65147644a518d12f04e32d6f3b26facc3f8dd46e5390956a9424a650c0ce22b9"),
        # 上游 AutoencoderKL.from_pretrained 会优先使用此相对目录。
        (VAE, "stabilityai/sd-vae-ft-mse", "config.json",
         "92d3dfb746fca211a2c9e019e285f8597412211728dce3c5bcf4eda0f2d62e7e"),
        (VAE, "stabilityai/sd-vae-ft-mse", "diffusion_pytorch_model.safetensors",
         "a1d993488569e928462932c8c38a0760b874d166399b14414135bd9c42df5815"),
    ]
    for base, directory, name, digest in files:
        target = SOURCE / directory / name
        if matches(target, digest):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=ROOT) as scratch:
            temp = Path(scratch) / "download"
            download(f"{base}/{name}", temp)
            if not matches(temp, digest):
                raise RuntimeError(f"权重校验失败 {name}")
            temp.replace(target)

    # 仅保留上游 FaceDetector 使用的人脸检测、106 点定位模型。
    models = {
        "det_10g.onnx": "5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91",
        "2d106det.onnx": "f001b856447c413801ef5c42091ed0cd516fcd21f2d6b79635b1e733a7109dbf",
    }
    dest = SOURCE / "checkpoints/auxiliary/models/buffalo_l"
    if all(matches(dest / name, digest) for name, digest in models.items()):
        return
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT) as scratch:
        archive = Path(scratch) / "buffalo_l.zip"
        download(BUFFALO, archive)
        with zipfile.ZipFile(archive) as bundle:
            for name, digest in models.items():
                temp = Path(scratch) / name
                temp.write_bytes(bundle.read(name))
                if not matches(temp, digest):
                    raise RuntimeError(f"人脸模型校验失败 {name}")
                temp.replace(dest / name)


# 在隔离环境验证 CUDA、ONNX 实际执行后端、Whisper、VAE 和 512 配置。
# 使用全零张量跑一批 U-Net，不需要上传素材，也不生成任何人物视频。
CHECK = """
import torch
from scripts.inference import AutoencoderKL, DDIMScheduler, Audio2Feature, UNet3DConditionModel, OmegaConf
from latentsync.utils.image_processor import ImageProcessor

if not torch.cuda.is_available() or torch.cuda.get_device_capability()[0] < 8:
    raise RuntimeError("LATENTSYNC_GPU")
torch.backends.cuda.matmul.allow_tf32 = True
torch.backends.cudnn.allow_tf32 = True
if hasattr(torch, "set_float32_matmul_precision"):
    torch.set_float32_matmul_precision("high")
cfg = OmegaConf.load("configs/unet/stage2_512.yaml")
if cfg.data.resolution != 512 or cfg.model.cross_attention_dim != 384:
    raise RuntimeError("LatentSync config mismatch")
processor = ImageProcessor(512, device="cuda")
models = processor.face_detector.app.models
for name in ("detection", "landmark_2d_106"):
    if "CUDAExecutionProvider" not in models[name].session.get_providers():
        raise RuntimeError("LATENTSYNC_GPU ONNX Runtime CUDA unavailable")
DDIMScheduler.from_pretrained("configs")
Audio2Feature(model_path="checkpoints/whisper/tiny.pt", device="cuda")
vae = AutoencoderKL.from_pretrained("stabilityai/sd-vae-ft-mse", torch_dtype=torch.float16).to("cuda")
unet, _ = UNet3DConditionModel.from_pretrained(OmegaConf.to_container(cfg.model), "checkpoints/latentsync_unet.pt")
unet = unet.half().to("cuda").eval()
with torch.no_grad():
    x = torch.zeros((1, 13, 16, 64, 64), device="cuda", dtype=torch.float16)
    audio = torch.zeros((16, 50, 384), device="cuda", dtype=torch.float16)
    result = unet(x, 500, encoder_hidden_states=audio).sample
    if result.shape != (1, 4, 16, 64, 64) or not torch.isfinite(result).all():
        raise RuntimeError("LatentSync U-Net self-test failed")
"""


def mark_stage(name):
    # Server 用一次目录查询读取阶段。只有模型自检通过后才写 ready。
    for previous in ("install", "weights", "check", "failed"):
        (ROOT / f"stage-{previous}").unlink(missing_ok=True)
    if name:
        (ROOT / f"stage-{name}").touch()


def setup():
    if not Path("/content").is_dir():
        raise RuntimeError("请在 Colab GPU 运行时执行")
    ROOT.mkdir(exist_ok=True)
    ready = ROOT / "ready"
    ready.unlink(missing_ok=True)
    mark_stage("install")
    if not shutil.which("nvidia-smi"):
        raise RuntimeError("LATENTSYNC_GPU")
    free = subprocess.check_output(["nvidia-smi", "--query-gpu=memory.free",
                                    "--format=csv,noheader,nounits"], text=True)
    if int(free.splitlines()[0]) < 18 * 1024:
        raise RuntimeError("LATENTSYNC_GPU 需要至少 18 GiB 可用显存")
    if not all(shutil.which(tool) for tool in ("ffmpeg", "ffprobe", "g++")):
        subprocess.run(["apt-get", "update", "-qq"], check=True)
        subprocess.run(["apt-get", "install", "-y", "-qq", "ffmpeg", "g++"], check=True)
    print("安装隔离环境与 LatentSync 1.6", flush=True)
    install()
    mark_stage("weights")
    print("下载并校验权重", flush=True)
    prepare_weights()
    mark_stage("check")
    print("验证 GPU 和模型推理", flush=True)
    # 让 ONNX Runtime 复用 PyTorch 的 CUDA 12 库，避免继承笔记本的 CUDA 和绘图后端。
    libs = sorted((ROOT / "venv/lib").glob("python*/site-packages/nvidia/*/lib"))
    ld_path = os.pathsep.join([*(str(p) for p in libs), os.environ.get("LD_LIBRARY_PATH", "")]).rstrip(":")
    check = subprocess.run([PYTHON, "-c", CHECK], cwd=SOURCE, text=True, capture_output=True,
                           env={**os.environ, "PYTHONPATH": "", "LD_LIBRARY_PATH": ld_path,
                                "HF_HUB_OFFLINE": "1", "MPLBACKEND": "Agg"})
    if check.returncode:
        # Colab 不会自动转发子进程 stderr。自检全程离线，不涉及用户素材。
        print(check.stderr[-3000:], flush=True)
        raise RuntimeError("LatentSync 模型自检失败")
    ready.write_text(REVISION, encoding="ascii")
    mark_stage(None)
    print("LATENTSYNC_READY", flush=True)


if __name__ == "__main__":
    try:
        setup()
    except Exception:
        if ROOT.is_dir():
            mark_stage("failed")
        raise

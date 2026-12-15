"""由 Server 注入随机 JOB_ID。Colab 只处理本次底片和 WAV，输出无音轨 MP4。"""

import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time


ROOT = Path("/content/ai-studio-latentsync")
SOURCE = ROOT / "LatentSync"
PYTHON = ROOT / "venv/bin/python"
FPS = 25
UNIT_FRAMES = 16
OVERLAP_FRAMES = 16
MAX_FRAMES = 60 * FPS
CHUNK_FRAMES = UNIT_FRAMES * 16  # L4 兼容分块上限（256 帧）
A100_CHUNK_FRAMES = UNIT_FRAMES * 48  # A100 高清长窗口（768 帧 / 30.72s）
A100_VRAM_MIB = 35 * 1024
MAX_BYTES = 96 * 1024 * 1024
SEED = 1247

GPU_ERROR_RE = re.compile(
    rb"out of memory|OutOfMemoryError|CUDA error|CUDA driver|CUDNN_STATUS_|CUBLAS_STATUS_|"
    rb"No CUDA GPUs|Found no NVIDIA driver|TryGetProviderInfo_CUDA|cudaError",
    re.IGNORECASE,
)

A100_PROFILE = {
    "tier": "A100",
    "chunk_frames": A100_CHUNK_FRAMES,
    "inference_steps": 35,
    "guidance_scale": 1.5,
    "deepcache": False,
}
L4_PROFILE = {
    "tier": "L4",
    "chunk_frames": CHUNK_FRAMES,
    "inference_steps": 25,
    "guidance_scale": 1.5,
    "deepcache": True,
}

# 推理子进程引导脚本：开启 Ampere TF32，注入原生 512 直通仿射/毛孔回注/紧致掩码补丁，并以低压缩比 rawvideo 管道直写 temp/video.mp4。
RUNNER = """
import runpy
import subprocess
import sys
import cv2
import numpy as np
import torch
import torch.nn.functional as F

torch.backends.cuda.matmul.allow_tf32 = True
torch.backends.cudnn.allow_tf32 = True
torch.backends.cudnn.benchmark = True
if hasattr(torch, "set_float32_matmul_precision"):
    torch.set_float32_matmul_precision("high")


def _torch_gblur(x, sigma):
    radius = max(1, int(round(float(sigma) * 2.5)))
    coords = torch.arange(-radius, radius + 1, device=x.device, dtype=x.dtype)
    k1d = torch.exp(-(coords ** 2) / (2.0 * float(sigma) * float(sigma)))
    k1d = k1d / k1d.sum()
    c = x.shape[1]
    kw = k1d.view(1, 1, 1, -1).expand(c, 1, 1, -1)
    kh = k1d.view(1, 1, -1, 1).expand(c, 1, -1, 1)
    xp = F.pad(x, (radius, radius, 0, 0), mode="replicate")
    xp = F.conv2d(xp, kw, groups=c)
    xp = F.pad(xp, (0, 0, radius, radius), mode="replicate")
    return F.conv2d(xp, kh, groups=c)


def _build_tight_jaw_alpha(gen_mask_2d):
    h, w = gen_mask_2d.shape
    ys_m, xs_m = np.where(gen_mask_2d > 0.5)
    if len(ys_m) == 0:
        return np.clip(gen_mask_2d, 0.0, 1.0).astype(np.float32)
    y0, y1 = float(ys_m.min()) / float(h), float(ys_m.max() + 1) / float(h)
    x0, x1 = float(xs_m.min()) / float(w), float(xs_m.max() + 1) / float(w)
    cx = 0.5 * (x0 + x1)
    top_y = y0 + 0.08 * (y1 - y0)
    bot_y = y1 - 0.02 * (y1 - y0)
    hw_top = min(0.32 * (x1 - x0), 0.25)

    ys = (np.arange(h, dtype=np.float32) + 0.5) / float(h)
    xs = (np.arange(w, dtype=np.float32) + 0.5) / float(w)
    yy, xx = np.meshgrid(ys, xs, indexing="ij")

    mid_y = 0.5 * (top_y + bot_y)
    half_h = max(0.06, 0.5 * (bot_y - top_y))
    t_y = np.clip((yy - top_y) / max(1e-4, bot_y - top_y), 0.0, 1.0)
    hw = hw_top * (1.0 - 0.16 * (t_y ** 1.5))
    dx = np.abs(xx - cx) / np.maximum(hw, 1e-4)
    dy = (yy - mid_y) / half_h
    p_y = np.where(dy < 0.0, 3.0, 2.8)
    dist = (dx ** 2.6) + (np.abs(dy) ** p_y)
    raw = np.clip((1.12 - dist) / 0.26, 0.0, 1.0)
    raw = raw * raw * (3.0 - 2.0 * raw)

    k = max(5, int(min(h, w) * 0.06) | 1)
    blurred = cv2.GaussianBlur(raw.astype(np.float32), (k, k), 0)
    peak = float(blurred.max())
    if peak > 1e-5:
        blurred = np.clip(blurred / peak, 0.0, 1.0)
    gm = np.clip(gen_mask_2d.astype(np.float32), 0.0, 1.0)
    tight = np.minimum(blurred * gm, gm)
    tight[0, :] = 0.0
    tight[-1, :] = 0.0
    tight[:, 0] = 0.0
    tight[:, -1] = 0.0
    return tight.astype(np.float32)


def _install_hd_latentsync_patches():
    import sys

    tight_alpha_cache = {}
    tight_tensor_cache = {}
    gen_mask_cache = {}

    pipeline_patched = False
    try:
        import latentsync.pipelines.lipsync_pipeline as _ls_pipe
        _orig_paste = _ls_pipe.LipsyncPipeline.paste_surrounding_pixels_back
        _orig_restore = _ls_pipe.LipsyncPipeline.restore_video

        def _get_tight_mask_2d(h, w, masks, device, weight_dtype):
            key = (h, w)
            cached = tight_alpha_cache.get(key)
            if cached is not None:
                return cached
            probe_dec = torch.ones((1, 3, h, w), device=device, dtype=torch.float32)
            probe_pix = torch.zeros((1, 3, h, w), device=device, dtype=torch.float32)
            m_probe = masks
            if torch.is_tensor(m_probe) and m_probe.ndim == 4 and m_probe.shape[0] > 1:
                m_probe = m_probe[:1]
            while torch.is_tensor(m_probe) and m_probe.ndim > 4:
                m_probe = m_probe[:1, ..., :h, :w] if m_probe.shape[0] > 1 else m_probe
                if m_probe.ndim == 5:
                    m_probe = m_probe[:, :, 0] if m_probe.shape[2] != 3 and m_probe.shape[2] <= m_probe.shape[1] else m_probe[:, 0]
            try:
                res_m = _orig_paste(probe_dec, probe_pix, m_probe, device, torch.float32)
                gm_2d = res_m[0].mean(dim=0).detach().cpu().numpy().astype(np.float32)
            except Exception:
                m_np = masks.detach().cpu().numpy() if torch.is_tensor(masks) else np.asarray(masks)
                while m_np.ndim > 2:
                    m_np = m_np[0]
                gm_2d = cv2.resize(m_np.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
                if float(gm_2d[: max(1, h // 4)].mean()) > 0.5:
                    gm_2d = 1.0 - gm_2d
            gen_mask_cache[key] = np.clip(gm_2d, 0.0, 1.0).astype(np.float32)
            tight_2d = _build_tight_jaw_alpha(gen_mask_cache[key])
            tight_alpha_cache[key] = tight_2d
            return tight_2d

        def _hd_paste_surrounding_pixels_back(decoded_latents, pixel_values, masks, device, weight_dtype):
            try:
                dec_in = decoded_latents
                pix_in = pixel_values
                orig_shape = dec_in.shape
                if dec_in.ndim == 4 and dec_in.shape[1] == 3:
                    layout = "nchw"
                    dec_4d = dec_in.to(device=device, dtype=torch.float32)
                    pix_4d = pix_in.to(device=device, dtype=torch.float32)
                elif dec_in.ndim == 5 and dec_in.shape[1] == 3:
                    layout = "bcthw"
                    b, c, t, h, w = orig_shape
                    dec_4d = dec_in.permute(0, 2, 1, 3, 4).reshape(b * t, c, h, w).to(device=device, dtype=torch.float32)
                    pix_4d = pix_in.permute(0, 2, 1, 3, 4).reshape(b * t, c, h, w).to(device=device, dtype=torch.float32)
                elif dec_in.ndim == 5 and dec_in.shape[2] == 3:
                    layout = "btchw"
                    b, t, c, h, w = orig_shape
                    dec_4d = dec_in.reshape(b * t, c, h, w).to(device=device, dtype=torch.float32)
                    pix_4d = pix_in.reshape(b * t, c, h, w).to(device=device, dtype=torch.float32)
                else:
                    return _orig_paste(decoded_latents, pixel_values, masks, device, weight_dtype)

                h, w = dec_4d.shape[2], dec_4d.shape[3]
                tight_2d = _get_tight_mask_2d(h, w, masks, device, weight_dtype)
                t_key = (h, w, str(device))
                tight_t = tight_tensor_cache.get(t_key)
                if tight_t is None:
                    tight_t = torch.from_numpy(tight_2d).to(device=device, dtype=torch.float32)[None, None]
                    tight_tensor_cache[t_key] = tight_t

                # 频域皮肤毛孔回注 + 多尺度软限幅唇齿锐化（在 [-1, 1] float32 空间）
                dec_low4 = _torch_gblur(dec_4d, 4.5)
                pix_low4 = _torch_gblur(pix_4d, 4.5)
                diff_low = (dec_low4 - pix_low4).abs().mean(dim=1, keepdim=True)
                w_pore = ((0.14 - diff_low) / 0.09).clamp(0.0, 1.0)

                hf_orig = pix_4d - _torch_gblur(pix_4d, 2.2)
                hf_dec = dec_4d - _torch_gblur(dec_4d, 2.2)

                fine = dec_4d - _torch_gblur(dec_4d, 1.1)
                mid = _torch_gblur(dec_4d, 1.1) - _torch_gblur(dec_4d, 2.4)
                boost = 0.13 * torch.tanh((0.68 * fine + 0.32 * mid) / 0.13)

                dec_hd = (dec_4d + w_pore * 0.78 * (hf_orig - hf_dec) + (1.0 - 0.65 * w_pore) * boost).clamp(-1.0, 1.0)

                # 过渡环带静态皮肤微量偏置校准，消除局部色阶
                ring = (tight_t > 0.05) & (tight_t < 0.85) & (diff_low < 0.10)
                if int(ring.sum().item()) >= 40:
                    ring_exp = ring.expand(-1, 3, -1, -1)
                    d_sum = ((pix_4d - dec_hd) * ring_exp).sum(dim=(0, 2, 3), keepdim=True)
                    cnt = ring_exp.sum(dim=(0, 2, 3), keepdim=True).to(dtype=torch.float32).clamp(min=1.0)
                    bias = (d_sum / cnt).clamp(-0.03, 0.03)
                    dec_hd = (dec_hd + bias).clamp(-1.0, 1.0)

                out_4d = (dec_hd * tight_t + pix_4d * (1.0 - tight_t)).clamp(-1.0, 1.0).to(dtype=weight_dtype)
                if layout == "nchw":
                    return out_4d
                if layout == "bcthw":
                    b, c, t, h, w = orig_shape
                    return out_4d.reshape(b, t, c, h, w).permute(0, 2, 1, 3, 4)
                b, t, c, h, w = orig_shape
                return out_4d.reshape(b, t, c, h, w)
            except Exception:
                return _orig_paste(decoded_latents, pixel_values, masks, device, weight_dtype)

        def _hd_restore_video(self, faces, video_frames, boxes, affine_matrices):
            try:
                n = min(len(faces), len(video_frames), len(boxes), len(affine_matrices))
                out_frames = []
                for idx in range(n):
                    face_t = faces[idx]
                    res = int(face_t.shape[-1])
                    bx = [int(round(float(v))) for v in boxes[idx]]
                    alpha_res = tight_alpha_cache.get((res, res))
                    if alpha_res is None:
                        ip = getattr(self, "image_processor", None)
                        mi = getattr(ip, "mask_image", None)
                        if mi is not None:
                            gm_np = mi.detach().cpu().numpy() if torch.is_tensor(mi) else np.asarray(mi)
                            while gm_np.ndim > 2:
                                gm_np = gm_np[0]
                            gm_np = cv2.resize(gm_np.astype(np.float32), (res, res), interpolation=cv2.INTER_LINEAR)
                            if float(gm_np[: max(1, res // 4)].mean()) > 0.5:
                                gm_np = 1.0 - gm_np
                            alpha_res = _build_tight_jaw_alpha(gm_np)
                            tight_alpha_cache[(res, res)] = alpha_res

                    M_raw = affine_matrices[idx]
                    M = M_raw.detach().cpu().numpy() if torch.is_tensor(M_raw) else np.asarray(M_raw)
                    if M.ndim == 3 and M.shape[0] == 1:
                        M = M[0]

                    if bx == [0, 0, res, res] and alpha_res is not None and M.shape == (2, 3):
                        orig = np.asarray(video_frames[idx])
                        oh, ow = orig.shape[:2]
                        f_np = face_t.detach().cpu().numpy()
                        if f_np.ndim == 3 and f_np.shape[0] == 3:
                            f_np = np.transpose(f_np, (1, 2, 0))
                        f_255 = np.clip((f_np.astype(np.float32) * 0.5 + 0.5) * 255.0, 0.0, 255.0)
                        inv_M = cv2.invertAffineTransform(M.astype(np.float64))
                        w_face = cv2.warpAffine(f_255, inv_M, (ow, oh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
                        w_alpha = cv2.warpAffine(alpha_res, inv_M, (ow, oh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0.0)
                        ys, xs = np.where(w_alpha > 1e-4)
                        comp = orig.copy()
                        if len(ys) > 0:
                            ya, yb = int(ys.min()), int(ys.max()) + 1
                            xa, xb = int(xs.min()), int(xs.max()) + 1
                            a_roi = np.clip(w_alpha[ya:yb, xa:xb], 0.0, 1.0)[..., None]
                            blended = np.round(w_face[ya:yb, xa:xb] * a_roi + orig[ya:yb, xa:xb].astype(np.float32) * (1.0 - a_roi))
                            comp[ya:yb, xa:xb] = np.clip(blended, 0, 255).astype(np.uint8)
                        out_frames.append(comp)
                    else:
                        sub_f = face_t.unsqueeze(0) if torch.is_tensor(face_t) else face_t[None]
                        fb = _orig_restore(self, sub_f, [video_frames[idx]], [boxes[idx]], [affine_matrices[idx]])
                        out_frames.append(fb[0])
                return np.stack(out_frames, axis=0)
            except Exception:
                return _orig_restore(self, faces, video_frames, boxes, affine_matrices)

        _ls_pipe.LipsyncPipeline.paste_surrounding_pixels_back = staticmethod(_hd_paste_surrounding_pixels_back)
        _ls_pipe.LipsyncPipeline.restore_video = _hd_restore_video
        pipeline_patched = True
    except Exception:
        pipeline_patched = False

    if not pipeline_patched:
        return

    try:
        import latentsync.utils.image_processor as _ls_ip
        _orig_affine = _ls_ip.ImageProcessor.affine_transform

        def _hd_affine_transform(self, image, *args, **kwargs):
            np_img = None
            try:
                if torch.is_tensor(image):
                    arr = image.detach().cpu().numpy()
                    if arr.ndim == 3 and arr.shape[0] == 3 and arr.shape[2] != 3:
                        arr = np.transpose(arr, (1, 2, 0))
                    np_img = arr
                elif isinstance(image, np.ndarray):
                    arr = image
                    if arr.ndim == 3 and arr.shape[0] == 3 and arr.shape[2] != 3:
                        arr = np.transpose(arr, (1, 2, 0))
                    np_img = arr
            except Exception:
                np_img = None

            face, box, affine_matrix = _orig_affine(self, image, *args, **kwargs)
            try:
                if np_img is None or np_img.ndim != 3 or np_img.shape[2] != 3 or affine_matrix is None:
                    return face, box, affine_matrix
                res = int(getattr(self, "resolution", 512))
                x1, y1, x2, y2 = [float(v) for v in box]
                w_box, h_box = x2 - x1, y2 - y1
                if res <= 0 or w_box <= 1.0 or h_box <= 1.0:
                    return face, box, affine_matrix

                M = affine_matrix.detach().cpu().numpy() if torch.is_tensor(affine_matrix) else np.asarray(affine_matrix)
                if M.ndim == 3 and M.shape[0] == 1:
                    M = M[0]
                if M.shape != (2, 3):
                    return face, box, affine_matrix
                M = M.astype(np.float64)

                # 未检出人脸时的恒等回退直接放行原分支
                if (
                    abs(w_box - res) < 1e-3
                    and abs(h_box - res) < 1e-3
                    and np.allclose(M, np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float64), atol=1e-4)
                ):
                    return face, box, affine_matrix

                sx, sy = float(res) / w_box, float(res) / h_box
                M_res = np.array([
                    [sx * M[0, 0], sx * M[0, 1], sx * M[0, 2] + 0.5 * (sx - 1.0)],
                    [sy * M[1, 0], sy * M[1, 1], sy * M[1, 2] + 0.5 * (sy - 1.0)],
                ], dtype=np.float64)

                if torch.is_tensor(affine_matrix):
                    m_out = torch.from_numpy(M_res).to(device=affine_matrix.device, dtype=affine_matrix.dtype)
                    if affine_matrix.ndim == 3:
                        m_out = m_out.unsqueeze(0)
                    M_warp = m_out.detach().cpu().numpy()
                else:
                    orig_arr = np.asarray(affine_matrix)
                    out_dtype = orig_arr.dtype if np.issubdtype(orig_arr.dtype, np.floating) else np.float32
                    m_out = M_res.astype(out_dtype)
                    if orig_arr.ndim == 3:
                        m_out = m_out[None]
                    M_warp = m_out
                if M_warp.ndim == 3 and M_warp.shape[0] == 1:
                    M_warp = M_warp[0]
                M_warp = M_warp.astype(np.float64)

                src_u8 = np.clip(np_img, 0, 255).astype(np.uint8)
                hi_face = cv2.warpAffine(src_u8, M_warp, (res, res), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)

                # 与原输出做几何一致性校验，防止坐标系不匹配时错位
                if torch.is_tensor(face):
                    f_np = face.detach().cpu().numpy()
                else:
                    f_np = np.asarray(face)
                if f_np.ndim == 3 and f_np.shape[0] == 3 and f_np.shape[2] != 3:
                    f_np = np.transpose(f_np, (1, 2, 0))
                if f_np.dtype != np.uint8:
                    f_np = np.clip(f_np, 0, 255).astype(np.uint8)
                mae = float(np.abs(
                    cv2.resize(hi_face, (64, 64), interpolation=cv2.INTER_AREA).astype(np.float32)
                    - cv2.resize(f_np, (64, 64), interpolation=cv2.INTER_AREA).astype(np.float32)
                ).mean())
                if mae > 20.0:
                    return face, box, affine_matrix

                if torch.is_tensor(face):
                    if face.ndim == 3 and face.shape[0] == 3:
                        hi_t = torch.from_numpy(np.transpose(hi_face, (2, 0, 1))).to(device=face.device, dtype=face.dtype)
                    else:
                        hi_t = torch.from_numpy(hi_face).to(device=face.device, dtype=face.dtype)
                else:
                    hi_t = np.transpose(hi_face, (2, 0, 1)) if (f_np is not face and np.asarray(face).shape[0] == 3) else hi_face

                return hi_t, [0, 0, res, res], m_out
            except Exception:
                return face, box, affine_matrix

        _ls_ip.ImageProcessor.affine_transform = _hd_affine_transform
    except Exception:
        pass


_install_hd_latentsync_patches()

try:
    import latentsync.utils.util as _ls_util
    _orig_write_video = _ls_util.write_video

    def _hq_write_video(video_output_path, video_frames, fps=25, *args, **kwargs):
        arr = video_frames
        if torch.is_tensor(arr):
            arr = arr.detach().cpu().numpy()
        if (
            isinstance(arr, np.ndarray)
            and arr.ndim == 4
            and arr.shape[-1] == 3
            and arr.shape[1] % 2 == 0
            and arr.shape[2] % 2 == 0
        ):
            try:
                if arr.dtype != np.uint8:
                    arr = np.clip(arr, 0, 255).astype(np.uint8)
                h, w = arr.shape[1], arr.shape[2]
                cmd = [
                    "ffmpeg", "-nostdin", "-v", "error", "-y",
                    "-f", "rawvideo", "-pix_fmt", "rgb24",
                    "-s", f"{w}x{h}", "-r", str(fps), "-i", "pipe:0",
                    "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "12",
                    "-pix_fmt", "yuv420p", str(video_output_path),
                ]
                proc = subprocess.run(cmd, input=np.ascontiguousarray(arr).tobytes(), check=True)
                if proc.returncode == 0:
                    return
            except Exception:
                pass
        return _orig_write_video(video_output_path, video_frames, fps, *args, **kwargs)

    _ls_util.write_video = _hq_write_video
    import sys as _sys
    _ls_pipe_mod = _sys.modules.get("latentsync.pipelines.lipsync_pipeline")
    if _ls_pipe_mod is not None and hasattr(_ls_pipe_mod, "write_video"):
        _ls_pipe_mod.write_video = _hq_write_video
except Exception:
    pass

sys.argv = ["scripts.inference", *sys.argv[1:]]
runpy.run_module("scripts.inference", run_name="__main__")
"""


def detect_gpu_profile():
    if not shutil.which("nvidia-smi"):
        return dict(L4_PROFILE)
    try:
        raw = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
        first = raw.strip().splitlines()[0].strip()
        if int(first) >= A100_VRAM_MIB:
            return dict(A100_PROFILE)
    except Exception:
        pass
    return dict(L4_PROFILE)


def probe(path):
    raw = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,nb_frames",
         "-of", "json", path], stderr=subprocess.DEVNULL,
    )
    return json.loads(raw)


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def predict(work, video, audio, timeout, *, profile=None):
    # 上游默认写入并清理相对路径 temp/，每个任务都需独立工作目录。
    (work / "generated.mp4").unlink(missing_ok=True)
    prof = profile if profile is not None else detect_gpu_profile()
    libs = sorted((ROOT / "venv/lib").glob("python*/site-packages/nvidia/*/lib"))
    ld_path = os.pathsep.join([*(str(p) for p in libs), os.environ.get("LD_LIBRARY_PATH", "")]).rstrip(":")
    cli_args = [
        "--unet_config_path", "configs/unet/stage2_512.yaml",
        "--inference_ckpt_path", "checkpoints/latentsync_unet.pt",
        "--inference_steps", str(prof["inference_steps"]),
        "--guidance_scale", str(prof["guidance_scale"]),
        "--seed", str(SEED),
    ]
    if prof.get("deepcache"):
        cli_args.append("--enable_deepcache")
    cli_args.extend([
        "--video_path", str(video),
        "--audio_path", str(audio),
        "--video_out_path", "generated.mp4",
    ])
    result = subprocess.run(
        [PYTHON, "-c", RUNNER, *cli_args],
        cwd=work,
        env={
            **os.environ,
            "PYTHONPATH": str(SOURCE),
            "LD_LIBRARY_PATH": ld_path,
            "HF_HUB_OFFLINE": "1",
            "MPLBACKEND": "Agg",
            "NVIDIA_TF32_OVERRIDE": "1",
        },
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        timeout=timeout,
    )
    # 仅向 Server 返回约定的错误码，不输出原始日志或素材路径。
    if result.returncode:
        if b"Face not detected" in result.stdout:
            raise RuntimeError("LATENTSYNC_NO_FACE")
        if GPU_ERROR_RE.search(result.stdout):
            raise RuntimeError("LATENTSYNC_GPU")
        raise RuntimeError("LATENTSYNC_INFERENCE_FAILED")
    # 上游最终复用音轨前已产生高质量静音视频，直接使用它保留本地原声。
    silent = work / "temp/video.mp4"
    if not silent.is_file() or not (work / "generated.mp4").is_file():
        raise RuntimeError("LATENTSYNC_OUTPUT_INVALID")
    return silent


def render(work, video, audio):
    # Server 的执行超时为 1800 秒，给封装、失败回传和临时目录清理预留时间。
    deadline = time.monotonic() + 1740
    duration = float(probe(audio)["format"]["duration"])
    if duration > 60.01:
        raise RuntimeError("LATENTSYNC_AUDIO_TOO_LONG")
    if not math.isfinite(duration) or duration < 0.4:
        raise RuntimeError("LATENTSYNC_INFERENCE_FAILED")

    prof = detect_gpu_profile()
    chunk_cap = int(prof["chunk_frames"])
    total = min(MAX_FRAMES, math.ceil(duration * FPS - 1e-6))
    count = math.ceil(total / chunk_cap)
    # 尾段均摊，避免最后仅余极少帧导致 Whisper 上下文不足。
    length = math.ceil(total / count)

    windows = []
    for idx, s in enumerate(range(0, total, length)):
        e = min(total, s + length)
        ov = 0 if idx == 0 else min(OVERLAP_FRAMES, s, e - s)
        win_start = s - ov
        win_frames = e - win_start
        # 上游 LipsyncPipeline 仅输出 16 的整数倍帧，输入必须向上对齐以避免截断/冻帧。
        aligned_frames = max(UNIT_FRAMES, math.ceil(win_frames / UNIT_FRAMES) * UNIT_FRAMES)
        windows.append((s, e, ov, win_start, win_frames, aligned_frames))

    max_needed = max(w[3] + w[5] for w in windows)
    try:
        video_duration = float(probe(video)["format"]["duration"])
    except (KeyError, TypeError, ValueError):
        video_duration = float("nan")
    need_loop = (not math.isfinite(video_duration)) or (video_duration < (max_needed + 2) / FPS)

    cycle = work / "cycle.mp4"
    if need_loop:
        # 底片短于所需对齐帧数时使用正倒放无缝循环，保持边界运动连续。
        ffmpeg("-i", video, "-an", "-filter_complex",
               "[0:v]fps=25,split[a][b];[b]reverse[c];[a][c]concat=n=2:v=1:a=0",
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", cycle)
    elif count > 1:
        # 底片足够长且需多分块时仅标准化到 25fps 顺播，避免手势倒放。
        ffmpeg("-i", video, "-an", "-vf", "fps=25",
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", cycle)

    parts = []
    final = work / "final.mp4"
    for idx, (_s, _e, ov, win_start, win_frames, aligned_frames) in enumerate(windows, 1):
        print(f"LATENTSYNC_CHUNK {idx}/{count}", flush=True)
        source = work / "input.mp4"
        if cycle.is_file():
            cmd = ["-stream_loop", "-1"] if need_loop else []
            ffmpeg(*cmd, "-i", cycle, "-ss", str(win_start / FPS),
                   "-frames:v", str(aligned_frames), "-an", "-c:v", "libx264", "-preset",
                   "veryfast", "-crf", "12", source)
        else:
            ffmpeg("-i", video, "-an", "-vf", "fps=25", "-frames:v", str(aligned_frames),
                   "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", source)

        voice = work / "input.wav"
        ffmpeg("-ss", str(win_start / FPS), "-i", audio, "-af", "apad",
               "-t", str(aligned_frames / FPS), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", voice)

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError("LATENTSYNC_INFERENCE_FAILED")
        raw = predict(work, source, voice, remaining, profile=prof)

        if count == 1:
            ffmpeg("-i", raw, "-an", "-vf", "fps=25,format=yuv420p",
                   "-frames:v", str(total), "-c:v", "libx264", "-crf", "15",
                   "-maxrate", "12M", "-bufsize", "14M", "-preset", "veryfast",
                   "-movflags", "+faststart", final)
        else:
            part = work / f"part{idx}.mp4"
            ffmpeg("-i", raw, "-an", "-vf", "fps=25,format=yuv420p",
                   "-frames:v", str(win_frames), "-c:v", "libx264", "-preset", "veryfast",
                   "-crf", "12", part)
            parts.append((part, ov, win_start))

    if count > 1:
        inputs = []
        for part, _, _ in parts:
            inputs.extend(["-i", part])
        fc = []
        prev = "0:v"
        for idx in range(1, len(parts)):
            _, ov, win_start = parts[idx]
            offset_sec = win_start / FPS
            dur_sec = ov / FPS
            out_lbl = f"v{idx}"
            fc.append(f"[{prev}][{idx}:v]xfade=transition=fade:duration={dur_sec:.6f}:offset={offset_sec:.6f}[{out_lbl}]")
            prev = out_lbl
        fc.append(f"[{prev}]format=yuv420p[vout]")
        ffmpeg(*inputs, "-filter_complex", ";".join(fc), "-map", "[vout]",
               "-frames:v", str(total), "-r", "25", "-c:v", "libx264", "-crf", "15",
               "-maxrate", "12M", "-bufsize", "14M", "-preset", "veryfast",
               "-movflags", "+faststart", final)

    streams = probe(final)["streams"]
    if (len(streams) != 1 or streams[0]["codec_type"] != "video"
            or streams[0].get("nb_frames") != str(total) or not 12 <= final.stat().st_size <= MAX_BYTES):
        raise RuntimeError("LATENTSYNC_OUTPUT_INVALID")
    return final


def run_job(job):
    if not isinstance(job, str) or not re.fullmatch("[a-f0-9]{32}", job):
        raise RuntimeError("LATENTSYNC_INFERENCE_FAILED")
    prefix = ROOT.parent / job
    running = prefix.with_suffix(".run")
    done = prefix.with_suffix(".done")
    err_file = prefix.with_suffix(".err")

    def record_error(code):
        safe = code if re.fullmatch(r"LATENTSYNC_[A-Z_]+", code) else "LATENTSYNC_INFERENCE_FAILED"
        err_file.write_text(safe, encoding="ascii")

    done.unlink(missing_ok=True)
    err_file.unlink(missing_ok=True)
    running.write_text("1", encoding="ascii")
    try:
        if not (ROOT / "ready").is_file() or not PYTHON.is_file():
            raise RuntimeError("LATENTSYNC_NOT_READY")
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            work = Path(tmp)
            for name in ("configs", "checkpoints", "stabilityai", "latentsync"):
                (work / name).symlink_to(SOURCE / name, target_is_directory=True)
            final = render(work, prefix.with_suffix(".mp4"), prefix.with_suffix(".wav"))
            final.replace(prefix.with_suffix(".out.mp4"))
        done.write_text("ok", encoding="ascii")
    except RuntimeError as exc:
        record_error(str(exc))
        raise
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        record_error("LATENTSYNC_INFERENCE_FAILED")
        raise RuntimeError("LATENTSYNC_INFERENCE_FAILED") from None
    finally:
        running.unlink(missing_ok=True)
    print("LATENTSYNC_SUCCESS", flush=True)


if __name__ == "__main__":
    run_job(globals().get("JOB_ID"))

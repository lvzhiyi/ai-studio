"""本地免费数字分身口型同步（MuseTalk 1.5 MLX + YuNet 人脸追踪 + 椭圆下脸无痕融合）。"""

from __future__ import annotations

import json
import shutil
import subprocess
import threading
import time
from collections.abc import Sequence
from contextlib import ExitStack
from pathlib import Path

import cv2
import numpy as np

from . import face as face_mod
from .artifacts import artifact_path
from .avatar_audio import mouth_activity
from .musetalk_mlx import default_repo_id, get_pipeline, is_model_cached
from .musetalk_mlx.pipeline import load_audio_16k_mono

_GPU_LOCK = threading.Lock()
_IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp"}
_VIDEO_SUFFIXES = {".mp4", ".mov", ".webm"}
_MAX_SIDE = 1280
BASE_VIDEO_FPS = 25
MAX_BASE_VIDEO_SECONDS = 60
_MAX_BASE_FRAMES = BASE_VIDEO_FPS * MAX_BASE_VIDEO_SECONDS
_LATENT_CACHE_VERSION = 5  # 恢复对称裁切，旧版非对称裁切生成的缓存必须重建。


def local_avatar_status(repo_id: str | None = None) -> dict:
    """探测本机 Apple Silicon MLX 数字分身运行环境与权重缓存状态。"""
    repo = repo_id or default_repo_id()
    reason: str | None = None
    available = True
    try:
        import mlx.core as mx

        metal_ok = False
        if hasattr(mx, "metal"):
            is_avail = getattr(mx.metal, "is_available", None)
            metal_ok = bool(is_avail()) if callable(is_avail) else True
        if not metal_ok:
            available = False
            reason = "当前环境未启用 Apple Metal / MLX 加速"
    except Exception as exc:
        available = False
        reason = f"未就绪（MLX 不可用：{exc}）"

    if available and not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        available = False
        reason = "缺少 ffmpeg / ffprobe，无法合成数字分身视频"

    cached = is_model_cached(repo) if available else False
    return {
        "available": available,
        "cached": cached,
        "modelRepo": repo,
        "reason": reason,
    }


def _even_limit_frame(frame_bgr: np.ndarray, max_side: int = _MAX_SIDE) -> np.ndarray:
    """将画面等比限制在 max_side 以内并对齐偶数宽高，满足 H.264 编码要求。"""
    h, w = frame_bgr.shape[:2]
    scale = min(1.0, float(max_side) / float(max(h, w, 1)))
    nw = max(2, (int(round(w * scale)) // 2) * 2)
    nh = max(2, (int(round(h * scale)) // 2) * 2)
    if (nw, nh) == (w, h):
        return frame_bgr
    return cv2.resize(frame_bgr, (nw, nh), interpolation=cv2.INTER_AREA)


def detect_face_features(
    frame_bgr: np.ndarray,
    detector_path: Path | str,
    *,
    detector=None,
) -> tuple[np.ndarray, np.ndarray] | None:
    """用 YuNet 检测人脸并返回不截断下巴的精确齐脸裁剪框与关键点。

    返回 ``(box_xyxy, landmarks_6)``:
      - ``box_xyxy``: ``float64[x1, y1, x2, y2]``（允许超出画面底边，后续用补边裁剪防低头截断变形）
      - ``landmarks_6``: ``float64[nx, ny, rmx, rmy, lmx, lmy]``
    """
    if frame_bgr is None or frame_bgr.size == 0:
        return None
    h, w = frame_bgr.shape[:2]
    scale = min(1.0, 640.0 / float(max(h, w, 1)))
    sw = max(32, int(round(w * scale)))
    sh = max(32, int(round(h * scale)))
    small = cv2.resize(frame_bgr, (sw, sh), interpolation=cv2.INTER_AREA) if scale < 1.0 else frame_bgr

    try:
        cv2.utils.logging.setLogLevel(cv2.utils.logging.LOG_LEVEL_ERROR)
    except AttributeError:
        pass

    det = detector
    if det is None:
        det = cv2.FaceDetectorYN.create(str(detector_path), "", (sw, sh), 0.45, 0.3, 5000)
    else:
        det.setInputSize((sw, sh))
    _, faces = det.detect(small)
    if faces is None or len(faces) == 0:
        return None

    best = max(faces, key=lambda r: float(r[2]) * float(r[3]))
    inv = 1.0 / scale
    bx, by, bw, bh = [float(v) * inv for v in best[:4]]
    rx, ry = float(best[4]) * inv, float(best[5]) * inv
    lx, ly = float(best[6]) * inv, float(best[7]) * inv
    nx, ny = float(best[8]) * inv, float(best[9]) * inv
    rmx, rmy = float(best[10]) * inv, float(best[11]) * inv
    lmx, lmy = float(best[12]) * inv, float(best[13]) * inv

    eye_y = (ry + ly) * 0.5
    half_y = eye_y + 0.65 * (ny - eye_y)
    # 注意：故意不对 y_chin 做 min(h, ...) 截断，确保 half_y 永远严格对齐 256x256 的 y=128 掩码中心线
    y_chin = by + bh
    half_dist = max(y_chin - half_y, 0.48 * bh)
    y1 = half_y - half_dist
    y2 = half_y + half_dist

    # 严格齐颧骨脸宽 [bx, bx + bw]，防止多框背景导致 MuseTalk 输出腮帮子撑胖
    x1 = bx
    x2 = bx + bw

    if x2 - x1 < 32.0 or y2 - y1 < 32.0:
        return None

    box = np.array([x1, y1, x2, y2], dtype=np.float64)
    lm = np.array([nx, ny, rmx, rmy, lmx, lmy], dtype=np.float64)
    return box, lm


def detect_face_crop_box(
    frame_bgr: np.ndarray,
    detector_path: Path | str,
    *,
    prev_box: tuple[int, int, int, int] | None = None,
    ema: float = 0.35,
    detector=None,
) -> tuple[int, int, int, int] | None:
    """兼容包装器：返回钳制到画面范围内的整数裁剪框 ``(x1, y1, x2, y2)``。"""
    feat = detect_face_features(frame_bgr, detector_path, detector=detector)
    if feat is None:
        return prev_box
    h, w = frame_bgr.shape[:2]
    x1, y1, x2, y2 = feat[0]
    ix1 = max(0, min(w - 32, int(round(x1))))
    iy1 = max(0, min(h - 32, int(round(y1))))
    ix2 = min(w, max(ix1 + 32, int(round(x2))))
    iy2 = min(h, max(iy1 + 32, int(round(y2))))
    if ix2 - ix1 < 32 or iy2 - iy1 < 32:
        return prev_box
    curr = (ix1, iy1, ix2, iy2)
    if prev_box is not None and 0.0 < ema < 1.0:
        px1, py1, px2, py2 = prev_box
        sx1 = max(0, min(w - 32, int(round(px1 * (1.0 - ema) + ix1 * ema))))
        sy1 = max(0, min(h - 32, int(round(py1 * (1.0 - ema) + iy1 * ema))))
        sx2 = min(w, max(sx1 + 32, int(round(px2 * (1.0 - ema) + ix2 * ema))))
        sy2 = min(h, max(sy1 + 32, int(round(py2 * (1.0 - ema) + iy2 * ema))))
        return (sx1, sy1, sx2, sy2)
    return curr


def _crop_padded(frame_bgr: np.ndarray, box: tuple[int, int, int, int] | np.ndarray) -> np.ndarray:
    """按给定框裁剪图像，若框越出画面边界则用边缘像素复制补边（避免低头截断下巴变形）。"""
    x1, y1, x2, y2 = [int(round(float(v))) for v in box]
    fh, fw = frame_bgr.shape[:2]
    pl = max(0, -x1)
    pt = max(0, -y1)
    pr = max(0, x2 - fw)
    pb = max(0, y2 - fh)
    if pl or pt or pr or pb:
        padded = cv2.copyMakeBorder(frame_bgr, pt, pb, pl, pr, cv2.BORDER_REPLICATE)
        return padded[y1 + pt : y2 + pt, x1 + pl : x2 + pl]
    return frame_bgr[y1:y2, x1:x2]


def build_landmark_mouth_mask(
    crop_h: int,
    crop_w: int,
    lm_rel: tuple[float, float, float, float, float],
) -> np.ndarray:
    """根据该帧真实鼻尖与嘴角比例生成紧贴下颌与嘴周的平滑羽化掩码。

    ``lm_rel`` 为 ``(nx_r, ny_r, mx_r, my_r, mw_r)`` 归一化坐标。
    """
    _nx_r, ny_r, mx_r, my_r, mw_r = lm_rel
    mask = np.zeros((crop_h, crop_w), dtype=np.float32)
    top_y = float(np.clip(ny_r + 0.045, 0.54, 0.66))
    bot_y = float(np.clip(my_r + 0.22, 0.86, 0.95))
    half_w = float(np.clip(mw_r * 0.94, 0.27, 0.39))
    cx = float(np.clip(mx_r, 0.30, 0.70))

    pts = np.array(
        [
            [int(crop_w * max(0.10, cx - half_w)), int(crop_h * top_y)],
            [int(crop_w * min(0.90, cx + half_w)), int(crop_h * top_y)],
            [int(crop_w * min(0.88, cx + half_w * 0.95)), int(crop_h * (top_y + 0.45 * (bot_y - top_y)))],
            [int(crop_w * min(0.80, cx + half_w * 0.58)), int(crop_h * (bot_y - 0.04))],
            [int(crop_w * cx), int(crop_h * bot_y)],
            [int(crop_w * max(0.20, cx - half_w * 0.58)), int(crop_h * (bot_y - 0.04))],
            [int(crop_w * max(0.12, cx - half_w * 0.95)), int(crop_h * (top_y + 0.45 * (bot_y - top_y)))],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(mask, [pts], 1.0)
    k = max(5, int(min(crop_h, crop_w) * 0.07) | 1)
    blurred = cv2.GaussianBlur(mask, (k, k), 0)
    eye_guard = int(crop_h * max(0.50, min(0.62, ny_r + 0.01)))
    blurred[:eye_guard, :] = 0.0
    peak = float(blurred.max())
    if peak > 1e-5:
        blurred = np.clip(blurred / peak, 0.0, 1.0)
    return blurred.astype(np.float32)


def build_oval_lower_mask(crop_h: int, crop_w: int) -> np.ndarray:
    """生成仅覆盖嘴周与下颌内缘、绝不越过双颊外边缘或碰触衣领的羽化掩码。"""
    mask = np.zeros((crop_h, crop_w), dtype=np.float32)
    pts = np.array(
        [
            [int(crop_w * 0.14), int(crop_h * 0.57)],
            [int(crop_w * 0.86), int(crop_h * 0.57)],
            [int(crop_w * 0.82), int(crop_h * 0.74)],
            [int(crop_w * 0.68), int(crop_h * 0.90)],
            [int(crop_w * 0.50), int(crop_h * 0.94)],
            [int(crop_w * 0.32), int(crop_h * 0.90)],
            [int(crop_w * 0.18), int(crop_h * 0.74)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(mask, [pts], 1.0)

    k = max(5, int(min(crop_h, crop_w) * 0.09) | 1)
    blurred = cv2.GaussianBlur(mask, (k, k), 0)
    # 严格保护上半脸（眼镜/眼睛/鼻梁）像素原样保留
    eye_guard = int(crop_h * 0.50)
    blurred[:eye_guard, :] = 0.0
    peak = float(blurred.max())
    if peak > 1e-5:
        blurred = np.clip(blurred / peak, 0.0, 1.0)
    return blurred.astype(np.float32)


def _color_match_lab(
    src_bgr: np.ndarray, dst_bgr: np.ndarray, alpha: np.ndarray, *, stable: bool = False
) -> np.ndarray:
    """在掩码过渡环带用 LAB 色彩空间对齐明暗与肤色分布，消除低频色差台阶。"""
    ring = (alpha > 0.05) & (alpha < 0.75)
    if int(ring.sum()) < 50:
        return src_bgr
    s_lab = cv2.cvtColor(src_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    d_lab = cv2.cvtColor(dst_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    if stable:
        # 环带内逐像素估计色偏，避免嘴角或牙齿进入采样区时整张嘴的对比度忽高忽低。
        shift = np.median(d_lab[ring] - s_lab[ring], axis=0)
        shift = np.clip(shift, [-7, -4, -4], [7, 4, 4]).astype(np.float32)
        corrected = np.clip(s_lab + shift, 0, 255).astype(np.uint8)
        return cv2.cvtColor(corrected, cv2.COLOR_LAB2BGR)
    out = s_lab.copy()
    for ch in range(3):
        s_vals = s_lab[:, :, ch][ring]
        d_vals = d_lab[:, :, ch][ring]
        sm, ss = float(s_vals.mean()), float(s_vals.std()) + 1e-5
        dm, ds = float(d_vals.mean()), float(d_vals.std()) + 1e-5
        ratio = float(np.clip(ds / ss, 0.85, 1.15))
        out[:, :, ch] = (s_lab[:, :, ch] - sm) * ratio + dm
    return cv2.cvtColor(np.clip(out, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR)


def _laplacian_blend(src_bgr: np.ndarray, dst_bgr: np.ndarray, alpha: np.ndarray, *, levels: int = 4) -> np.ndarray:
    """多频段拉普拉斯金字塔融合：低频肤色无缝过渡 + 高频唇齿细节锐利。"""
    h0, w0 = src_bgr.shape[:2]
    while levels > 0 and (min(h0, w0) >> levels) < 4:
        levels -= 1
    if levels <= 0:
        return cv2.blendLinear(src_bgr, dst_bgr, alpha, 1.0 - alpha).astype(np.uint8)

    mult = 1 << levels
    ph = (mult - (h0 % mult)) % mult
    pw = (mult - (w0 % mult)) % mult
    s = cv2.copyMakeBorder(src_bgr, 0, ph, 0, pw, cv2.BORDER_REFLECT_101).astype(np.float32)
    d = cv2.copyMakeBorder(dst_bgr, 0, ph, 0, pw, cv2.BORDER_REFLECT_101).astype(np.float32)
    a = cv2.copyMakeBorder(alpha, 0, ph, 0, pw, cv2.BORDER_REFLECT_101).astype(np.float32)

    gp_s, gp_d, gp_a = [s], [d], [a]
    for _ in range(levels):
        gp_s.append(cv2.pyrDown(gp_s[-1]))
        gp_d.append(cv2.pyrDown(gp_d[-1]))
        gp_a.append(cv2.pyrDown(gp_a[-1]))

    lp_s = [gp_s[levels]]
    lp_d = [gp_d[levels]]
    for i in range(levels, 0, -1):
        up_s = cv2.pyrUp(gp_s[i], dstsize=(gp_s[i - 1].shape[1], gp_s[i - 1].shape[0]))
        up_d = cv2.pyrUp(gp_d[i], dstsize=(gp_d[i - 1].shape[1], gp_d[i - 1].shape[0]))
        lp_s.append(gp_s[i - 1] - up_s)
        lp_d.append(gp_d[i - 1] - up_d)

    blended_pyr = []
    for i, (ls, ld) in enumerate(zip(lp_s, lp_d)):
        ga = gp_a[levels - i][..., None]
        blended_pyr.append(ls * ga + ld * (1.0 - ga))

    out = blended_pyr[0]
    for i in range(1, len(blended_pyr)):
        out = cv2.pyrUp(out, dstsize=(blended_pyr[i].shape[1], blended_pyr[i].shape[0])) + blended_pyr[i]
    return np.clip(out[:h0, :w0], 0, 255).astype(np.uint8)


def _rest_confidence(frame: np.ndarray, landmarks: np.ndarray | tuple[float, ...]) -> float:
    """底片张嘴时不回贴原嘴。用唇线暗带相对嘴宽的厚度作保守估计。"""
    _, _, x1, y1, x2, y2 = (float(v) for v in landmarks[:6])
    width = abs(x2 - x1)
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    if width < 20:
        return 0.0
    left, right = round(cx - width * 0.22), round(cx + width * 0.22)
    top, bottom = round(cy - width * 0.18), round(cy + width * 0.21)
    if left < 0 or top < 0 or bottom > frame.shape[0] or right > frame.shape[1]:
        return 0.0
    # 与本帧唇周亮度比较。红通道受唇色干扰较少，取列中位数以容忍头部倾斜。
    red = frame[top:bottom, left:right, 2]
    reference = float(np.percentile(red, 80))
    if reference < 24:
        return 0.0
    thickness = float(np.median((red < 0.50 * reference).sum(axis=0))) / width
    return float(np.clip((0.08 - thickness) / 0.045, 0, 1))


def paste_face_seamless(
    frame_bgr: np.ndarray,
    gen_face_256_bgr: np.ndarray,
    box: tuple[int, int, int, int] | np.ndarray,
    mask_cache: dict[tuple[int, int], np.ndarray],
    *,
    lm: np.ndarray | tuple[float, ...] | None = None,
    enhance: bool = False,
    activity: float = 1.0,
) -> np.ndarray:
    """将 MuseTalk 生成的 256x256 下半脸通过 LAB 校色 + 拉普拉斯金字塔无缝贴回原帧。"""
    if enhance and activity < 1.0 and lm is not None and len(lm) >= 6:
        activity = 1.0 - (1.0 - activity) * _rest_confidence(frame_bgr, lm)
        if activity <= 0:
            return frame_bgr
    out = frame_bgr.copy()
    fh, fw = out.shape[:2]
    x1, y1, x2, y2 = [int(round(float(v))) for v in box]
    cw, ch = x2 - x1, y2 - y1
    if cw <= 0 or ch <= 0:
        return out

    if lm is not None and len(lm) >= 6:
        nx, ny, rmx, rmy, lmx, lmy = [float(v) for v in lm[:6]]
        lm_rel = (
            (nx - x1) / cw,
            (ny - y1) / ch,
            ((rmx + lmx) * 0.5 - x1) / cw,
            ((rmy + lmy) * 0.5 - y1) / ch,
            abs(lmx - rmx) / cw,
        )
        alpha = build_landmark_mouth_mask(ch, cw, lm_rel)
    else:
        alpha = mask_cache.get((ch, cw))
        if alpha is None:
            alpha = build_oval_lower_mask(ch, cw)
            mask_cache[(ch, cw)] = alpha

    src = cv2.resize(gen_face_256_bgr, (cw, ch), interpolation=cv2.INTER_CUBIC)
    blur_s = cv2.GaussianBlur(src, (0, 0), 1.0)
    src = cv2.addWeighted(src, 1.18, blur_s, -0.18, 0)
    dst = _crop_padded(out, (x1, y1, x2, y2))
    src = _color_match_lab(src, dst, alpha, stable=enhance)
    blended = _laplacian_blend(src, dst, alpha, levels=4)
    if enhance:
        # 拉普拉斯低频分量会越过掩码。限制在过渡带内，保留原鼻翼、外颊和下巴边缘。
        mix = np.minimum(1.0, alpha * 3.0)[..., None] * activity
        blended = np.rint(dst + mix * (blended.astype(np.float32) - dst)).astype(np.uint8)

    vx1, vy1 = max(0, x1), max(0, y1)
    vx2, vy2 = min(fw, x2), min(fh, y2)
    if vx2 > vx1 and vy2 > vy1:
        out[vy1:vy2, vx1:vx2] = blended[vy1 - y1 : vy2 - y1, vx1 - x1 : vx2 - x1]
    return out


def pingpong_indices(frame_count: int) -> list[int]:
    """生成头尾无缝衔接的往返循环帧序列：[0, ..., M-1, M-2, ..., 1]。"""
    if frame_count <= 1:
        return [0]
    if frame_count == 2:
        return [0, 1]
    return list(range(frame_count)) + list(range(frame_count - 2, 0, -1))


def validate_face_in_video(video_path: Path) -> bool:
    """抽样检查底片视频首/中/尾最多 5 帧，确认存在清晰正脸。"""
    models = face_mod.ensure_models()
    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        return False
    try:
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        if total <= 0:
            indices = [0]
        else:
            count = min(5, total)
            indices = sorted({int(round(i * (total - 1) / max(1, count - 1))) for i in range(count)})
        for idx in indices:
            cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            if detect_face_crop_box(frame, models["detector"]) is not None:
                return True
        return False
    finally:
        cap.release()


def _read_image_bgr(path: Path) -> np.ndarray:
    img = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"无法读取分身人像照：{path.name}")
    return _even_limit_frame(img)


def _read_video_frames(path: Path, max_frames: int = _MAX_BASE_FRAMES) -> list[np.ndarray]:
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        raise ValueError(f"无法读取底片视频：{path.name}")
    frames: list[np.ndarray] = []
    try:
        while len(frames) < max_frames:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            frames.append(_even_limit_frame(frame))
    finally:
        cap.release()
    if not frames:
        raise ValueError("底片视频中未读取到有效画面帧")
    return frames


class _SequentialFrames(Sequence):
    """顺序解码底片。缓存命中时只读取本段需要的帧，首次分析时从头重读。"""

    def __init__(self, cap: cv2.VideoCapture, count: int):
        self.cap = cap
        self.count = count
        self.last_index = -1
        self.last_frame: np.ndarray | None = None

    def __len__(self) -> int:
        return self.count

    def __getitem__(self, index: int) -> np.ndarray:
        if not 0 <= index < self.count:
            raise IndexError(index)
        if self.last_frame is not None and self.last_index == index:
            return self.last_frame
        if index != self.last_index + 1 and not self.cap.set(cv2.CAP_PROP_POS_FRAMES, index):
            raise ValueError("底片帧定位失败，请重新上传视频")
        ok, frame = self.cap.read()
        if not ok or frame is None:
            raise ValueError(f"底片第 {index + 1} 帧无法读取，请重新上传视频")
        self.last_frame = _even_limit_frame(frame)
        self.last_index = index
        return self.last_frame


def _open_video_frames(path: Path, required: int, stack: ExitStack) -> Sequence[np.ndarray]:
    cap = cv2.VideoCapture(str(path))
    stack.callback(cap.release)
    count = min(int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0), _MAX_BASE_FRAMES)
    if count >= required:
        return _SequentialFrames(cap, count)
    # 长配音往返复用时需反向读帧。保留列表，避免每一帧都从关键帧重新解码。
    cap.release()
    return _read_video_frames(path)


def _probe_video_duration(path: Path) -> tuple[bool, bool, float]:
    res = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,duration",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        raise ValueError("数字分身输出文件校验失败")
    info = json.loads(res.stdout or "{}")
    streams = info.get("streams") or []
    has_video = any(s.get("codec_type") == "video" for s in streams)
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    dur = 0.0
    raw = (info.get("format") or {}).get("duration")
    try:
        if raw and float(raw) > 0:
            dur = float(raw)
    except (TypeError, ValueError):
        dur = 0.0
    return has_video, has_audio, dur


def _load_or_build_video_latents(
    pipe,
    frames: Sequence[np.ndarray],
    source_path: Path,
    detector_path: Path,
    cache_dir: Path | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """为底片视频每一帧准备 (M, 8, 32, 32) float16 latent、零相位平滑人脸框和关键点，支持磁盘缓存复用。"""
    import mlx.core as mx
    from scipy.ndimage import gaussian_filter1d

    h, w = frames[0].shape[:2]
    stat = source_path.stat()
    sig = np.array([_LATENT_CACHE_VERSION, int(stat.st_size), int(stat.st_mtime_ns), len(frames), w, h], dtype=np.int64)
    cache_file = (cache_dir / "avatar_base_latents.npz") if cache_dir else None

    if cache_file and cache_file.is_file():
        try:
            with np.load(cache_file) as data:
                if (
                    np.array_equal(data["sig"], sig)
                    and len(data["boxes"]) == len(frames)
                    and "lms" in data
                    and len(data["lms"]) == len(frames)
                ):
                    return data["latents"], data["boxes"], data["lms"]
        except Exception:
            pass

    scale = min(1.0, 640.0 / float(max(h, w, 1)))
    sw = max(32, int(round(w * scale)))
    sh = max(32, int(round(h * scale)))
    try:
        cv2.utils.logging.setLogLevel(cv2.utils.logging.LOG_LEVEL_ERROR)
    except AttributeError:
        pass
    det = cv2.FaceDetectorYN.create(str(detector_path), "", (sw, sh), 0.45, 0.3, 5000)

    raw_boxes: list[np.ndarray | None] = []
    raw_lms: list[np.ndarray | None] = []
    last_feat: tuple[np.ndarray, np.ndarray] | None = None
    first_feat: tuple[np.ndarray, np.ndarray] | None = None

    for frame in frames:
        feat = detect_face_features(frame, detector_path, detector=det)
        if feat is not None:
            if first_feat is None:
                first_feat = feat
            last_feat = feat
            raw_boxes.append(feat[0])
            raw_lms.append(feat[1])
        elif last_feat is not None:
            raw_boxes.append(last_feat[0])
            raw_lms.append(last_feat[1])
        else:
            raw_boxes.append(None)
            raw_lms.append(None)

    if first_feat is None:
        raise ValueError("底片视频中未检测到清晰正脸，请确保人物正面面对镜头且光线均匀")

    # 首帧漏检用后续首个有效检测回填
    filled_boxes = np.stack([first_feat[0] if b is None else b for b in raw_boxes], axis=0)
    filled_lms = np.stack([first_feat[1] if l is None else l for l in raw_lms], axis=0)

    if len(frames) >= 5:
        smooth_boxes = gaussian_filter1d(filled_boxes, sigma=2.0, axis=0, mode="nearest")
        smooth_lms = gaussian_filter1d(filled_lms, sigma=2.0, axis=0, mode="nearest")
    else:
        smooth_boxes = filled_boxes
        smooth_lms = filled_lms

    boxes_arr = np.round(smooth_boxes).astype(np.int32)
    lms_arr = smooth_lms.astype(np.float32)

    latents_list: list[np.ndarray] = []
    for idx, frame in enumerate(frames):
        crop_raw = _crop_padded(frame, boxes_arr[idx])
        crop = cv2.resize(crop_raw, (256, 256), interpolation=cv2.INTER_AREA)
        lat = pipe.get_latents_for_unet(crop)
        latents_list.append(np.array(lat[0], dtype=np.float16))
        if (idx + 1) % 50 == 0 and hasattr(mx, "clear_cache"):
            mx.clear_cache()

    latents_arr = np.stack(latents_list, axis=0)

    if cache_file:
        try:
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            with artifact_path(cache_file) as tmp_npz:
                np.savez(tmp_npz, sig=sig, latents=latents_arr, boxes=boxes_arr, lms=lms_arr)
        except Exception:
            pass

    return latents_arr, boxes_arr, lms_arr


def _start_ffmpeg_mux_pipe(
    width: int, height: int, fps: int, audio_wav: Path, out_mp4: Path, *, enhance: bool = False
) -> subprocess.Popen:
    return subprocess.Popen(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "bgr24",
            "-s",
            f"{width}x{height}",
            "-r",
            str(fps),
            "-i",
            "pipe:0",
            "-i",
            str(audio_wav),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-vf",
            "format=yuv420p" if enhance else "fps=30,format=yuv420p",
            "-c:v",
            "libx264",
            "-preset",
            "fast" if enhance else "veryfast",
            "-crf",
            "16" if enhance else "19",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            str(out_mp4),
        ],
        stdin=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


def generate_local_avatar_video(
    source_path: Path,
    audio_wav: Path,
    out_mp4: Path,
    *,
    fps: int = BASE_VIDEO_FPS,
    batch_size: int = 4,
    repo_id: str | None = None,
    cache_dir: Path | None = None,
    enhance: bool = False,
) -> dict:
    """增强模式保持模型原生帧率，经典模式沿用 30fps 封装。"""
    status = local_avatar_status(repo_id)
    if not status["available"]:
        raise RuntimeError(status["reason"] or "本机不支持本地数字分身推理")
    if not source_path.is_file():
        raise ValueError(f"找不到数字分身底片：{source_path.name}")
    if not audio_wav.is_file():
        raise ValueError(f"找不到配音音频：{audio_wav.name}")

    suffix = source_path.suffix.lower()
    if suffix in _IMAGE_SUFFIXES:
        source_kind = "image"
    elif suffix in _VIDEO_SUFFIXES:
        source_kind = "video"
    else:
        raise ValueError(f"不支持的分身底片格式：{suffix}")

    models = face_mod.ensure_models()
    t0 = time.monotonic()

    with _GPU_LOCK, ExitStack() as stack:
        import mlx.core as mx

        pipe = get_pipeline(repo_id)
        waveform = load_audio_16k_mono(audio_wav)
        chunks = pipe.extract_audio_chunks(waveform, fps=fps)
        n_frames = int(chunks.shape[0])
        if n_frames <= 0:
            raise ValueError("音频过短，无法生成口型同步视频")
        activity = mouth_activity(waveform, n_frames, fps) if enhance else np.ones(n_frames)

        if source_kind == "image":
            base_img = _read_image_bgr(source_path)
            h, w = base_img.shape[:2]
            feat = detect_face_features(base_img, models["detector"])
            if feat is None:
                raise ValueError("人像照中未检测到清晰人脸，请上传正面半身照或重新拍照")
            box = tuple(int(round(float(v))) for v in feat[0])
            img_lm = feat[1]
            crop = cv2.resize(_crop_padded(base_img, box), (256, 256), interpolation=cv2.INTER_AREA)
            ref_lat = pipe.get_latents_for_unet(crop)
            frames: Sequence[np.ndarray] | None = None
            latents_arr = None
            boxes_arr = None
            lms_arr = None
            cycle = None
        else:
            frames = _open_video_frames(source_path, n_frames, stack)
            h, w = frames[0].shape[:2]
            latents_arr, boxes_arr, lms_arr = _load_or_build_video_latents(
                pipe, frames, source_path, models["detector"], cache_dir
            )
            cycle = pingpong_indices(len(frames))
            base_img = None
            box = None
            img_lm = None
            ref_lat = None

        mask_cache: dict[tuple[int, int], np.ndarray] = {}
        out_mp4.parent.mkdir(parents=True, exist_ok=True)
        with artifact_path(out_mp4) as temp_mp4:
            proc = _start_ffmpeg_mux_pipe(w, h, fps, audio_wav, temp_mp4, enhance=enhance)
            stderr_bytes = b""
            try:
                assert proc.stdin is not None
                for start in range(0, n_frames, max(1, batch_size)):
                    end = min(n_frames, start + max(1, batch_size))
                    cur_b = end - start
                    aud_b = chunks[start:end]

                    if source_kind == "image":
                        assert ref_lat is not None and base_img is not None and box is not None
                        lat_b = mx.repeat(ref_lat, cur_b, axis=0)
                        gen_faces = pipe.generate_faces_batch(lat_b, aud_b)
                        for bi in range(cur_b):
                            comp = paste_face_seamless(
                                base_img, gen_faces[bi], box, mask_cache, lm=img_lm,
                                enhance=enhance, activity=float(activity[start + bi]),
                            )
                            proc.stdin.write(np.ascontiguousarray(comp).tobytes())
                    else:
                        assert (
                            frames is not None
                            and latents_arr is not None
                            and boxes_arr is not None
                            and lms_arr is not None
                            and cycle is not None
                        )
                        frame_ids = [cycle[(start + bi) % len(cycle)] for bi in range(cur_b)]
                        lat_b = mx.array(latents_arr[frame_ids])
                        gen_faces = pipe.generate_faces_batch(lat_b, aud_b)
                        for bi, fid in enumerate(frame_ids):
                            bx = tuple(int(v) for v in boxes_arr[fid])
                            comp = paste_face_seamless(
                                frames[fid], gen_faces[bi], bx, mask_cache, lm=lms_arr[fid],
                                enhance=enhance, activity=float(activity[start + bi]),
                            )
                            proc.stdin.write(np.ascontiguousarray(comp).tobytes())

                    if end % 100 < batch_size and hasattr(mx, "clear_cache"):
                        mx.clear_cache()

                proc.stdin.close()
                proc.stdin = None
                stderr_bytes = proc.stderr.read() if proc.stderr else b""
                ret = proc.wait()
                if ret != 0:
                    raise RuntimeError(
                        f"本地数字分身合成封装失败（ffmpeg code={ret}）：{stderr_bytes.decode('utf-8', 'ignore')[:240]}"
                    )
            finally:
                if proc.stdin is not None:
                    try:
                        proc.stdin.close()
                    except Exception:
                        pass
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                if hasattr(mx, "clear_cache"):
                    mx.clear_cache()

        has_video, has_audio, final_dur = _probe_video_duration(out_mp4)
        if not has_video or not has_audio or final_dur < 0.4:
            out_mp4.unlink(missing_ok=True)
            raise ValueError("本地数字分身视频生成异常或有效时长过短")

    elapsed = time.monotonic() - t0
    return {
        "asset": out_mp4.name,
        "hasVideo": True,
        "durationSec": round(final_dur, 2),
        "sourceKind": source_kind,
        "frames": n_frames,
        "elapsedSec": round(elapsed, 2),
    }

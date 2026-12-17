"""只从当前口播项目的原始素材选底图，不使用已排字的封面、MG 或合并轨道。"""
from __future__ import annotations

import hashlib
import math
import re
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

import cv2
import numpy as np
from PIL import Image, ImageOps, PngImagePlugin

from .. import face
from ..artifacts import artifact_path

Box = tuple[float, float, float, float]
_MAX_SIDE = 1920
_SAMPLES = 8
_VERSION = "cover-selector-v1"
_SEGMENT_ID = re.compile(r"[A-Za-z0-9_-]{1,32}")
# 限制并行解码的内存开销。同一项目同一类缓存的读写始终在同一把锁下。
_VIDEO_LOCKS = {"recording": Lock(), "broll": Lock()}


@dataclass
class Source:
    name: str
    image: Image.Image | None
    faces: list[Box]
    fingerprint: str


def _detector():
    """只加载已缓存的 YuNet，不触发下载或加载人脸识别模型。"""
    model = face.MODEL_DIR / face.MODELS["detector"][0]
    try:
        if model.is_file() and model.stat().st_size > 100_000:
            detector = cv2.FaceDetectorYN.create(str(model), "", (320, 320), 0.65, 0.3, 5000)
            return detector, str(model.stat().st_mtime_ns)
    except (OSError, cv2.error, AttributeError):
        pass
    return None, "no-detector"


def _resize(frame: np.ndarray, limit: int) -> np.ndarray:
    height, width = frame.shape[:2]
    scale = limit / max(height, width)
    if scale >= 1:
        return frame
    size = max(1, round(width * scale)), max(1, round(height * scale))
    return cv2.resize(frame, size, interpolation=cv2.INTER_AREA)


def _faces(frame: np.ndarray, detector) -> tuple[list[Box], float]:
    """在缩略图上检测，输出按面积降序的归一化人脸框及主脸侧转量。"""
    height, width = frame.shape[:2]
    if detector is None or min(height, width) < 32:
        return [], 0.0
    try:
        detector.setInputSize((width, height))
        _, rows = detector.detect(frame)
    except cv2.error:
        return [], 0.0
    if rows is None:
        return [], 0.0
    found = []
    for row in rows:
        x, y, w, h = map(float, row[:4])
        x0, y0 = max(0.0, x / width), max(0.0, y / height)
        x1, y1 = min(1.0, (x + w) / width), min(1.0, (y + h) / height)
        if x1 > x0 and y1 > y0:
            found.append(((x1 - x0) * (y1 - y0), (x0, y0, x1, y1), abs(face.yaw(row))))
    found.sort(key=lambda item: item[0], reverse=True)
    return [box for _, box, _ in found], found[0][2] if found else 0.0


def _score(frame: np.ndarray, faces: list[Box], yaw: float, portrait: bool) -> float:
    """人像优先比较脸部清晰度、曝光和朝向，产品或无人脸画面比较整帧。"""
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    bonus = 0.0
    if portrait and faces:
        h, w = gray.shape
        x0, y0, x1, y1 = faces[0]
        region = gray[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)]
        if min(region.shape) >= 16:
            gray = region
            bonus = min(1.0, (y1 - y0) / 0.28) * max(0.0, 1.0 - yaw) * 0.5
    # 限制高频噪点的加分，压低接近全黑、全白的过场帧。
    sharpness = min(1.0, math.log1p(cv2.Laplacian(gray, cv2.CV_64F).var()) / 7.0)
    exposure = 1.0 - abs(float(gray.mean()) - 128.0) / 128.0
    return (0.4 + 0.6 * sharpness + bonus) * exposure


def _best_frame(path: Path, detector, portrait: bool) -> Image.Image | None:
    cap = cv2.VideoCapture(str(path))
    best = None
    best_score = -1.0
    try:
        if not cap.isOpened():
            return None
        count = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
        count = int(count) if math.isfinite(count) and count > 0 else 0
        # 在每个时间段的中点取样，避免起止位置。帧数未知或很短时顺序读取。
        for i in range(min(_SAMPLES, count or _SAMPLES)):
            if count > _SAMPLES:
                index = int((i + 0.5) * count / _SAMPLES)
                cap.set(cv2.CAP_PROP_POS_FRAMES, index)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            small = _resize(frame, 640)
            boxes, yaw = _faces(small, detector) if portrait else ([], 0.0)
            score = _score(small, boxes, yaw, portrait)
            if score > best_score:
                best = _resize(frame, _MAX_SIDE)
                best_score = score
    finally:
        cap.release()
    return Image.fromarray(cv2.cvtColor(best, cv2.COLOR_BGR2RGB)) if best is not None else None


def _video_image(path: Path, kind: str, fingerprint: str, detector) -> Image.Image | None:
    # 每项目至多两张缓存，内容摘要和底图一并原子替换，换文案或比例无需重抽。
    cache = path.parent / f".cover_{kind}.png"
    with _VIDEO_LOCKS[kind]:
        if not cache.is_symlink() and cache.is_file():
            try:
                with Image.open(cache) as img:
                    if img.info.get("fingerprint") == fingerprint and max(img.size) <= _MAX_SIDE:
                        return img.convert("RGB")
            except (OSError, ValueError, Image.DecompressionBombError):
                pass
        image = _best_frame(path, detector, kind == "recording")
        if image is not None and not cache.is_symlink():
            info = PngImagePlugin.PngInfo()
            info.add_text("fingerprint", fingerprint)
            # 缓存写入异常不应让已经选好的底图丢失。
            with suppress(OSError), artifact_path(cache) as tmp:
                image.save(tmp, format="PNG", pnginfo=info, compress_level=1)
        return image


def _read_source(path: Path, name: str, detector, model_version: str) -> Source | None:
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256")
    digest.update(f"{_VERSION}:{model_version}:{name}".encode())
    fingerprint = digest.hexdigest()
    if path.suffix == ".mp4":
        image = _video_image(path, name.partition(":")[0], fingerprint, detector)
        if image is None:
            return None
    else:
        with Image.open(path) as raw:
            raw.thumbnail((_MAX_SIDE, _MAX_SIDE), Image.Resampling.LANCZOS)
            image = ImageOps.exif_transpose(raw).convert("RGB")
    image.info.clear()
    frame = cv2.cvtColor(_resize(np.asarray(image), 640), cv2.COLOR_RGB2BGR)
    boxes, _ = _faces(frame, detector)
    return Source(name, image, boxes, fingerprint)


def select_sources(work: Path, segments: list[dict], source: str) -> dict[str, Source]:
    """手选时所有模板复用指定素材。自动模式跳过失效素材，允许纯文字兜底。"""
    if work.is_symlink():
        raise ValueError("无效的口播素材目录")
    by_id = {
        s["id"]: s for s in segments
        if isinstance(s, dict) and isinstance(s.get("id"), str) and _SEGMENT_ID.fullmatch(s["id"])
    }
    paths = {"portrait": ["avatar_portrait.png"], "upload": ["cover_source.png"]}
    for ident, seg in by_id.items():
        # 只从当前段落明确使用的素材取封面，旧项目未传引用时沿用按文件名探测。
        recording = f"seg_{ident}_rec.mp4"
        paths[f"recording:{ident}"] = [recording] if seg.get("recordingAsset", recording) == recording else []
        paths[f"broll:{ident}"] = [
            name for name in (f"seg_{ident}_broll.png", f"seg_{ident}_broll.mp4")
            if seg.get("brollAsset", name) == name
        ]
    if not isinstance(source, str) or (source != "auto" and source not in paths):
        raise ValueError("无效的封面素材来源")
    detector, model_version = _detector()

    def load(name: str) -> Source | None:
        for filename in paths[name]:
            path = work / filename
            if path.is_symlink() or not path.is_file():
                continue
            try:
                item = _read_source(path, name, detector, model_version)
                if item is not None:
                    return item
            except (OSError, ValueError, Image.DecompressionBombError, cv2.error):
                continue
        return None

    if source != "auto":
        chosen = load(source)
        if chosen is None:
            raise ValueError("指定的封面素材缺失或无法读取，请重新选择")
        return dict.fromkeys(("portrait", "product", "metric"), chosen)

    def first(kind: str) -> Source | None:
        for ident in by_id:
            item = load(f"{kind}:{ident}")
            if item is not None:
                return item
        return None

    text = Source("text", None, [], _VERSION)
    portrait = load("portrait") or first("recording")
    product = first("broll")
    return {
        "portrait": portrait or product or text,
        "product": product or portrait or text,
        "metric": product or text,
    }

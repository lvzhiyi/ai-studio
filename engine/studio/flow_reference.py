"""本机已确认的本人起始帧。只保存原图地址与摘要，不传输照片、路径或摘要。"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

import cv2
import numpy as np

PROFILE = Path.home() / ".config" / "ai-studio" / "presenter.json"


def _read_image(path: Path) -> tuple[str, np.ndarray]:
    data = path.read_bytes()
    image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None or min(image.shape[:2]) < 180:
        raise ValueError("无法读取本人首帧原图，请核对照片")
    return hashlib.sha256(data).hexdigest(), cv2.resize(image, (320, 180), interpolation=cv2.INTER_AREA)


def set_reference(image: Path) -> None:
    original = image.expanduser().resolve(strict=True)
    digest, _ = _read_image(original)
    PROFILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with NamedTemporaryFile("w", dir=PROFILE.parent, delete=False) as tmp:
        json.dump({"source": str(original), "sha256": digest}, tmp)
    Path(tmp.name).replace(PROFILE)


def approved_frame() -> np.ndarray | None:
    if not PROFILE.exists():
        return None
    try:
        profile = json.loads(PROFILE.read_text())
        digest, reference = _read_image(Path(profile["source"]))
        if digest == profile["sha256"]:
            return reference
    except (OSError, KeyError, ValueError, TypeError, cv2.error):
        pass
    raise ValueError("本机已确认的本人首帧已变化或不可用，请重新指定原图")


def check_start_frame(path: Path, reference: np.ndarray | None) -> None:
    """容许同图缩放和视频压缩误差。只核对起始画面，不做身份识别。"""
    if reference is None:
        return
    video = cv2.VideoCapture(str(path))
    try:
        ok, frame = video.read()
    finally:
        video.release()
    if not ok:
        raise ValueError("无法读取出镜视频首帧")
    sampled = cv2.resize(frame, (320, 180), interpolation=cv2.INTER_AREA)
    delta = cv2.absdiff(sampled, reference)
    # 同时核对中心人物区域，防止大片相同背景掩盖人物变化。
    if delta.mean() > 9 or delta[15:140, 100:220].mean() > 12:
        raise ValueError("出镜镜头与已确认的本人首帧不匹配，请核对 Flow 的起始帧及裁剪位置")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path, help="已确认的本人首帧原图")
    set_reference(parser.parse_args().image)
    print("本机本人首帧已记录")

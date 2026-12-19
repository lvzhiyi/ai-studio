"""长篇讲解验收。工坊合成与本地回填共用有效出镜时钟。"""
from __future__ import annotations

import json
import math
import subprocess
from pathlib import Path

import cv2
import numpy as np

from . import flow_reference
from .cover import selector

MIN_FILM_SEC = 180
MIN_PRESENTER_SEC = 40


def _visible_source_frames(fps: int, visible: np.ndarray, pieces: list[tuple[float, float, int]]) -> np.ndarray:
    """把输出帧反投影到原片。定格无源时长，慢放、重叠采样最多按原时长计。"""
    indices = []
    pos = 0
    for start, end, size in pieces:
        span = round((end - start) * fps)
        if span > 0:
            part = np.flatnonzero(visible[pos:pos + size])
            indices.append(round(start * fps) + part * span // size)
        pos += size
    if pos != len(visible):
        raise ValueError("出镜剪辑时码与实际帧数不符")
    return np.unique(np.concatenate(indices)) if indices else np.array([], dtype=int)


def _blocks(path: Path, fps: int, frames: int):
    """逐半秒读人像轨，不叠加字幕或演示，不将最后一帧延展到目标长度。"""
    cmd = [
        "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-threads", "2", "-i", str(path),
        "-an", "-vf", f"fps={fps}:round=up,scale=320:180:flags=area", "-frames:v", str(frames),
        "-pix_fmt", "bgr24", "-f", "rawvideo", "-",
    ]
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            while raw := proc.stdout.read(180 * 320 * 3 * (fps // 2)):
                if len(raw) % (180 * 320 * 3):
                    raise ValueError("出镜原片画面不完整")
                yield np.frombuffer(raw, dtype=np.uint8).reshape(-1, 180, 320, 3)
            if proc.wait():
                raise ValueError("无法解码本人出镜原片")
        finally:
            if proc.poll() is None:
                proc.kill()


def _face_box(frame: np.ndarray, detector) -> tuple[slice, slice] | None:
    if detector is None:
        raise ValueError("本机缺少可用的 YuNet 人脸检测模型，无法核验出镜")
    try:
        detector.setInputSize((320, 180))
        _, faces = detector.detect(frame)
    except cv2.error as exc:
        raise ValueError("本机人脸检测器运行失败，无法核验出镜") from exc
    if faces is None or not len(faces):
        return None
    x, y, w, h = max(faces, key=lambda row: row[2] * row[3])[:4]
    return slice(max(0, int(y)), int(y + h)), slice(max(0, int(x)), int(x + w))


class PresenterAudit:
    """每部片独立使用。只统计有效版式中真实运动且未重复使用的原片帧。"""

    def __init__(self, fps: int, reference: np.ndarray | None = None):
        self.fps = fps
        self.reference = reference
        self.frames = 0
        self._detector, _ = selector._detector()
        self._seen: list[tuple[np.ndarray, set[int]]] = []

    def _usage(self, face: np.ndarray) -> set[int]:
        # 短时间序列去重，允许素材改名或重新封装。不同镜头共用一张起始帧不构成重复。
        stamp = np.stack([cv2.resize(img, (16, 16), interpolation=cv2.INTER_AREA)
                          for img in face[::3]])
        for prev, used in self._seen:
            if stamp.shape == prev.shape and cv2.absdiff(prev, stamp).mean() < 1.0:
                return used
        used = set()
        self._seen.append((stamp, used))
        return used

    def add(self, path: Path, frames: int, *, opening: bool = False, visible: np.ndarray | None = None,
            pieces: list[tuple[float, float, int]] | None = None) -> int:
        """传入出镜原片。原速剪尾只需提供目标帧数，对时镜头还需提供映射与版式可见帧。"""
        if visible is None:
            visible = np.ones(frames, dtype=bool)
        if pieces is None:
            pieces = [(0.0, frames / self.fps, frames)]
        source = _visible_source_frames(self.fps, visible, pieces)
        if opening and (not len(source) or source[0] != 0 or not visible[0]):
            raise ValueError("开场必须从本人出镜原片第一帧开始")
        if not len(source):
            return 0
        flow_reference.check_start_frame(path, self.reference)
        added = 0
        block_size = self.fps // 2
        # 同一原片剪到不同帧时，最后半秒也用同一组特征去重，实际入账仍限可见帧。
        through = (int(source[-1]) // block_size + 1) * block_size
        for i, block in enumerate(_blocks(path, self.fps, through)):
            start = i * block_size
            select = source[(source >= start) & (source < start + len(block))] - start
            if not len(select):
                continue
            box = _face_box(block[0], self._detector)
            if box is None:
                if opening and i == 0:
                    raise ValueError("开场首帧未检测到主讲人的脸，请核对起始画面")
                continue
            face = block[:, box[0], box[1]]
            if not face.size:
                continue
            # 压缩噪声、一次切换静态图，以及只有背景变化的画面均不能补出镜。
            evidence = face[select] if len(select) >= 3 else face
            changes = np.abs(np.diff(evidence.astype(np.int16), axis=0)).mean(axis=(1, 2, 3))
            if np.count_nonzero(changes > .2) < 2 or np.ptp(evidence, axis=0).mean() < 1.2:
                if opening and i == 0:
                    raise ValueError("开场首镜必须动态出镜，不能使用静帧")
                continue
            used = self._usage(face)
            added += len(set(select) - used)
            used.update(select)
        if opening and not added:
            raise ValueError("开场缺少有效的动态出镜")
        self.frames += added
        return added

    def validate(self, total_frames: int) -> float:
        duration = total_frames / self.fps
        presenter = self.frames / self.fps
        if total_frames < MIN_FILM_SEC * self.fps:
            raise ValueError(f"成片只有 {duration:.2f} 秒，至少需要 {MIN_FILM_SEC} 秒，请补充演示或讲解")
        if self.frames < MIN_PRESENTER_SEC * self.fps:
            raise ValueError(f"有效动态出镜只有 {presenter:.2f} 秒，至少需要 {MIN_PRESENTER_SEC} 秒，请补充独立的本人出镜镜头")
        return round(presenter, 3)


def check_film(path: Path, frames: int) -> float:
    """读取封装后的实际音视频流，不能用容器时长或尾部配乐补足画面。"""
    probe = subprocess.run([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,nb_frames,duration",
        "-of", "json", str(path),
    ], capture_output=True, text=True)
    try:
        streams = {s["codec_type"]: s for s in json.loads(probe.stdout)["streams"]}
        video = float(streams["video"]["duration"])
        audio = float(streams["audio"]["duration"])
        actual = int(streams["video"]["nb_frames"])
    except (KeyError, ValueError, TypeError) as exc:
        raise ValueError("无法核验成片音视频流") from exc
    if probe.returncode or actual != frames or not math.isfinite(video + audio) or abs(video - audio) > .05:
        raise ValueError("成片实际帧数或音视频时间轴不正确")
    if min(video, audio) < MIN_FILM_SEC:
        raise ValueError(f"成片实际音视频时长均需达到 {MIN_FILM_SEC} 秒")
    return video

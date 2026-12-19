"""本机个人演播室。只渲染标出的真人镜头，不保存人脸关键点或逐帧蒙版。"""
from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

from . import config

_NATIVE = Path(__file__).resolve().parent / "stage"


def validate_visuals(visuals: list, frames: int, fps: int) -> None:
    """用合成器同样的取整规则检查每一帧，禁止以原始相机作为缺口回退。"""
    cursor = 0
    for start, end, _, asset in visuals:
        left, right = round(start * fps), round(end * fps)
        if left != cursor or right <= left or (asset is not None and not asset):
            raise ValueError("演播室时间轴有空隙、重叠或无效镜头，请重新合成")
        cursor = right
    if not frames or cursor != frames:
        raise ValueError("演播室时间轴没有覆盖整条录制，请重新合成")


def prepare(work: Path) -> None:
    # 该预设的衣领与话筒位置在合成器中标定。只允许本机安装的固定模板。
    plate = config.ROOT / "models" / "live_studio" / "walnut.png"
    if not plate.is_file() or plate.is_symlink():
        raise ValueError("本机缺少暖木书房模板，请先安装个人演播室素材或关闭虚拟演播室")
    if sys.platform != "darwin":
        raise ValueError("本机虚拟演播室需要 macOS 人像处理能力")
    try:
        # 源码位于引擎内。只在私有临时目录生成和执行本次构建的工具。
        for cmd in (
            ["/usr/bin/swiftc", "-O", str(_NATIVE / "track.swift"), "-o", str(work / "track")],
            ["/usr/bin/clang++", "-std=c++17", "-O3", str(_NATIVE / "compose.cpp"), "-o", str(work / "compose")],
        ):
            subprocess.run(cmd, check=True, capture_output=True, timeout=120)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError("本机无法准备演播室处理器，请检查 Xcode 命令行工具和 macOS 版本") from exc

    try:
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-i", str(plate), "-frames:v", "1",
            "-vf", "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080",
            "-pix_fmt", "rgb24", "-f", "rawvideo", str(work / "plate.rgb"),
        ], check=True, capture_output=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError("无法读取暖木书房模板，请检查本机素材") from exc


def _pipeline(commands: list[list[str]], timeout: int) -> None:
    children: list[subprocess.Popen] = []
    deadline = time.monotonic() + timeout
    try:
        for i, command in enumerate(commands):
            source = children[-1].stdout if children else None
            child = subprocess.Popen(
                command, stdin=source or subprocess.DEVNULL,
                stdout=subprocess.PIPE if i < len(commands)-1 else subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            children.append(child)
            if source is not None:
                source.close()
        for child in reversed(children):
            child.wait(timeout=max(.1, deadline - time.monotonic()))
        if children[1].returncode == 3 or children[2].returncode == 3:
            raise ValueError("人像跟踪中断，请确保仅一人正面出镜，头顶和下巴在画面内")
        if any(child.returncode for child in children):
            raise ValueError("演播室合成失败，请检查实拍视频、系统人像处理和可用空间")
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError("本机演播室处理器不可用或超时，请检查设备和素材") from exc
    finally:
        for child in children:
            if child.stdout:
                child.stdout.close()
            if child.poll() is None:
                child.kill()
            child.wait()


def render_shot(work: Path, camera: Path, start: int, frames: int, number: int) -> Path:
    # 坐标统一为 720p；保留输入的纵横比。合成只重建画面，原声始终来自原处理片。
    target = work / f"studio-{number}.mp4"
    _pipeline([
        ["ffmpeg", "-v", "error", "-nostdin", "-threads", "2", "-ss", f"{start / 30:.8f}", "-i", str(camera),
         "-vf", "fps=30,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
         "-frames:v", str(frames), "-pix_fmt", "bgra", "-f", "rawvideo", "-"],
        [str(work / "track")],
        [str(work / "compose"), str(work / "plate.rgb"), str(frames)],
        ["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "1920x1080",
         "-r", "30", "-i", "-", "-an", "-vf", "crop=1728:972:96:16,scale=1920:1080,format=yuv420p",
         "-c:v", "libx264", "-threads", "4", "-crf", "13", "-preset", "veryfast", str(target)],
    ], timeout=max(90, frames))
    return target


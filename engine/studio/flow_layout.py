"""Flow 双轨画面编排。工坊回编和按原始帧率交付共用同一份决策与合成几何。"""
from __future__ import annotations

import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import video
from .artifacts import artifact_path
from .cover import selector

# 批量交付的双语字幕从 y=852 开始，工坊回编从 y=924 开始。共享较严格的安全区。
SAFE_BOTTOM = 840
PIP_SIZE = 320
PIP_MARGIN = 32
BADGE_HEIGHT = 72
BACKGROUND = "0x0C1117"


@dataclass(frozen=True)
class DemoAnalysis:
    corner: str | None
    dense: bool
    busy: bool
    screen_width: int = 1920
    screen_top: int = 0


def _samples(path: Path, seconds: float, *, portrait: bool = False) -> np.ndarray:
    """分析只使用小图，不依赖远端模型；上限 48 帧。截图只读一帧。"""
    still = path.suffix.lower() in {".png", ".jpg", ".jpeg"}
    limit = 1 if still else (6 if portrait else 48)
    filters = []
    if not still:
        filters.append(f"fps={min(6, limit / max(.01, seconds)):.8f}:round=up")
    filters.append("scale=320:180:flags=area:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2")
    result = subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-threads", "2", "-t", f"{seconds:.6f}",
        "-i", str(path), "-an", "-vf", ",".join(filters), "-frames:v", str(limit),
        "-pix_fmt", "bgr24", "-f", "rawvideo", "-",
    ], capture_output=True)
    if result.returncode or len(result.stdout) % (320 * 180 * 3):
        return np.empty((0, 180, 320, 3), dtype=np.uint8)
    return np.frombuffer(result.stdout, dtype=np.uint8).reshape(-1, 180, 320, 3)


def _measure(samples: np.ndarray) -> DemoAnalysis:
    if not len(samples):
        return DemoAnalysis(None, True, True)
    # 缩略图包含首尾过场。任意样本出现的字幕笔画、图标、高反差边缘、闪动均计入保护区。
    rgb = samples.astype(np.int16)
    edges = np.maximum(
        np.abs(np.diff(rgb, axis=1, prepend=rgb[:, :1])).max(axis=3),
        np.abs(np.diff(rgb, axis=2, prepend=rgb[:, :, :1])).max(axis=3),
    ) > 22
    motion = np.ptp(rgb, axis=0).max(axis=2) > 20
    dense = bool(edges.mean(axis=(1, 2)).max() > .15)
    busy = bool(motion.mean() > .28)
    # 从全屏开始试排，保留底部双语区和画中画四周至少 12 像素。演示全部等比缩放，不裁边。
    protected = edges.any(axis=0) | motion
    rows, cols = np.nonzero(protected)
    if not len(rows):
        return DemoAnalysis("bottom-right", dense, busy)
    margin = 12
    for width in range(1920, 1599, -64):
        height = width * 9 // 16
        scale = width / 320
        free = SAFE_BOTTOM - margin - (int(rows.max()) + 1) * scale
        if free < 0:
            continue
        top = min(1080 - height, int(free // 4) * 2)
        low = (rows + 1) * scale + top >= SAFE_BOTTOM - BADGE_HEIGHT - PIP_SIZE - margin
        high = rows * scale + top <= PIP_MARGIN + PIP_SIZE + BADGE_HEIGHT + margin
        left = cols * scale + (1920 - width) <= PIP_MARGIN + PIP_SIZE + margin
        right = (cols + 1) * scale >= 1920 - PIP_MARGIN - PIP_SIZE - margin
        for corner, overlap in (
            ("bottom-right", low & right), ("bottom-left", low & left),
            ("top-right", high & right), ("top-left", high & left),
        ):
            if not overlap.any():
                return DemoAnalysis(corner, dense, busy, width, top)
    return DemoAnalysis(None, dense, busy)


def inspect_demo(broll: Path, duration_sec: float) -> DemoAnalysis:
    return _measure(_samples(broll, duration_sec))


_ACTION = re.compile(r"点击|输入|拖动|打开菜单|勾选|选择文件|\b(?:click|tap|drag|type in|select|press)\b", re.I)
_COMPARE = re.compile(r"对比|相比|差别|区别|相反|一边|\b(?:compare|versus|vs|instead|difference|both|while|unlike)\b", re.I)
_SHOW = re.compile(r"看这里|注意|观察|读数|听一下|播放|\b(?:look|watch|notice|listen|see|readout|playback)\b|\d", re.I)


def choose_layout(layout: str, narration: str, analysis: DemoAnalysis | None, *, tone: str = "") -> dict:
    """有两路素材时按解说意图和实拍画面做选择。无安全角时显式画中画会腾出空间。"""
    if layout == "auto":
        if tone == "action" or _ACTION.search(narration):
            layout = "demo"
        elif tone == "closing":
            layout = "presenter"
        elif _COMPARE.search(narration):
            layout = "split"
        elif not _SHOW.search(narration) and (tone == "question" or narration.rstrip().endswith(("?", "？"))):
            layout = "presenter"
        elif analysis and analysis.dense and not analysis.corner:
            layout = "demo"
        elif _SHOW.search(narration) or (analysis and (analysis.corner or analysis.busy)):
            layout = "pip"
        else:
            layout = "split"
    if layout == "pip":
        corner = analysis.corner if analysis else None
        top = bool(corner and corner.startswith("top"))
        left = bool(corner and corner.endswith("left"))
        x = PIP_MARGIN if left else 1920 - PIP_MARGIN - PIP_SIZE
        y = PIP_MARGIN if top else SAFE_BOTTOM - BADGE_HEIGHT - PIP_SIZE
        return dict(mode="pip", corner=corner or "bottom-right", reserved=not corner,
                    screenWidth=analysis.screen_width if corner else 1544,
                    screenTop=analysis.screen_top if corner else 0,
                    badgeX=x + 34, badgeY=y + PIP_SIZE + 8)
    if layout == "split":
        return dict(mode="split", badgeX=48, badgeY=752)
    if layout in ("presenter", "demo"):
        return {"mode": layout}
    raise ValueError("无效的出镜形式")


def _portrait_crop(presenter: Path, seconds: float, w: int, h: int) -> str:
    """跟随整段主脸包围框确定固定裁切窗口，不跟着每帧检测结果左右抖动。"""
    detector, _ = selector._detector()
    boxes = []
    if detector is not None:
        for frame in _samples(presenter, seconds, portrait=True):
            faces, _ = selector._faces(frame, detector)
            if faces:
                boxes.append(faces[0])
    # 避免切掉偏侧或移动较大的脸。没有可靠位置时保留整个原画。
    if boxes:
        x0, x1 = min(b[0] for b in boxes), max(b[2] for b in boxes)
        lowest = max(b[3] for b in boxes)
        # 小窗留出额头和下巴，正面远景可收紧构图。分屏需避开肩部标识。
        height = 416 if h == PIP_SIZE and lowest < .70 and x1 - x0 < .36 else h
        width = round(height * 8 / 9) * 2
        if (x1 - x0) * width < w * .94 and (w != 554 or lowest < .67):
            cx = (x0 + x1) / 2
            return (f"scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,"
                    f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color={BACKGROUND},"
                    f"crop={w}:{h}:max(0\\,min(iw-ow\\,iw*{cx:.6f}-ow/2)):0,setsar=1")
    return (f"scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color={BACKGROUND},setsar=1")


def render_piece(presenter: Path, broll: Path, output: Path, *, plan: dict, frames: int,
                 fps: int, start_frame: int = 0) -> None:
    """按帧剪取同一个时间区间合成两路无声画面。输入已归一帧率，绝不循环补齐主持人。"""
    mode = plan["mode"]
    if mode == "split":
        # 左列是独立的人物画面，右列完整展示演示画面。两列没有交叠。
        pw, ph, px, py = 554, 1080, 0, 0
        dw, dh, dx, dy = 1360, SAFE_BOTTOM, 560, 0
    elif mode == "pip":
        pw = ph = PIP_SIZE
        px, py = plan["badgeX"] - 34, plan["badgeY"] - ph - 8
        dw, dy = plan["screenWidth"], plan["screenTop"]
        dh = SAFE_BOTTOM if plan["reserved"] else dw * 9 // 16
        dx = 1920 - dw if plan["corner"].endswith("left") else 0
    elif mode == "presenter":
        pw, ph, px, py = 1920, 1080, 0, 0
    elif mode == "demo":
        dw, dh, dx, dy = 1920, SAFE_BOTTOM, 0, 0
    else:
        raise ValueError("无效的出镜形式")

    if output.exists() or output.is_symlink():
        raise FileExistsError("混排目标已存在，请另存新文件")
    if frames < 1 or start_frame < 0 or fps not in (24, 30):
        raise ValueError("无效的出镜区间或帧率")
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-n", "-filter_complex_threads", "2",
           "-threads", "2", "-i", str(presenter)]
    if broll.suffix.lower() == ".png":
        cmd += ["-loop", "1", "-framerate", str(fps)]
    cmd += ["-threads", "2", "-i", str(broll)]
    trim = f"trim=start_frame={start_frame}:end_frame={start_frame + frames},settb=1/{fps},setpts=N,"
    filters = []
    if mode != "presenter":
        filters.append(
            f"[1:v]{trim}scale={dw}:{dh}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,"
            f"pad=1920:1080:{dx}+({dw}-iw)/2:{dy}+({dh}-ih)/2:color={BACKGROUND},setsar=1,format=yuv420p[screen]"
        )
    if mode != "demo":
        crop = _portrait_crop(presenter, (start_frame + frames) / fps, pw, ph)
        border = ",drawbox=0:0:iw:ih:0x89C9C4:t=3" if mode == "pip" else ""
        filters.append(f"[0:v]{trim}{crop},format=yuv420p{border}[host]")
    if mode in ("pip", "split"):
        divider = ",drawbox=554:0:6:1080:0x477372:t=fill" if mode == "split" else ""
        filters.append(f"[screen][host]overlay={px}:{py}:shortest=1:repeatlast=0{divider}[video]")
        result = "video"
    else:
        result = "host" if mode == "presenter" else "screen"
    with artifact_path(output) as tmp:
        video._run(cmd + [
            "-filter_complex", ";".join(filters), "-map", f"[{result}]", "-an",
            "-c:v", "libx264", "-threads", "3", "-preset", "veryfast", "-crf", "14",
            "-r", str(fps), "-video_track_timescale", "15360", "-movie_timescale", "15360",
            "-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709", str(tmp),
        ])
        check_frames(tmp, frames)


def check_frames(output: Path, frames: int) -> None:
    actual = subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames",
        "-of", "csv=p=0", str(output),
    ], text=True).strip()
    if actual != str(frames):
        raise ValueError("混排素材不足或帧率不符，请检查原声出镜和演示的实际帧数")


def render_mixed(presenter: Path, broll: Path, output: Path, *, frames: int, layout: str = "auto",
                 narration: str = "", fps: int = 24) -> dict:
    """批量导出入口。两路原片均从帧 0 起，输出 1080p 无声视频，音轨和字幕由交付方添加。"""
    if fps not in (24, 30) or frames < 1:
        raise ValueError("无效的出镜区间或帧率")
    for path in (presenter, broll):
        rate = subprocess.check_output([
            "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate",
            "-of", "csv=p=0", str(path),
        ], text=True).strip()
        if rate != f"{fps}/1":
            raise ValueError("混排导出须使用与目标帧率相同的两路视频")
    analysis = inspect_demo(broll, frames / fps) if layout in ("auto", "pip") else None
    plan = choose_layout(layout, narration, analysis)
    render_piece(presenter, broll, output, plan=plan, frames=frames, fps=fps)
    return plan

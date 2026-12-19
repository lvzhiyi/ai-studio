"""真人录制的原片、清剪和成片。只读同一工作目录内的已验证媒体。"""
from __future__ import annotations

import math
import re
import tempfile
import threading
from pathlib import Path
from uuid import uuid4

from PIL import Image, ImageDraw

from . import packaging, subtitle, video
from .artifacts import artifact_path

LIMIT = 256 * 1024 * 1024
RAW = re.compile(r"live_raw_[a-f0-9]{32}\.(mp4|mov|webm)")
EDIT = re.compile(r"live_edit_[a-f0-9]{32}\.mp4")
FILM = re.compile(r"live_film_[a-f0-9]{32}\.mp4")
BROLL = re.compile(r"seg_[a-zA-Z0-9_-]{1,32}_broll\.(png|mp4)")
_MIME = {".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm"}
FPS = 30
# MLX 与人脸处理均是重任务，避免多个真人上传同时加载模型。
_worker = threading.Lock()
_busy: set[Path] = set()
_guard = threading.Lock()


def busy(root: Path) -> bool:
    with _guard:
        return root in _busy


def run(root: Path, operation, *args) -> dict:
    # 锁跟随工作线程，浏览器断开连接时仍保护在写原片与转写中的项目。
    with _guard:
        if root in _busy:
            raise ValueError("本项目正在处理录制，请稍后再试")
        _busy.add(root)
    try:
        return operation(root, *args)
    finally:
        with _guard:
            _busy.remove(root)


def media_type(name: str) -> str | None:
    if any(regex.fullmatch(name) for regex in (RAW, EDIT, FILM)):
        return _MIME[Path(name).suffix]
    return None


def _asset(root: Path, name: object, regex: re.Pattern) -> Path:
    if not isinstance(name, str) or not regex.fullmatch(name):
        raise ValueError("真人录制素材名称无效")
    path = root / name
    if path.is_symlink() or not path.is_file():
        raise ValueError("真人录制或演示文件已失效，请重新上传")
    return path


def save_source(root: Path, data: bytes, content_type: str) -> dict:
    from .explainer import _probe_streams

    if not data or len(data) > LIMIT:
        raise ValueError("请上传 256 MB 以内的录制视频")
    # 禁止将播放列表等非相机格式传给解码器。
    mime = content_type.split(";", 1)[0].lower().strip()
    if data.startswith(b"\x1aE\xdf\xa3"):
        ext = ".webm"
    elif data[4:8] in (b"ftyp", b"wide", b"moov", b"mdat", b"free"):
        ext = ".mov" if mime == "video/quicktime" or data[8:12] == b"qt  " else ".mp4"
    else:
        raise ValueError("请上传 MP4、MOV 或 WebM 录制视频")
    root.mkdir(parents=True, exist_ok=True)
    target = root / f"live_raw_{uuid4().hex}{ext}"
    with artifact_path(target) as tmp:
        tmp.write_bytes(data)
        has_video, has_audio, duration = _probe_streams(tmp)
        if not (has_video and has_audio):
            raise ValueError("请确认视频同时包含画面和麦克风原声")
        if duration > 600.1:
            raise ValueError("一次录制最长 10 分钟，请分段导入")
    return {"sourceAsset": target.name}


def process(root: Path, payload: dict) -> dict:
    from .live_take import process_take

    src = _asset(root, payload.get("sourceAsset"), RAW)
    out = root / f"live_edit_{uuid4().hex}.mp4"
    with _worker, artifact_path(out) as tmp:
        result = process_take(
            src, tmp, beauty=payload.get("beauty") is not False,
            cleanup=payload.get("cleanup") is not False, denoise=payload.get("denoise") is not False,
            hint=str(payload.get("hint", ""))[:200],
        )
        if not result.get("cues") or not tmp.is_file():
            raise ValueError("未识别出有效讲话，请检查麦克风和录制内容")
    return {**result, "asset": out.name}


def _events(events: list, duration: float, *, visual: bool = False) -> list:
    if not isinstance(events, list) or len(events) > 3000:
        raise ValueError("时间轴参数无效")
    clean = []
    for event in events:
        if not isinstance(event, dict):
            raise ValueError("无效的录制时间点")
        start, end = float(event["startSec"]), float(event["endSec"])
        if not math.isfinite(start + end) or start < 0 or end <= start or start >= duration:
            raise ValueError("无效的录制时间点")
        text = event.get("label" if visual else "text")
        if not isinstance(text, str) or not text.strip() or len(text) > 2000:
            raise ValueError("字幕或画面标记无效")
        clean.append((start, min(end, duration), text.strip(), event.get("brollAsset") if visual else None))
    return clean


def _text_track(work: Path, lines: list, frames: int, width: int, *, badge: bool = False) -> Path:
    """稀疏 PNG 时间轴，每次字幕变化才读一帧。无论句子多少，只开启一个输入。"""
    height = 100 if badge else 112
    font = packaging.find_font(42 if badge else 52, bold=True)
    manifest, cursor = [], 0
    blank = Image.new("RGBA", (width, height))
    empty = "empty-badge" if badge else "empty-line"
    blank.save(work / (empty + ".png"))

    def add(name: str, length: int):
        if length > 0:
            manifest.append(f"file {name}.png\noption framerate {FPS}\nduration {length / FPS:.8f}\n")

    for i, (a, b, text) in enumerate(lines):
        left = max(cursor, round(a * FPS))
        right = min(frames, round(b * FPS))
        if right <= left:
            continue
        add(empty, left - cursor)
        strip = blank.copy()
        x0, y0, x1, y1 = font.getbbox(text)
        w = x1 - x0 + 60
        card = Image.new("RGBA", (w, height))
        draw = ImageDraw.Draw(card)
        draw.rounded_rectangle((0, 7, w - 1, height - 8), radius=18, fill=(12, 16, 23, 218))
        if badge:
            draw.rounded_rectangle((9, 24, 16, height - 24), 3, fill=(83, 220, 224, 255))
        draw.text((30 - x0, (height - y0 - y1) // 2), text, font=font, fill="white")
        card.thumbnail((width - 120, height), Image.Resampling.LANCZOS)
        strip.paste(card, (52 if badge else (width - card.width) // 2, (height - card.height) // 2))
        name = ("label" if badge else "line") + str(i)
        strip.save(work / (name + ".png"))
        add(name, right - left)
        cursor = right
    add(empty, frames - cursor)
    manifest.append(f"file {empty}.png\noption framerate {FPS}\n")
    dest = work / ("labels.txt" if badge else "lines.txt")
    dest.write_text("".join(manifest), encoding="utf-8")
    return dest


def _render_part(root: Path, work: Path, idx: int, camera: Path, begin: int, end: int,
                 size: tuple[int, int], captions: list, visuals: list, *, studio: bool = False):
    w, h = size
    frames = end - begin
    sec = frames / FPS
    offset = begin / FPS
    inputs = ["-threads", "2", "-ss", str(offset), "-i", str(camera)]
    # 竖拍做横屏或横拍做竖屏时完整保留取景，空余区域铺同帧虚化背景。
    # 演播室逐段拼接棚拍和演示。原相机只进音轨，任何时候都不作为画面底层。
    graph = [] if studio else [
        f"[0:v]setpts=PTS-STARTPTS,fps={FPS},tpad=stop_mode=clone:stop=-1,trim=end_frame={frames},split[front][back]",
        f"[back]scale={w//6}:{h//6}:force_original_aspect_ratio=increase,crop={w//6}:{h//6},"
        f"boxblur=10:1,eq=brightness=-0.18,scale={w}:{h},setsar=1[bg]",
        f"[front]scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[cam]",
        "[bg][cam]overlay=(W-w)/2:(H-h)/2[base]",
    ]
    layer, count = "base", 0
    badges = []
    for a, b, title, name in visuals:
        start, stop = round(a * FPS) - begin, min(round(b * FPS), end) - begin
        if start < 0 or stop <= start:
            continue
        if not name:
            badges.append((start / FPS, stop / FPS, title[:26]))
            continue
        path = name if studio and isinstance(name, Path) else _asset(root, name, BROLL)
        count += 1
        if path.suffix == ".png":
            inputs.extend(["-framerate", str(FPS), "-loop", "1", "-t", str((stop - start + 1) / FPS)])
        inputs.extend(["-threads", "1", "-i", str(path)])
        if studio:
            # 截图留出底部字幕区，避免讲尺寸或读下载页时字幕遮住证据。
            bounds = "1840:760" if path.suffix == ".png" else f"{w}:{h}"
            graph.append(
                f"[{count}:v]fps={FPS},scale={bounds}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=0x0e1420,setsar=1,format=yuv420p,"
                f"tpad=stop_mode=clone:stop=-1,trim=end_frame={stop-start},setpts=PTS-STARTPTS[cut{count}]"
            )
            continue
        graph.extend([
            f"[{count}:v]fps={FPS},scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=0x0e1420,setsar=1,tpad=stop_mode=clone:stop=-1,"
            f"trim=end_frame={stop-start},setpts=PTS-STARTPTS+{start}/{FPS}/TB[cut{count}]",
            f"[{layer}][cut{count}]overlay=eof_action=pass:enable='between(n,{start},{stop-1})'[v{count}]",
        ])
        layer = f"v{count}"

    if studio:
        cuts = "".join(f"[cut{i}]" for i in range(1, count + 1))
        graph.append(f"{cuts}concat=n={count}:v=1:a=0,settb=1/{FPS},setpts=N[base]")

    lines = [(max(0, a - offset), min(b - offset, sec), text) for a, b, text in captions
             if b > offset and a < end / FPS]
    for badge, items in ((True, badges), (False, lines)):
        if not items:
            continue
        track = _text_track(work, items, frames, w, badge=badge)
        count += 1
        inputs.extend(["-f", "concat", "-safe", "0", "-threads", "1", "-i", str(track)])
        y = 62 if badge else h - (166 if w > h else 330)
        graph.extend([f"[{count}:v]fps={FPS}[sub{count}]",
                      f"[{layer}][sub{count}]overlay=0:{y}:eof_action=pass[v{count}]"])
        layer = f"v{count}"
    graph.append(f"[{layer}]trim=end_frame={frames},format=yuv420p[out]")
    video._run([
        "ffmpeg", "-v", "error", "-y", "-filter_complex_threads", "2", *inputs,
        "-filter_complex", ";".join(graph), "-map", "[out]", "-an", "-c:v", "libx264",
        "-crf", "17", "-preset", "veryfast", "-threads", "4", "-video_track_timescale", "15360",
        "-movie_timescale", "15360", str(work / f"{idx}.mp4"),
        "-map", "0:a:0", "-af", f"aresample=48000,apad,atrim=end_sample={frames * 1600}",
        "-ac", "2", "-c:a", "pcm_s16le", str(work / f"{idx}.wav"),
    ])


def render(root: Path, payload: dict) -> dict:
    from .explainer import _probe_streams
    from . import live_studio

    takes = payload.get("takes")
    if not isinstance(takes, list) or not 1 <= len(takes) <= 20:
        raise ValueError("请先选择可用的真人录制片段")
    size = (1920, 1080) if payload.get("aspectRatio") == "16:9" else (1080, 1920)
    studio = payload.get("studio") is True
    if studio and size[0] != 1920:
        raise ValueError("虚拟演播室仅支持 16:9 横屏成片")
    shot_count = 0
    target = root / f"live_film_{uuid4().hex}.mp4"
    total, index = 0, 0
    with _worker, tempfile.TemporaryDirectory(dir=root) as tmp, artifact_path(target) as out:
        work = Path(tmp)
        for take in takes:
            camera = _asset(root, take["asset"], EDIT)
            has_video, has_audio, duration = _probe_streams(camera)
            if not has_video or not has_audio or not 0 < duration <= 601:
                raise ValueError("无效的真人视频")
            frames = round(duration * FPS)
            lines = _events(take["cues"], duration)
            captions = subtitle.build_cues([(a, b, text) for a, b, text, _ in lines],
                                           max_chars=24 if size[0] > size[1] else 14)
            visuals = _events(take.get("matches", []), duration, visual=True)
            if studio:
                live_studio.validate_visuals(visuals, frames, FPS)
                for i, (a, b, title, name) in enumerate(visuals):
                    if name is not None:
                        _asset(root, name, BROLL)
                        continue
                    if not shot_count:
                        live_studio.prepare(work)
                    first = round(a * FPS)
                    clip = live_studio.render_shot(work, camera, first, round(b * FPS) - first, shot_count)
                    visuals[i] = (a, b, title, clip)
                    shot_count += 1
            # 长录制按画面切点分批，避免同时打开太多解码器。
            cuts = [round(a * FPS) for a, _, _, name in visuals if name]
            boundaries = [0, *cuts[8::8], frames]
            for begin, end in zip(boundaries, boundaries[1:]):
                _render_part(root, work, index, camera, begin, end, size, captions, visuals, studio=studio)
                index += 1
            total += frames
        if studio and not shot_count:
            raise ValueError("时间轴中没有演播室出镜镜头")
        args = []
        for ext in ("mp4", "wav"):
            layout = work / f"{ext}.txt"
            layout.write_text("".join(f"file {i}.{ext}\n" for i in range(index)), encoding="utf-8")
            args.extend(["-f", "concat", "-i", str(layout)])
        video._run(["ffmpeg", "-v", "error", "-y", *args, "-map", "0:v", "-map", "1:a",
                    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out)])
        video.require_video_duration(out, total / FPS)
    result = {"filmAsset": target.name, "filmDurationSec": round(total / FPS, 3)}
    if studio:
        result.update(studio=True, studioShots=shot_count)
    return result

"""AI 口播工坊引擎流水线：分段直录/上传、智能去气口、4 套竖屏信息卡、演示素材封装与视频号成片合成。"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageOps

from . import avatar_audio, avatar_local, config, latentsync_local, packaging, subtitle, tts, tutorial_mg, video
from .artifacts import artifact_path
from .web import assets as A
from .web import characters as C

UUID_RE = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
SEG_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
ASSET_RE = re.compile(r"^seg_([a-zA-Z0-9_-]{1,32})_(rec\.(?:mp4|wav)|broll\.(?:png|mp4))$")

MAX_RECORDING_BYTES = 40 * 1024 * 1024
MAX_BROLL_BYTES = 30 * 1024 * 1024
MAX_AVATAR_IMAGE_BYTES = 10 * 1024 * 1024
MAX_AVATAR_BASE_VIDEO_MB = 128
MAX_AVATAR_BASE_VIDEO_BYTES = MAX_AVATAR_BASE_VIDEO_MB * 1024 * 1024
AVATAR_BASE_TOO_LARGE = f"分身底片视频不能超过 {MAX_AVATAR_BASE_VIDEO_MB} MB"
MAX_AVATAR_VIDEO_BYTES = 96 * 1024 * 1024

RECORDING_MIME_EXT = {
    "video/webm": ".webm",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "audio/webm": ".webm",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/ogg": ".ogg",
    "application/octet-stream": ".webm",
}
BROLL_IMAGE_MIMES = {"image/png", "image/jpeg", "image/webp"}
BROLL_VIDEO_MIME_EXT = {
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
    "application/octet-stream": ".mp4",
}

STATIC_MEDIA_ASSETS = {
    "final.mp4": "video/mp4",
    "cover.png": "image/png",
    "cover_6_7.png": "image/png",
    "cover_16_9.png": "image/png",
    "avatar_portrait.png": "image/png",
    "avatar_base.mp4": "video/mp4",
    "subtitles.srt": "text/plain; charset=utf-8",
    "aroll_merged.mp4": "video/mp4",
    "chatcut_pack.zip": "application/zip",
}

_SILENCE_START_RE = re.compile(r"silence_start:\s*([0-9]+(?:\.[0-9]+)?)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*([0-9]+(?:\.[0-9]+)?)")


def folder(scope: str, ident: str) -> Path:
    C.folder(scope)
    if not isinstance(ident, str) or not UUID_RE.fullmatch(ident):
        raise ValueError("无效的口播项目 ID")
    return config.ROOT / "output" / "_explainer" / scope / ident


def validate_seg_id(seg_id: str) -> str:
    if not isinstance(seg_id, str) or not SEG_ID_RE.fullmatch(seg_id):
        raise ValueError("无效的分段 ID")
    return seg_id


def media_file_path(scope: str, ident: str, asset: str) -> tuple[Path, str]:
    if asset in STATIC_MEDIA_ASSETS:
        return folder(scope, ident) / asset, STATIC_MEDIA_ASSETS[asset]
    match = ASSET_RE.fullmatch(asset)
    if match:
        suffix = Path(asset).suffix.lower()
        mime = {
            ".mp4": "video/mp4",
            ".wav": "audio/wav",
            ".png": "image/png",
        }[suffix]
        return folder(scope, ident) / asset, mime
    raise FileNotFoundError("找不到请求的口播媒体文件")


def _safe_duration(value: object) -> float | None:
    if value is None or value == "N/A":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not (num > 0.0 and num < 86400.0):
        return None
    return num


def _probe_streams(path: Path) -> tuple[bool, bool, float]:
    r = subprocess.run(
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
    if r.returncode != 0:
        raise ValueError("无法解析媒体文件，请确认格式有效")
    info = json.loads(r.stdout or "{}")
    streams = info.get("streams") or []
    has_video = any(s.get("codec_type") == "video" for s in streams)
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    duration = _safe_duration((info.get("format") or {}).get("duration"))
    if duration is None:
        for s in streams:
            duration = _safe_duration(s.get("duration"))
            if duration is not None:
                break
    return has_video, has_audio, duration or 0.0


def save_segment_recording(scope: str, ident: str, seg_id: str, data: bytes, content_type: str) -> dict:
    validate_seg_id(seg_id)
    if not data:
        raise ValueError("录制文件不能为空")
    if len(data) > MAX_RECORDING_BYTES:
        raise ValueError("录制文件不能超过 40 MB")
    mime = (content_type or "").split(";", 1)[0].strip().lower()
    ext = RECORDING_MIME_EXT.get(mime)
    if not ext:
        raise ValueError("仅支持 WebM、MP4、MOV 视频或 WAV/MP3/M4A/OGG 音频")

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    mp4_out = work / f"seg_{seg_id}_rec.mp4"
    wav_out = work / f"seg_{seg_id}_rec.wav"

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_path = Path(tmp) / f"upload{ext}"
        raw_path.write_bytes(data)
        has_video, has_audio, _ = _probe_streams(raw_path)
        if not has_audio:
            raise ValueError("录制文件中未检测到音轨，请检查麦克风权限后重录")

        if has_video:
            with artifact_path(mp4_out) as temp_mp4:
                video._run([
                    "ffmpeg", "-v", "error", "-y", "-i", str(raw_path),
                    "-vf", "fps=30,format=yuv420p",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                    "-c:a", "aac", "-ar", "48000", "-ac", "2",
                    "-movflags", "+faststart",
                    str(temp_mp4),
                ])
            _, _, final_dur = _probe_streams(mp4_out)
            if final_dur < 0.4:
                mp4_out.unlink(missing_ok=True)
                raise ValueError("录制时长太短，请至少录制 0.5 秒")
            wav_out.unlink(missing_ok=True)
            return {"asset": mp4_out.name, "hasVideo": True, "durationSec": round(final_dur, 2)}

        with artifact_path(wav_out) as temp_wav:
            video._run([
                "ffmpeg", "-v", "error", "-y", "-i", str(raw_path),
                "-vn", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le",
                str(temp_wav),
            ])
        _, _, final_dur = _probe_streams(wav_out)
        if final_dur < 0.4:
            wav_out.unlink(missing_ok=True)
            raise ValueError("录制时长太短，请至少录制 0.5 秒")
        mp4_out.unlink(missing_ok=True)
        return {"asset": wav_out.name, "hasVideo": False, "durationSec": round(final_dur, 2)}


def save_segment_broll(scope: str, ident: str, seg_id: str, data: bytes, content_type: str) -> dict:
    validate_seg_id(seg_id)
    if not data:
        raise ValueError("演示素材不能为空")
    if len(data) > MAX_BROLL_BYTES:
        raise ValueError("演示素材不能超过 30 MB")
    mime = (content_type or "").split(";", 1)[0].strip().lower()

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    png_out = work / f"seg_{seg_id}_broll.png"
    mp4_out = work / f"seg_{seg_id}_broll.mp4"

    if mime in BROLL_IMAGE_MIMES:
        with tempfile.TemporaryDirectory(dir=work) as tmp:
            raw_img = Path(tmp) / "raw"
            raw_img.write_bytes(data)
            with Image.open(raw_img) as im:
                rgb = im.convert("RGB")
                with artifact_path(png_out) as temp_png:
                    rgb.save(temp_png, format="PNG")
        mp4_out.unlink(missing_ok=True)
        return {"asset": png_out.name, "kind": "image"}

    ext = BROLL_VIDEO_MIME_EXT.get(mime)
    if not ext:
        raise ValueError("演示素材仅支持 PNG/JPEG/WebP 图片或 MP4/MOV/WebM 视频")

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_vid = Path(tmp) / f"raw{ext}"
        raw_vid.write_bytes(data)
        has_video, _, _ = _probe_streams(raw_vid)
        if not has_video:
            raise ValueError("请上传有效的演示视频文件")
        with artifact_path(mp4_out) as temp_mp4:
            video._run([
                "ffmpeg", "-v", "error", "-y", "-i", str(raw_vid),
                "-an", "-vf", "fps=30,format=yuv420p",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
                "-movflags", "+faststart",
                str(temp_mp4),
            ])
        _, _, final_dur = _probe_streams(mp4_out)
        if final_dur < 0.3:
            mp4_out.unlink(missing_ok=True)
            raise ValueError("请上传有效的演示视频文件")
    png_out.unlink(missing_ok=True)
    return {"asset": mp4_out.name, "kind": "video"}


def delete_segment_media(scope: str, ident: str, seg_id: str, slot: str) -> dict:
    validate_seg_id(seg_id)
    work = folder(scope, ident)
    if slot == "recording":
        (work / f"seg_{seg_id}_rec.mp4").unlink(missing_ok=True)
        (work / f"seg_{seg_id}_rec.wav").unlink(missing_ok=True)
    elif slot == "broll":
        (work / f"seg_{seg_id}_broll.png").unlink(missing_ok=True)
        (work / f"seg_{seg_id}_broll.mp4").unlink(missing_ok=True)
    else:
        raise ValueError("无效的素材槽位")
    return {"deleted": True}


def save_avatar_portrait(scope: str, ident: str, data: bytes, content_type: str) -> dict:
    """保存或更新数字分身人像照 avatar_portrait.png（EXIF 校正、转 RGB、最长边 <= 2048px）。"""
    if not data:
        raise ValueError("分身人像照不能为空")
    if len(data) > MAX_AVATAR_IMAGE_BYTES:
        raise ValueError("分身人像照不能超过 10 MB")
    mime = (content_type or "").split(";", 1)[0].strip().lower()
    if mime not in BROLL_IMAGE_MIMES:
        raise ValueError("分身人像照仅支持 PNG、JPEG 或 WebP 格式")

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    out_png = work / "avatar_portrait.png"

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_img = Path(tmp) / "raw"
        raw_img.write_bytes(data)
        with Image.open(raw_img) as im:
            im = ImageOps.exif_transpose(im)
            rgb = im.convert("RGB")
            w, h = rgb.size
            max_side = max(w, h)
            if max_side > 2048:
                scale = 2048.0 / max_side
                rgb = rgb.resize((max(1, int(round(w * scale))), max(1, int(round(h * scale)))), Image.Resampling.LANCZOS)
                w, h = rgb.size
            with artifact_path(out_png) as temp_png:
                rgb.save(temp_png, format="PNG")
    return {"asset": out_png.name, "width": w, "height": h}


def save_avatar_from_character(scope: str, ident: str, char_id: str) -> dict:
    """从角色库复用角色定妆照（portrait.png）作为当前口播项目的数字分身形象。"""
    clean_id = str(char_id or "").strip()
    char_dir = C.folder(scope, clean_id)
    if (char_dir / ".removed").exists():
        raise ValueError("所选角色已移除，请重新选择")
    if not (char_dir / "profile.json").is_file():
        raise C.NotFound("找不到该角色")
    portrait = char_dir / "portrait.png"
    if not portrait.is_file():
        raise ValueError("该角色尚未生成或上传定妆照，请先在「资产库 → 角色」完善定妆照")
    res = save_avatar_portrait(scope, ident, portrait.read_bytes(), "image/png")
    return {**res, "characterId": clean_id}


def delete_avatar_portrait(scope: str, ident: str) -> dict:
    work = folder(scope, ident)
    (work / "avatar_portrait.png").unlink(missing_ok=True)
    return {"deleted": True}


def _default_avatar_dir(scope: str) -> Path:
    C.folder(scope)
    return config.ROOT / "output" / "_explainer" / scope / "_default_avatar"


def default_avatar_info(scope: str) -> dict:
    d = _default_avatar_dir(scope)
    return {
        "hasDefaultPortrait": (d / "avatar_portrait.png").is_file(),
        "hasDefaultBaseVideo": (d / "avatar_base.mp4").is_file(),
    }


def local_avatar_status(scope: str) -> dict:
    return {
        **avatar_local.local_avatar_status(),
        "latentsync": latentsync_local.status(),
        **default_avatar_info(scope),
    }


def _extract_portrait_from_video(video_path: Path, out_png: Path, duration_sec: float) -> tuple[int, int] | None:
    seek_t = min(0.5, max(0.0, duration_sec * 0.35))
    with tempfile.TemporaryDirectory(dir=video_path.parent) as tmp:
        raw_png = Path(tmp) / "frame.png"
        video._run([
            "ffmpeg", "-v", "error", "-y",
            "-ss", f"{seek_t:.2f}",
            "-i", str(video_path),
            "-frames:v", "1",
            str(raw_png),
        ])
        if not raw_png.is_file():
            return None
        with Image.open(raw_png) as im:
            rgb = im.convert("RGB")
            w, h = rgb.size
            with artifact_path(out_png) as temp_png:
                rgb.save(temp_png, format="PNG")
            return w, h


def _copy_default_avatar_from_work(scope: str, work: Path) -> dict:
    d = _default_avatar_dir(scope)
    d.mkdir(parents=True, exist_ok=True)
    src_portrait = work / "avatar_portrait.png"
    src_base = work / "avatar_base.mp4"
    if not src_portrait.is_file() and not src_base.is_file():
        raise ValueError("当前项目尚未设置任何数字分身底片或人像照，无法保存为全局默认")

    dst_portrait = d / "avatar_portrait.png"
    dst_base = d / "avatar_base.mp4"
    if src_portrait.is_file():
        with artifact_path(dst_portrait) as tmp_p:
            shutil.copy2(src_portrait, tmp_p)
    else:
        dst_portrait.unlink(missing_ok=True)

    if src_base.is_file():
        with artifact_path(dst_base) as tmp_v:
            shutil.copy2(src_base, tmp_v)
    else:
        dst_base.unlink(missing_ok=True)
    return default_avatar_info(scope)


def save_avatar_base_video(
    scope: str,
    ident: str,
    data: bytes,
    content_type: str,
    *,
    save_default: bool = False,
) -> dict:
    """将动态底片转为本地口型推理的帧率，限制时长并校验清晰正脸。"""
    if not data:
        raise ValueError("分身底片视频不能为空")
    if len(data) > MAX_AVATAR_BASE_VIDEO_BYTES:
        raise ValueError(AVATAR_BASE_TOO_LARGE)
    mime = (content_type or "").split(";", 1)[0].strip().lower()
    ext = BROLL_VIDEO_MIME_EXT.get(mime) or RECORDING_MIME_EXT.get(mime)
    if mime.startswith("audio/") or not ext:
        raise ValueError("分身底片仅支持 MP4、MOV 或 WebM 视频")

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    out_mp4 = work / "avatar_base.mp4"
    out_png = work / "avatar_portrait.png"

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_vid = Path(tmp) / f"raw_base{ext}"
        raw_vid.write_bytes(data)
        has_video, _, _ = _probe_streams(raw_vid)
        if not has_video:
            raise ValueError("底片文件中未检测到视频流，请上传有效的视频文件")

        norm_vid = Path(tmp) / "norm_base.mp4"
        video._run([
            "ffmpeg", "-v", "error", "-y", "-i", str(raw_vid),
            "-t", str(avatar_local.MAX_BASE_VIDEO_SECONDS),
            "-an",
            "-vf", "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,"
                   f"pad=ceil(iw/2)*2:ceil(ih/2)*2,fps={avatar_local.BASE_VIDEO_FPS},format=yuv420p",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "16",
            "-movflags", "+faststart",
            str(norm_vid),
        ])
        _, _, dur = _probe_streams(norm_vid)
        if dur < 0.5:
            raise ValueError("分身底片视频有效时长太短，请至少录制 1 秒以上")
        if not avatar_local.validate_face_in_video(norm_vid):
            raise ValueError("底片视频中未检测到清晰正脸，请确保人物正面面对镜头且光线均匀")

        with artifact_path(out_mp4) as temp_mp4:
            shutil.copy2(norm_vid, temp_mp4)

    _invalidate_avatar_cache(work)

    probe_wh = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(out_mp4)],
        capture_output=True,
        text=True,
    )
    width, height = 1920, 1080
    if probe_wh.returncode == 0 and "," in (probe_wh.stdout or ""):
        parts = probe_wh.stdout.strip().splitlines()[0].split(",")
        if len(parts) >= 2:
            width, height = int(parts[0]), int(parts[1])

    if not out_png.is_file():
        _extract_portrait_from_video(out_mp4, out_png, dur)

    if save_default:
        _copy_default_avatar_from_work(scope, work)

    return {
        "asset": out_mp4.name,
        "durationSec": round(dur, 2),
        "width": width,
        "height": height,
        "portraitAsset": out_png.name if out_png.is_file() else None,
        "hasDefaultBaseVideo": default_avatar_info(scope)["hasDefaultBaseVideo"],
    }


def _invalidate_avatar_cache(work: Path) -> None:
    (work / "avatar_base_latents.npz").unlink(missing_ok=True)
    latentsync_local.invalidate(work)


def delete_avatar_base_video(scope: str, ident: str) -> dict:
    work = folder(scope, ident)
    (work / "avatar_base.mp4").unlink(missing_ok=True)
    _invalidate_avatar_cache(work)
    return {"deleted": True}


def save_default_avatar(scope: str, ident: str) -> dict:
    work = folder(scope, ident)
    return _copy_default_avatar_from_work(scope, work)


def apply_default_avatar(scope: str, ident: str) -> dict:
    d = _default_avatar_dir(scope)
    src_portrait = d / "avatar_portrait.png"
    src_base = d / "avatar_base.mp4"
    if not src_portrait.is_file() and not src_base.is_file():
        raise ValueError("尚未保存全局默认分身，请先录制底片或上传人像照并设为默认")

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    dst_portrait = work / "avatar_portrait.png"
    dst_base = work / "avatar_base.mp4"
    _invalidate_avatar_cache(work)

    base_dur: float | None = None
    if src_base.is_file():
        with artifact_path(dst_base) as tmp_v:
            shutil.copy2(src_base, tmp_v)
        _, _, dur = _probe_streams(dst_base)
        base_dur = round(dur, 2)
    else:
        dst_base.unlink(missing_ok=True)

    if src_portrait.is_file():
        with artifact_path(dst_portrait) as tmp_p:
            shutil.copy2(src_portrait, tmp_p)
    elif dst_base.is_file():
        _extract_portrait_from_video(dst_base, dst_portrait, base_dur or 1.0)
    else:
        dst_portrait.unlink(missing_ok=True)

    return {
        "portraitAsset": dst_portrait.name if dst_portrait.is_file() else None,
        "baseVideoAsset": dst_base.name if dst_base.is_file() else None,
        "baseVideoDurationSec": base_dur,
    }


def generate_segment_local_avatar(
    scope: str, ident: str, seg_id: str, options: object = None, *, use_latentsync: bool = False
) -> dict:
    """本地口型引擎共用原始配音、节奏处理与并发保护。"""
    validate_seg_id(seg_id)
    settings = avatar_audio.LocalAvatarOptions.parse(options)
    work = folder(scope, ident)
    wav_keep = work / f"seg_{seg_id}_rec.wav"
    if not wav_keep.is_file():
        raise ValueError("找不到该段的本地配音音频（seg_*_rec.wav），请先合成声音后再生成数字分身")

    base_vid = work / "avatar_base.mp4"
    portrait_img = work / "avatar_portrait.png"
    if base_vid.is_file():
        source = base_vid
    elif use_latentsync:
        raise ValueError("本地 LatentSync 1.6 需要动态底片，请先上传视频")
    elif portrait_img.is_file():
        source = portrait_img
    else:
        raise ValueError("请先在「数字分身出镜栏」录制动态底片或上传人像照")

    mp4_out = work / f"seg_{seg_id}_rec.mp4"
    # 推理可持续数分钟。期间若重录、换底片或另一任务已写入，不能覆盖更新的结果。
    def revision(path: Path) -> tuple[int, int, int] | None:
        try:
            stat = path.stat()
        except FileNotFoundError:
            return None
        return stat.st_ino, stat.st_size, stat.st_mtime_ns

    watched = (wav_keep, source, mp4_out) if source == base_vid else (wav_keep, source, base_vid, mp4_out)
    before = [revision(p) for p in watched]
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        stage = Path(tmp)
        _, _, source_duration = _probe_streams(wav_keep)
        if use_latentsync and source_duration > 60:
            raise ValueError("本地 LatentSync 单段原始配音最长 60 秒，请拆分段落")
        drive = avatar_audio.prepare_audio(wav_keep, stage, settings)
        if use_latentsync:
            result = latentsync_local.render(source, drive, stage / mp4_out.name, cache_dir=work)
        else:
            result = avatar_local.generate_local_avatar_video(
                source, drive, stage / mp4_out.name, cache_dir=work, enhance=settings.enhance,
            )
        if before != [revision(p) for p in watched]:
            raise ValueError("生成期间配音、底片或视频已更新，请刷新后重试")
        (stage / mp4_out.name).replace(mp4_out)
    return {**result, "sourceAudioDurationSec": round(source_duration, 3)}


def save_segment_avatar_video(scope: str, ident: str, seg_id: str, data: bytes, content_type: str = "video/mp4") -> dict:
    """保存外部数字人 API 生成的段落口型视频 seg_{seg_id}_rec.mp4，同时保留原有 seg_{seg_id}_rec.wav 以便二次重生成。"""
    validate_seg_id(seg_id)
    if not data:
        raise ValueError("数字分身视频不能为空")
    if len(data) > MAX_AVATAR_VIDEO_BYTES:
        raise ValueError("数字分身视频不能超过 96 MB")
    mime = (content_type or "video/mp4").split(";", 1)[0].strip().lower()
    ext = RECORDING_MIME_EXT.get(mime, ".mp4")

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    mp4_out = work / f"seg_{seg_id}_rec.mp4"
    wav_keep = work / f"seg_{seg_id}_rec.wav"

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_vid = Path(tmp) / f"avatar{ext}"
        raw_vid.write_bytes(data)
        has_video, has_audio, _ = _probe_streams(raw_vid)
        if not has_video:
            raise ValueError("数字分身返回文件缺少视频流")

        with artifact_path(mp4_out) as temp_mp4:
            if has_audio:
                video._run([
                    "ffmpeg", "-v", "error", "-y", "-i", str(raw_vid),
                    "-vf", "fps=30,format=yuv420p",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16",
                    "-c:a", "aac", "-ar", "48000", "-ac", "2",
                    "-movflags", "+faststart",
                    str(temp_mp4),
                ])
            elif wav_keep.is_file():
                video._run([
                    "ffmpeg", "-v", "error", "-y", "-i", str(raw_vid), "-i", str(wav_keep),
                    "-map", "0:v:0", "-map", "1:a:0",
                    "-vf", "fps=30,format=yuv420p",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16",
                    "-c:a", "aac", "-ar", "48000", "-ac", "2",
                    "-shortest", "-movflags", "+faststart",
                    str(temp_mp4),
                ])
            else:
                raise ValueError("数字分身视频缺少音轨且本地无对应配音")

        _, _, final_dur = _probe_streams(mp4_out)
        if final_dur < 0.4:
            mp4_out.unlink(missing_ok=True)
            raise ValueError("数字分身视频有效时长过短")

    # 注意：故意保留 wav_keep（seg_{seg_id}_rec.wav），方便后续更换形象或重生成数字分身
    return {"asset": mp4_out.name, "hasVideo": True, "durationSec": round(final_dur, 2)}


def parse_silence_intervals(stderr_text: str) -> list[tuple[float, float]]:
    starts: list[float] = []
    intervals: list[tuple[float, float]] = []
    for line in stderr_text.splitlines():
        ms = _SILENCE_START_RE.search(line)
        if ms:
            starts.append(float(ms.group(1)))
            continue
        me = _SILENCE_END_RE.search(line)
        if me and starts:
            s = starts.pop(0)
            e = float(me.group(1))
            if e > s:
                intervals.append((s, e))
    return intervals


def compute_keep_ranges(
    duration: float,
    silences: list[tuple[float, float]],
    pad: float = 0.06,
    min_gap: float = 0.40,
) -> list[tuple[float, float]]:
    if duration <= 0.0:
        return []
    cuts: list[tuple[float, float]] = []
    for raw_s, raw_e in sorted(silences):
        s = max(0.0, raw_s)
        e = min(duration, raw_e)
        if e - s < min_gap:
            continue
        cs = 0.0 if s <= pad else s + pad
        ce = duration if duration - e <= pad else e - pad
        if ce > cs + 0.05:
            if cuts and cs <= cuts[-1][1]:
                cuts[-1] = (cuts[-1][0], max(cuts[-1][1], ce))
            else:
                cuts.append((cs, ce))

    if not cuts:
        return [(0.0, duration)]

    keeps: list[tuple[float, float]] = []
    cursor = 0.0
    for cs, ce in cuts:
        if cs - cursor >= 0.05:
            keeps.append((cursor, cs))
        cursor = max(cursor, ce)
    if duration - cursor >= 0.05:
        keeps.append((cursor, duration))
    return keeps


def trim_recording_media(src_path: Path, out_path: Path, *, has_video: bool, trim_silence: bool) -> float:
    """裁掉录制素材中的长气口静音并统一做人声响度归一化，返回输出时长。"""
    _, _, duration = _probe_streams(src_path)
    keep_ranges = [(0.0, duration)]
    if trim_silence and duration >= 1.2:
        detect = subprocess.run(
            [
                "ffmpeg", "-v", "info", "-i", str(src_path),
                "-af", "silencedetect=noise=-32dB:d=0.40",
                "-f", "null", "-",
            ],
            capture_output=True,
            text=True,
        )
        silences = parse_silence_intervals(detect.stderr or "")
        candidate = compute_keep_ranges(duration, silences)
        kept_total = sum(e - s for s, e in candidate)
        if candidate and kept_total >= 0.5 and len(candidate) <= 40 and kept_total < duration - 0.15:
            keep_ranges = candidate

    is_trimmed = len(keep_ranges) > 1 or keep_ranges[0][0] > 0.05 or keep_ranges[0][1] < duration - 0.15

    if not is_trimmed:
        if has_video:
            video._run([
                "ffmpeg", "-v", "error", "-y", "-i", str(src_path),
                "-vf", "fps=30,format=yuv420p",
                "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                "-c:a", "aac", "-ar", "44100", "-ac", "2",
                str(out_path),
            ])
        else:
            video._run([
                "ffmpeg", "-v", "error", "-y", "-i", str(src_path),
                "-vn", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
                "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le",
                str(out_path),
            ])
    else:
        filters: list[str] = []
        concat_inputs: list[str] = []
        for idx, (s, e) in enumerate(keep_ranges):
            if has_video:
                filters.append(f"[0:v]trim=start={s:.3f}:end={e:.3f},setpts=PTS-STARTPTS[v{idx}]")
                filters.append(f"[0:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS[a{idx}]")
                concat_inputs.append(f"[v{idx}][a{idx}]")
            else:
                filters.append(f"[0:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS[a{idx}]")
                concat_inputs.append(f"[a{idx}]")

        n = len(keep_ranges)
        if has_video:
            filters.append(f"{''.join(concat_inputs)}concat=n={n}:v=1:a=1[vcat][acat]")
            filters.append("[vcat]fps=30,format=yuv420p[vout]")
            filters.append("[acat]loudnorm=I=-16:TP=-1.5:LRA=11[aout]")
            video._run([
                "ffmpeg", "-v", "error", "-y", "-i", str(src_path),
                "-filter_complex", ";".join(filters),
                "-map", "[vout]", "-map", "[aout]",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                "-c:a", "aac", "-ar", "44100", "-ac", "2",
                str(out_path),
            ])
        else:
            filters.append(f"{''.join(concat_inputs)}concat=n={n}:v=0:a=1[acat]")
            filters.append("[acat]loudnorm=I=-16:TP=-1.5:LRA=11[aout]")
            video._run([
                "ffmpeg", "-v", "error", "-y", "-i", str(src_path),
                "-filter_complex", ";".join(filters),
                "-map", "[aout]",
                "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le",
                str(out_path),
            ])

    _, _, out_dur = _probe_streams(out_path)
    return max(0.5, out_dur)


def _synthesize_with_engine(voice_engine: tts.Voice, narration: str, out_wav: Path, voice_snap: dict | None, builtin_voice: str) -> None:
    if voice_snap and voice_snap.get("mode") == "clone":
        voice_engine.say(
            narration,
            out_wav,
            ref_audio=voice_snap["ref_path"],
            ref_text=voice_snap["ref_text"],
            lang_code="chinese",
        )
    else:
        v_name = voice_snap["voice"] if voice_snap else builtin_voice
        instruct = voice_snap.get("emotion") if voice_snap else None
        voice_engine.say(narration, out_wav, voice=v_name, instruct=instruct, lang_code="chinese")


def synthesize_segment_local_tts(cfg: dict, scope: str, ident: str, seg_id: str, payload: dict) -> dict:
    """用本地 Qwen3-TTS 合成单段口播音频并保存为 seg_{seg_id}_rec.wav。"""
    validate_seg_id(seg_id)
    if not isinstance(payload, dict):
        raise ValueError("配音请求体格式不正确")
    narration = str(payload.get("narration") or "").strip()
    if not narration:
        raise ValueError("分段口播文案不能为空")

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    voice_id = str(payload.get("voiceId") or payload.get("voice_id") or "").strip()
    builtin_voice = str(payload.get("builtinVoice") or payload.get("builtin_voice") or "Vivian").strip() or "Vivian"
    voice_snap = A.voice_snapshot(scope, voice_id) if voice_id else None
    voice_engine = tts.Voice(cfg["tts"])

    wav_out = work / f"seg_{seg_id}_rec.wav"
    mp4_out = work / f"seg_{seg_id}_rec.mp4"

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_tts = Path(tmp) / f"tts_{seg_id}.wav"
        _synthesize_with_engine(voice_engine, narration, raw_tts, voice_snap, builtin_voice)
        with artifact_path(wav_out) as temp_wav:
            dur = trim_recording_media(raw_tts, temp_wav, has_video=False, trim_silence=False)

    mp4_out.unlink(missing_ok=True)
    return {
        "asset": wav_out.name,
        "hasVideo": False,
        "durationSec": round(dur, 2),
        "provider": "local",
    }


def _dark_tech_canvas(width: int, height: int) -> Image.Image:
    base = Image.new("RGB", (width, height), (18, 20, 24))
    draw = ImageDraw.Draw(base)
    for row in range(0, height, 4):
        t = row / max(1, height - 1)
        r = int(18 + (27 - 18) * t)
        g = int(20 + (34 - 20) * t)
        b = int(24 + (48 - 24) * t)
        draw.rectangle((0, row, width, min(height, row + 4)), fill=(r, g, b))
    # Subtle grid accents
    for x in range(90, width, 180):
        draw.line((x, 120, x, height - 120), fill=(32, 38, 48), width=1)
    for y in range(220, height - 220, 180):
        draw.line((72, y, width - 72, y), fill=(32, 38, 48), width=1)
    return base


def _draw_rounded(draw: ImageDraw.ImageDraw, box: tuple[int, int, int, int], radius: int, fill, outline=None, width: int = 2):
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def _draw_wrapped(
    draw: ImageDraw.ImageDraw,
    text: str,
    x: int,
    y: int,
    max_width: int,
    font,
    fill,
    *,
    line_gap: int = 12,
    max_lines: int = 3,
) -> int:
    lines = packaging.wrap_lines(draw, text.strip(), font, max_width, max_lines=max_lines)
    curr_y = y
    for line in lines:
        draw.text((x, curr_y), line, font=font, fill=fill)
        bbox = draw.textbbox((0, 0), line, font=font)
        curr_y += (bbox[3] - bbox[1]) + line_gap
    return curr_y


def render_info_card(seg: dict, out_png: Path, *, width: int = 1080, height: int = 1920) -> Path:
    """渲染 4 套深色极客风竖屏信息卡（安全区 y=220..1360）。"""
    kind = str(seg.get("cardKind") or seg.get("card_kind") or "bullets").strip()
    if kind not in ("metric", "bullets", "compare", "pitfalls"):
        kind = "bullets"
    title = str(seg.get("cardTitle") or seg.get("card_title") or seg.get("label") or "核心要点").strip()
    metric = str(seg.get("cardMetric") or seg.get("card_metric") or "").strip()
    raw_items = seg.get("cardItems") or seg.get("card_items") or []
    items = [str(item).strip() for item in raw_items if str(item).strip()][:4]
    if not items and seg.get("narration"):
        items = [str(seg["narration"]).strip()[:48]]
    callout = str(seg.get("callout") or seg.get("label") or "").strip()

    canvas = _dark_tech_canvas(width, height)
    draw = ImageDraw.Draw(canvas)

    f_badge = packaging.find_font(30, bold=True, language="zh")
    f_title = packaging.find_font(54, bold=True, language="zh")
    f_metric = packaging.find_font(108, bold=True, language="zh")
    f_body = packaging.find_font(38, bold=False, language="zh")
    f_body_bold = packaging.find_font(38, bold=True, language="zh")

    margin_x = 80
    card_w = width - margin_x * 2
    y = 220

    # Top tag capsule
    tag_text = callout or {"metric": "爆发信号", "bullets": "核心拆解", "compare": "玩法对比", "pitfalls": "实测边界"}[kind]
    tb = draw.textbbox((0, 0), tag_text, font=f_badge)
    pill_w = min(card_w, (tb[2] - tb[0]) + 44)
    _draw_rounded(draw, (margin_x, y, margin_x + pill_w, y + 54), 27, fill=(32, 58, 96), outline=(57, 135, 229))
    draw.text((margin_x + 22, y + 10), tag_text, font=f_badge, fill=(156, 195, 242))
    y += 78

    if kind == "metric":
        if metric:
            y = _draw_wrapped(draw, metric, margin_x, y, card_w, f_metric, (88, 166, 255), line_gap=10, max_lines=2)
            y += 16
        y = _draw_wrapped(draw, title, margin_x, y, card_w, f_title, (240, 239, 236), line_gap=12, max_lines=2)
        y += 28
        for idx, item in enumerate(items[:3], 1):
            if y > 1220:
                break
            box_top = y
            _draw_rounded(draw, (margin_x, box_top, width - margin_x, box_top + 132), 20, fill=(28, 33, 44), outline=(52, 62, 82))
            _draw_rounded(draw, (margin_x + 22, box_top + 38, margin_x + 76, box_top + 92), 14, fill=(57, 135, 229))
            draw.text((margin_x + 39, box_top + 43), str(idx), font=f_badge, fill=(255, 255, 255))
            _draw_wrapped(draw, item, margin_x + 100, box_top + 28, card_w - 124, f_body, (226, 228, 235), line_gap=8, max_lines=2)
            y = box_top + 154

    elif kind == "compare":
        y = _draw_wrapped(draw, title, margin_x, y, card_w, f_title, (240, 239, 236), line_gap=12, max_lines=2)
        y += 28
        old_way = items[0] if len(items) >= 1 else "传统流程需要多步手动查找与反复整理"
        new_way = items[1] if len(items) >= 2 else "新工具把核心步骤自动化，效率显著提升"
        extra = items[2] if len(items) >= 3 else ""

        _draw_rounded(draw, (margin_x, y, width - margin_x, y + 260), 22, fill=(32, 33, 38), outline=(72, 74, 82))
        draw.text((margin_x + 28, y + 24), "传统做法", font=f_body_bold, fill=(165, 168, 178))
        _draw_wrapped(draw, old_way, margin_x + 28, y + 86, card_w - 56, f_body, (206, 208, 214), line_gap=10, max_lines=3)
        y += 288

        _draw_rounded(draw, (margin_x, y, width - margin_x, y + 280), 22, fill=(24, 42, 68), outline=(57, 135, 229), width=3)
        draw.text((margin_x + 28, y + 24), "AI 新玩法", font=f_body_bold, fill=(156, 195, 242))
        _draw_wrapped(draw, new_way, margin_x + 28, y + 86, card_w - 56, f_body, (240, 244, 252), line_gap=10, max_lines=3)
        y += 308

        if extra and y < 1260:
            _draw_wrapped(draw, f"补充：{extra}", margin_x + 8, y, card_w - 16, f_body, (165, 180, 200), line_gap=8, max_lines=2)

    elif kind == "pitfalls":
        y = _draw_wrapped(draw, title, margin_x, y, card_w, f_title, (240, 239, 236), line_gap=12, max_lines=2)
        y += 28
        for idx, item in enumerate(items[:4]):
            if y > 1210:
                break
            is_good = idx == 0 and any(k in item for k in ("适合", "推荐", "优点", "可用", "免费"))
            outline = (49, 132, 82) if is_good else (168, 72, 72)
            fill = (24, 42, 33) if is_good else (44, 26, 28)
            mark = "✓" if is_good else "!"
            mark_color = (98, 212, 140) if is_good else (238, 118, 118)
            _draw_rounded(draw, (margin_x, y, width - margin_x, y + 148), 20, fill=fill, outline=outline)
            draw.text((margin_x + 28, y + 48), mark, font=f_title, fill=mark_color)
            _draw_wrapped(draw, item, margin_x + 92, y + 32, card_w - 120, f_body, (238, 236, 232), line_gap=8, max_lines=2)
            y += 170

    else:  # bullets
        y = _draw_wrapped(draw, title, margin_x, y, card_w, f_title, (240, 239, 236), line_gap=12, max_lines=2)
        y += 30
        for idx, item in enumerate(items[:4], 1):
            if y > 1210:
                break
            _draw_rounded(draw, (margin_x, y, width - margin_x, y + 146), 20, fill=(28, 33, 44), outline=(52, 62, 82))
            _draw_rounded(draw, (margin_x + 24, y + 44, margin_x + 78, y + 98), 14, fill=(57, 135, 229))
            draw.text((margin_x + 41, y + 49), str(idx), font=f_badge, fill=(255, 255, 255))
            _draw_wrapped(draw, item, margin_x + 102, y + 32, card_w - 128, f_body, (234, 234, 238), line_gap=8, max_lines=2)
            y += 168

    with artifact_path(out_png) as temp_png:
        canvas.save(temp_png, format="PNG")
    return out_png


def _render_callout_overlay(callout: str, out_png: Path, *, width: int = 1080, height: int = 1920) -> Path:
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    font = packaging.find_font(44, bold=True, language="zh")
    lines = packaging.wrap_lines(draw, callout.strip(), font, width - 160, max_lines=2)
    if not lines:
        img.save(out_png, format="PNG")
        return out_png
    box_h = 34 + len(lines) * 58
    draw.rounded_rectangle((72, 190, width - 72, 190 + box_h), radius=20, fill=(14, 18, 26, 205), outline=(57, 135, 229, 220), width=2)
    cy = 212
    for line in lines:
        tb = draw.textbbox((0, 0), line, font=font)
        tw = tb[2] - tb[0]
        draw.text(((width - tw) // 2, cy), line, font=font, fill=(245, 246, 250, 255))
        cy += 58
    img.save(out_png, format="PNG")
    return out_png


def render_broll_background(broll_img: Path, callout: str, out_png: Path, *, width: int = 1080, height: int = 1920) -> Path:
    """将横屏或竖屏演示截图封装为 1080x1920 竖屏卡片：模糊暗背景 + 居中圆角卡片 + 顶部重点条。"""
    with Image.open(broll_img) as src_im:
        src = src_im.convert("RGB")
        sw, sh = src.size

        # Blurred dark ambient background
        scale_bg = max(width / max(1, sw), height / max(1, sh))
        bg_w, bg_h = int(sw * scale_bg), int(sh * scale_bg)
        bg = src.resize((bg_w, bg_h), Image.Resampling.BILINEAR)
        left = max(0, (bg_w - width) // 2)
        top = max(0, (bg_h - height) // 2)
        bg = bg.crop((left, top, left + width, top + height)).filter(ImageFilter.GaussianBlur(radius=28))
        darken = Image.new("RGBA", (width, height), (12, 14, 18, 175))
        canvas = Image.alpha_composite(bg.convert("RGBA"), darken)

        # Foreground centered rounded card in safe zone
        max_fw = width - 84
        max_fh = 1020
        fit_scale = min(max_fw / max(1, sw), max_fh / max(1, sh))
        fw, fh = max(2, int(sw * fit_scale)), max(2, int(sh * fit_scale))
        fg = src.resize((fw, fh), Image.Resampling.LANCZOS).convert("RGBA")

        mask = Image.new("L", (fw, fh), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, fw, fh), radius=24, fill=255)
        fx = (width - fw) // 2
        fy = 410 + max(0, (max_fh - fh) // 2) - 40
        border_layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        ImageDraw.Draw(border_layer).rounded_rectangle(
            (fx - 3, fy - 3, fx + fw + 3, fy + fh + 3),
            radius=26,
            outline=(90, 148, 232, 200),
            width=3,
        )
        canvas.paste(fg, (fx, fy), mask)
        canvas = Image.alpha_composite(canvas, border_layer)

        if callout.strip():
            with tempfile.NamedTemporaryFile(suffix=".png", dir=out_png.parent) as tmp_ov:
                ov_path = _render_callout_overlay(callout, Path(tmp_ov.name), width=width, height=height)
                with Image.open(ov_path) as ov:
                    canvas = Image.alpha_composite(canvas, ov.convert("RGBA"))

        with artifact_path(out_png) as temp_png:
            canvas.convert("RGB").save(temp_png, format="PNG")
    return out_png


def _resolve_aspect_ratio(payload: dict) -> str:
    raw = str(payload.get("aspectRatio") or payload.get("aspect_ratio") or "").strip()
    if raw == "16:9":
        return "16:9"
    if raw == "9:16":
        return "9:16"
    preset = str(payload.get("formatPreset") or payload.get("format_preset") or "").strip()
    return "16:9" if preset == "tutorial_16_9" else "9:16"


def _resolve_theme_accent(payload: dict) -> str:
    raw = str(payload.get("themeAccent") or payload.get("theme_accent") or "lime").strip().lower()
    return raw if raw in tutorial_mg.THEME_ACCENTS else "lime"


def _normalize_chapters(payload: dict) -> list[dict]:
    raw = payload.get("chapters")
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    for idx, ch in enumerate(raw, 1):
        if not isinstance(ch, dict):
            continue
        cid = str(ch.get("id") or f"ch_{idx}").strip()
        badge = str(ch.get("badge") or f"步骤 {idx}").strip()
        title = str(ch.get("title") or "").strip()
        items = [str(x).strip() for x in (ch.get("items") or []) if str(x).strip()]
        out.append({"id": cid, "badge": badge, "title": title, "items": items})
    return out


def _safe_chapter_id(chapter_id: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "_", chapter_id).strip("_")
    return cleaned[:48] or "chapter"


def _find_chapter(chapters: list[dict], chapter_id: str | None) -> dict | None:
    if not chapter_id:
        return None
    for ch in chapters:
        if ch.get("id") == chapter_id:
            return ch
    return None


def _collect_16_9_sfx_events(seg: dict, start_t: float, dur: float, visual_type: str) -> list[dict]:
    if dur <= 0.1:
        return []
    events: list[dict] = []
    if visual_type == "chapter_bumper":
        events.append({"time": start_t, "kind": "step_chime"})
    elif visual_type in ("split_agenda", "knowledge_graph"):
        events.append({"time": start_t, "kind": "whoosh"})
        nodes = seg.get("graphNodes") or seg.get("graph_nodes") or seg.get("cardItems") or seg.get("card_items") or []
        cnt = min(4, len(nodes)) if isinstance(nodes, list) and nodes else 2
        stagger = min(0.26, (dur * 0.5) / max(1, cnt))
        for i in range(cnt):
            pt = start_t + 0.14 + i * stagger
            if pt < start_t + dur - 0.12:
                events.append({"time": pt, "kind": "pop", "gain": 0.75})
    elif visual_type in ("screen_walkthrough", "screen_demo", "concept_visual"):
        if str(seg.get("callout") or "").strip() or isinstance(seg.get("calloutBox"), dict):
            events.append({"time": start_t + min(0.25, dur * 0.2), "kind": "pop", "gain": 0.85})
    return events


def _mux_16_9_layers(
    base_mp4: Path,
    audio_path: Path,
    duration: float,
    out_mp4: Path,
    *,
    overlays: list[Path] | None = None,
) -> Path:
    ov_list = [p for p in (overlays or []) if p and p.is_file()]
    cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(base_mp4), "-i", str(audio_path)]
    if not ov_list:
        cmd += [
            "-map", "0:v:0", "-map", "1:a:0",
            "-t", f"{duration:.3f}",
            "-c:v", "copy",
            "-c:a", "aac", "-ar", "44100", "-ac", "2",
            str(out_mp4),
        ]
        video._run(cmd)
        return out_mp4

    filters: list[str] = []
    cur = "0:v"
    for idx, ov in enumerate(ov_list, 2):
        cmd += ["-i", str(ov)]
        nxt = f"ov{idx}"
        filters.append(f"[{cur}][{idx}:v]overlay=0:0:repeatlast=1[{nxt}]")
        cur = nxt
    filters.append(f"[{cur}]format=yuv420p[vout]")
    cmd += [
        "-filter_complex", ";".join(filters),
        "-map", "[vout]", "-map", "1:a:0",
        "-t", f"{duration:.3f}",
        "-c:v", "libx264", "-preset", "veryfast", "-video_track_timescale", "15360",
        "-c:a", "aac", "-ar", "44100", "-ac", "2",
        str(out_mp4),
    ]
    video._run(cmd)
    return out_mp4


def _render_16_9_screen_image_clip(broll_img: Path, duration: float, out_mp4: Path, temp_dir: Path, seg_id: str) -> Path:
    """将静态截图居中放入右侧 1710x1080 主区，左侧 210px 填充 #0A0B0E。"""
    canvas = Image.new("RGB", (tutorial_mg.CANVAS_W, tutorial_mg.CANVAS_H), tutorial_mg.BG_DARK)
    with Image.open(broll_img) as im:
        src = im.convert("RGB")
        sw, sh = src.size
        area_w = tutorial_mg.CANVAS_W - tutorial_mg.SIDEBAR_W
        scale = min(area_w / max(1, sw), tutorial_mg.CANVAS_H / max(1, sh))
        fw, fh = max(2, int(sw * scale)), max(2, int(sh * scale))
        fg = src.resize((fw, fh), Image.Resampling.LANCZOS)
        fx = tutorial_mg.SIDEBAR_W + (area_w - fw) // 2
        fy = (tutorial_mg.CANVAS_H - fh) // 2
        canvas.paste(fg, (fx, fy))
    png_path = temp_dir / f"screen_img_{seg_id}.png"
    canvas.save(png_path, format="PNG")
    video._run([
        "ffmpeg", "-v", "error", "-y",
        "-loop", "1", "-framerate", "30", "-i", str(png_path),
        "-t", f"{duration:.3f}",
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage",
        "-pix_fmt", "yuv420p", "-video_track_timescale", "15360",
        str(out_mp4),
    ])
    return out_mp4


def _burn_16_9_subtitles(
    src_mp4: Path,
    cues: list[tuple[float, float, str]],
    out_mp4: Path,
    *,
    style: str,
    temp_dir: Path,
) -> Path:
    if not cues:
        return src_mp4
    font_size = 42
    font = packaging.find_font(font_size, bold=True, language="zh")
    safe_x0 = tutorial_mg.SIDEBAR_W + 40
    safe_w = tutorial_mg.CANVAS_W - safe_x0 - 40
    pad_x, pad_y = 26, 12

    cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(src_mp4)]
    filters: list[str] = []
    cur = "0:v"
    for ci, (s, e, txt) in enumerate(cues):
        png = temp_dir / f"sub169_{ci:03d}.png"
        dummy = Image.new("RGBA", (16, 16), (0, 0, 0, 0))
        d0 = ImageDraw.Draw(dummy)
        lines = packaging.wrap_lines(d0, txt, font, safe_w - pad_x * 2, language="zh", max_lines=2) or [txt[:24]]
        metrics = [d0.textbbox((0, 0), ln, font=font, stroke_width=2) for ln in lines]
        tw = max((m[2] - m[0] for m in metrics), default=40)
        lh_list = [max(font_size, m[3] - m[1]) for m in metrics]
        gap = 8
        box_w = min(safe_w, tw + pad_x * 2 + 8)
        box_h = sum(lh_list) + gap * max(0, len(lines) - 1) + pad_y * 2 + 6
        img = Image.new("RGBA", (box_w, box_h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(img)
        if style != "plain":
            dr.rounded_rectangle((0, 0, box_w - 1, box_h - 1), radius=min(18, box_h // 3), fill=(10, 11, 14, 195), outline=(255, 255, 255, 42), width=1)
        cy = pad_y
        for ln, lh, m in zip(lines, lh_list, metrics):
            lw = m[2] - m[0]
            tx = (box_w - lw) // 2 - m[0]
            ty = cy - m[1]
            dr.text((tx, ty), ln, font=font, fill=(255, 255, 255, 255), stroke_width=2, stroke_fill=(10, 11, 14, 240))
            cy += lh + gap
        img.save(png, format="PNG")
        cmd += ["-i", str(png)]
        ox = safe_x0 + (safe_w - box_w) // 2
        oy = max(24, tutorial_mg.CANVAS_H - 54 - box_h)
        nxt = f"sv{ci}"
        filters.append(f"[{cur}][{ci + 1}:v]overlay=x={ox}:y={oy}:enable='between(t,{max(0.0, s):.3f},{max(s + 0.05, e):.3f})'[{nxt}]")
        cur = nxt

    filters.append(f"[{cur}]format=yuv420p[vout]")
    cmd += [
        "-filter_complex", ";".join(filters),
        "-map", "[vout]", "-map", "0:a:0",
        "-c:v", "libx264", "-preset", "veryfast", "-video_track_timescale", "15360",
        "-c:a", "copy",
        str(out_mp4),
    ]
    video._run(cmd)
    return out_mp4


def _render_segment_clip_16_9(
    seg: dict,
    audio_path: Path,
    duration: float,
    work_dir: Path,
    temp_dir: Path,
    out_clip: Path,
    *,
    rec_video_path: Path | None,
    theme_accent: str,
    chapters: list[dict],
) -> Path:
    seg_id = str(seg["id"])
    raw_vtype = str(seg.get("visualType") or seg.get("visual_type") or "concept_visual")
    vtype_map = {
        "talking_head": "talking_full",
        "screen_demo": "screen_walkthrough",
        "info_card": "concept_visual",
    }
    visual_type = vtype_map.get(raw_vtype, raw_vtype)
    callout = str(seg.get("callout") or "").strip()
    callout_box = seg.get("calloutBox") if isinstance(seg.get("calloutBox"), dict) else None
    chapter_id = str(seg.get("chapterId") or seg.get("chapter_id") or "").strip() or None
    chapter = _find_chapter(chapters, chapter_id)

    broll_img = work_dir / f"seg_{seg_id}_broll.png"
    broll_vid = work_dir / f"seg_{seg_id}_broll.mp4"

    nav_png: Path | None = None
    if chapters and chapter_id and visual_type not in ("chapter_bumper", "split_agenda", "talking_full"):
        nav_png = temp_dir / f"nav_{seg_id}.png"
        tutorial_mg.render_chapter_sidebar_png(chapters, chapter_id, nav_png, accent=theme_accent)

    if visual_type == "chapter_bumper":
        badge = str((chapter or {}).get("badge") or callout or "步骤").strip()
        ch_title = str((chapter or {}).get("title") or seg.get("cardTitle") or seg.get("label") or "核心拆解").strip()
        silent = temp_dir / f"mg_bumper_{seg_id}.mp4"
        tutorial_mg.render_chapter_bumper_clip(badge, ch_title, duration, silent, accent=theme_accent)
        return _mux_16_9_layers(silent, audio_path, duration, out_clip)

    if visual_type == "split_agenda":
        agenda_title = str(seg.get("cardTitle") or seg.get("card_title") or seg.get("label") or "今日核心内容").strip()
        items = [str(x).strip() for x in (seg.get("cardItems") or seg.get("card_items") or []) if str(x).strip()]
        if not items and chapter:
            items = list(chapter.get("items") or [])
        silent = temp_dir / f"mg_agenda_{seg_id}.mp4"
        tutorial_mg.render_split_agenda_clip(
            agenda_title,
            items,
            duration,
            silent,
            rec_video_path=rec_video_path,
            accent=theme_accent,
        )
        return _mux_16_9_layers(silent, audio_path, duration, out_clip)

    if visual_type == "talking_full" and rec_video_path and rec_video_path.is_file():
        overlays: list[Path] = []
        if callout_box or callout:
            ov = temp_dir / f"callout_169_{seg_id}.png"
            tutorial_mg.render_screen_callout_png(callout_box, callout, ov, accent=theme_accent)
            overlays.append(ov)
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(rec_video_path), "-i", str(audio_path)]
        if overlays:
            cmd += ["-i", str(overlays[0])]
            fc = (
                f"[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,"
                f"fps=30,tpad=stop_mode=clone:stop_duration={duration:.3f}[base];"
                f"[base][2:v]overlay=0:0:repeatlast=1,format=yuv420p[vout]"
            )
            cmd += ["-filter_complex", fc, "-map", "[vout]", "-map", "1:a:0"]
        else:
            cmd += [
                "-vf",
                f"scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=30,"
                f"tpad=stop_mode=clone:stop_duration={duration:.3f},format=yuv420p",
                "-map", "0:v:0", "-map", "1:a:0",
            ]
        cmd += [
            "-t", f"{duration:.3f}",
            "-c:v", "libx264", "-preset", "veryfast", "-video_track_timescale", "15360",
            "-c:a", "aac", "-ar", "44100", "-ac", "2",
            str(out_clip),
        ]
        video._run(cmd)
        return out_clip

    overlays: list[Path] = []
    if visual_type == "knowledge_graph":
        base_mp4 = temp_dir / f"mg_kg_{seg_id}.mp4"
        tutorial_mg.render_knowledge_graph_clip(seg, duration, base_mp4, accent=theme_accent)
    elif visual_type == "screen_walkthrough":
        base_mp4 = temp_dir / f"fit_scr_{seg_id}.mp4"
        if broll_vid.is_file():
            tutorial_mg.speed_fit_screen_video(broll_vid, duration, base_mp4)
        elif broll_img.is_file():
            _render_16_9_screen_image_clip(broll_img, duration, base_mp4, temp_dir, seg_id)
        else:
            tutorial_mg.render_concept_visual_clip(seg, None, duration, base_mp4, accent=theme_accent)
        if callout_box or callout:
            c_png = temp_dir / f"callout_169_{seg_id}.png"
            tutorial_mg.render_screen_callout_png(callout_box, callout, c_png, accent=theme_accent)
            overlays.append(c_png)
    else:  # concept_visual / fallback
        base_mp4 = temp_dir / f"mg_concept_{seg_id}.mp4"
        img_arg = broll_img if broll_img.is_file() else None
        tutorial_mg.render_concept_visual_clip(seg, img_arg, duration, base_mp4, accent=theme_accent)

    if nav_png is not None:
        overlays.append(nav_png)

    if rec_video_path and rec_video_path.is_file():
        pre_avatar = temp_dir / f"pre_avatar_{seg_id}.mp4"
        _mux_16_9_layers(base_mp4, audio_path, duration, pre_avatar, overlays=overlays)
        return tutorial_mg.compose_circular_avatar_overlay(
            pre_avatar,
            rec_video_path,
            duration,
            out_clip,
            accent=theme_accent,
        )
    return _mux_16_9_layers(base_mp4, audio_path, duration, out_clip, overlays=overlays)


def render_segment_clip(
    seg: dict,
    audio_path: Path,
    duration: float,
    work_dir: Path,
    temp_dir: Path,
    out_clip: Path,
    *,
    rec_video_path: Path | None = None,
    aspect_ratio: str = "9:16",
    theme_accent: str = "lime",
    chapters: list[dict] | None = None,
) -> Path:
    """合成单段 1080x1920 或 1920x1080 @30fps 视频片段（含音频对齐）。"""
    if aspect_ratio == "16:9":
        return _render_segment_clip_16_9(
            seg,
            audio_path,
            duration,
            work_dir,
            temp_dir,
            out_clip,
            rec_video_path=rec_video_path,
            theme_accent=theme_accent,
            chapters=chapters or [],
        )

    seg_id = str(seg["id"])
    raw_visual_type = str(seg.get("visualType") or seg.get("visual_type") or "info_card")
    legacy_map = {"talking_full": "talking_head", "screen_walkthrough": "screen_demo"}
    visual_type = legacy_map.get(raw_visual_type, raw_visual_type)
    callout = str(seg.get("callout") or "").strip()
    pip_camera = bool(seg.get("pipCamera") if "pipCamera" in seg else seg.get("pip_camera", False))

    broll_img = work_dir / f"seg_{seg_id}_broll.png"
    broll_vid = work_dir / f"seg_{seg_id}_broll.mp4"

    # 1. Talking head full screen
    if visual_type == "talking_head" and rec_video_path and rec_video_path.is_file():
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(rec_video_path), "-i", str(audio_path)]
        ov_png = None
        if callout:
            ov_png = temp_dir / f"callout_{seg_id}.png"
            _render_callout_overlay(callout, ov_png)
            cmd += ["-i", str(ov_png)]
        if ov_png is not None:
            fc = (
                f"[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,"
                f"fps=30,tpad=stop_mode=clone:stop_duration={duration:.3f}[base];"
                f"[base][2:v]overlay=0:0:repeatlast=1,format=yuv420p[vout]"
            )
            cmd += ["-filter_complex", fc, "-map", "[vout]", "-map", "1:a"]
        else:
            cmd += [
                "-vf",
                f"scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,"
                f"tpad=stop_mode=clone:stop_duration={duration:.3f},format=yuv420p",
                "-map", "0:v:0", "-map", "1:a:0",
            ]
        cmd += [
            "-t", f"{duration:.3f}",
            "-c:v", "libx264", "-preset", "veryfast", "-video_track_timescale", "15360",
            "-c:a", "aac", "-ar", "44100", "-ac", "2",
            str(out_clip),
        ]
        video._run(cmd)
        return out_clip

    # 2. Screen demo (image or video, optional PiP camera)
    if visual_type == "screen_demo" and (broll_img.is_file() or broll_vid.is_file()):
        if broll_img.is_file():
            framed_png = temp_dir / f"framed_{seg_id}.png"
            render_broll_background(broll_img, callout, framed_png)
            if pip_camera and rec_video_path and rec_video_path.is_file():
                fc = (
                    f"[1:v]scale=280:370:force_original_aspect_ratio=increase,crop=280:370,fps=30,"
                    f"tpad=stop_mode=clone:stop_duration={duration:.3f}[pip];"
                    f"[0:v][pip]overlay=x=740:y=1020:repeatlast=1,format=yuv420p[vout]"
                )
                video._run([
                    "ffmpeg", "-v", "error", "-y",
                    "-loop", "1", "-framerate", "30", "-i", str(framed_png),
                    "-i", str(rec_video_path),
                    "-i", str(audio_path),
                    "-filter_complex", fc,
                    "-map", "[vout]", "-map", "2:a:0",
                    "-t", f"{duration:.3f}",
                    "-c:v", "libx264", "-preset", "veryfast", "-video_track_timescale", "15360",
                    "-c:a", "aac", "-ar", "44100", "-ac", "2",
                    str(out_clip),
                ])
                return out_clip
            return video.make_clip(framed_png, audio_path, duration, out_clip, {"width": 1080, "height": 1920, "fps": 30})

        # broll video
        cmd = [
            "ffmpeg", "-v", "error", "-y",
            "-stream_loop", "-1", "-i", str(broll_vid),
            "-i", str(audio_path),
        ]
        extra_idx = 2
        ov_idx: int | None = None
        pip_idx: int | None = None
        if callout:
            ov_png = temp_dir / f"callout_{seg_id}.png"
            _render_callout_overlay(callout, ov_png)
            cmd += ["-i", str(ov_png)]
            ov_idx = extra_idx
            extra_idx += 1
        if pip_camera and rec_video_path and rec_video_path.is_file():
            cmd += ["-i", str(rec_video_path)]
            pip_idx = extra_idx
            extra_idx += 1

        filters = [
            "[0:v]split=2[bsrc][fsrc]",
            "[bsrc]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:4,eq=brightness=-0.15,fps=30[bg]",
            "[fsrc]scale=996:1020:force_original_aspect_ratio=decrease,fps=30[fg]",
            "[bg][fg]overlay=(W-w)/2:(H-h)/2-60[comp0]",
        ]
        curr = "comp0"
        if ov_idx is not None:
            filters.append(f"[{curr}][{ov_idx}:v]overlay=0:0:repeatlast=1[comp1]")
            curr = "comp1"
        if pip_idx is not None:
            filters.append(
                f"[{pip_idx}:v]scale=280:370:force_original_aspect_ratio=increase,crop=280:370,fps=30,"
                f"tpad=stop_mode=clone:stop_duration={duration:.3f}[pip]"
            )
            filters.append(f"[{curr}][pip]overlay=x=740:y=1020:repeatlast=1[comp2]")
            curr = "comp2"
        filters.append(f"[{curr}]format=yuv420p[vout]")

        cmd += [
            "-filter_complex", ";".join(filters),
            "-map", "[vout]", "-map", "1:a:0",
            "-t", f"{duration:.3f}",
            "-c:v", "libx264", "-preset", "veryfast", "-video_track_timescale", "15360",
            "-c:a", "aac", "-ar", "44100", "-ac", "2",
            str(out_clip),
        ]
        video._run(cmd)
        return out_clip

    # 3. Info card (default or fallback when recording/broll absent)
    card_png = temp_dir / f"card_{seg_id}.png"
    render_info_card(seg, card_png, width=1080, height=1920)
    return video.make_clip(card_png, audio_path, duration, out_clip, {"width": 1080, "height": 1920, "fps": 30})


def prepare_compose_request(scope: str, ident: str, body: dict) -> Path:
    if not isinstance(body, dict):
        raise ValueError("口播合成请求体格式不正确")
    segments = body.get("segments")
    if not isinstance(segments, list) or not segments:
        raise ValueError("口播项目至少需要 1 个段落")
    for seg in segments:
        if not isinstance(seg, dict):
            raise ValueError("分段数据格式不正确")
        validate_seg_id(str(seg.get("id") or ""))
        if not str(seg.get("narration") or "").strip():
            raise ValueError("每个口播段落都需要填写口播文案")
    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    req_path = work / "compose_request.json"
    with artifact_path(req_path) as tmp:
        tmp.write_text(json.dumps(body, ensure_ascii=False, indent=2), encoding="utf-8")
    return req_path


def _resolve_voice(scope: str, payload: dict) -> dict | None:
    voice_id = str(payload.get("voiceId") or payload.get("voice_id") or "").strip()
    if voice_id:
        return A.voice_snapshot(scope, voice_id)
    return None


def compose(cfg: dict, scope: str, ident: str) -> dict:
    work = folder(scope, ident)
    req_path = work / "compose_request.json"
    if not req_path.is_file():
        raise FileNotFoundError("找不到口播合成配置，请重新提交合成")
    payload = json.loads(req_path.read_text(encoding="utf-8"))
    segments = payload["segments"]
    aspect_ratio = _resolve_aspect_ratio(payload)
    theme_accent = _resolve_theme_accent(payload)
    chapters = _normalize_chapters(payload)
    canvas_w = tutorial_mg.CANVAS_W if aspect_ratio == "16:9" else 1080
    canvas_h = tutorial_mg.CANVAS_H if aspect_ratio == "16:9" else 1920

    trim_silence = bool(payload.get("trimSilence") if "trimSilence" in payload else payload.get("trim_silence", True))
    builtin_voice = str(payload.get("builtinVoice") or payload.get("builtin_voice") or "Vivian").strip() or "Vivian"
    title = str(payload.get("title") or "AI 前沿口播").strip()
    cover_title = str(payload.get("coverTitle") or payload.get("cover_title") or title).strip()
    cover_subtitle = str(payload.get("coverSubtitle") or payload.get("cover_subtitle") or "").strip()

    raw_pack = payload.get("packaging") if isinstance(payload.get("packaging"), dict) else {}
    pack_cfg = packaging.normalize_packaging(
        {
            "hard_subtitles": raw_pack.get("hardSubtitles", raw_pack.get("hard_subtitles", True)),
            "subtitle_style": raw_pack.get("subtitleStyle", raw_pack.get("subtitle_style", "highlight")),
            "safe_zone": "channels_video",
            "bgm_preset": raw_pack.get("bgmPreset", raw_pack.get("bgm_preset", "tech")),
            "cover_title": cover_title,
            "cover_subtitle": cover_subtitle,
        },
        fallback_title=title,
    )

    need_tts = any(
        not (work / f"seg_{seg['id']}_rec.mp4").is_file() and not (work / f"seg_{seg['id']}_rec.wav").is_file()
        for seg in segments
    )
    voice_snap = _resolve_voice(scope, payload) if need_tts else None
    voice_engine = tts.Voice(cfg["tts"]) if need_tts else None

    total_segs = len(segments)
    print(f"[{time.strftime('%H:%M:%S')}] 口播合片（{aspect_ratio}）：共 {total_segs} 段待处理", flush=True)

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        temp_dir = Path(tmp)
        clips: list[Path] = []
        srt_lines: list[tuple[float, float, str]] = []
        sfx_events: list[dict] = []
        cursor_t = 0.0

        for idx, seg in enumerate(segments, 1):
            seg_id = str(seg["id"])
            narration = str(seg["narration"]).strip()
            rec_mp4 = work / f"seg_{seg_id}_rec.mp4"
            rec_wav = work / f"seg_{seg_id}_rec.wav"

            print(f"[{time.strftime('%H:%M:%S')}] 口播 · 信息卡与素材处理 [{idx}/{total_segs}]", flush=True)

            rec_video_path: Path | None = None
            audio_wav = temp_dir / f"audio_{seg_id}.wav"

            if rec_mp4.is_file():
                trimmed_mp4 = temp_dir / f"trimmed_{seg_id}.mp4"
                dur = trim_recording_media(
                    rec_mp4, trimmed_mp4, has_video=True,
                    trim_silence=trim_silence and not seg.get("localPausesShortened"),
                )
                rec_video_path = trimmed_mp4
                video._run([
                    "ffmpeg", "-v", "error", "-y", "-i", str(trimmed_mp4),
                    "-vn", "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", str(audio_wav),
                ])
            elif rec_wav.is_file():
                dur = trim_recording_media(rec_wav, audio_wav, has_video=False, trim_silence=trim_silence)
            else:
                assert voice_engine is not None
                raw_tts = temp_dir / f"tts_{seg_id}.wav"
                _synthesize_with_engine(voice_engine, narration, raw_tts, voice_snap, builtin_voice)
                dur = trim_recording_media(raw_tts, audio_wav, has_video=False, trim_silence=False)

            clip_path = temp_dir / f"clip_{idx:03d}.mp4"
            render_segment_clip(
                seg,
                audio_wav,
                dur,
                work,
                temp_dir,
                clip_path,
                rec_video_path=rec_video_path,
                aspect_ratio=aspect_ratio,
                theme_accent=theme_accent,
                chapters=chapters,
            )
            clips.append(clip_path)

            if aspect_ratio == "16:9":
                vtype = str(seg.get("visualType") or seg.get("visual_type") or "concept_visual")
                sfx_events.extend(_collect_16_9_sfx_events(seg, cursor_t, dur, vtype))

            seg_end = cursor_t + dur
            srt_lines.append((cursor_t, seg_end, narration))
            cursor_t = seg_end

        max_chars = 24 if aspect_ratio == "16:9" else 16
        cues = subtitle.build_cues(srt_lines, max_chars=max_chars, language="zh")
        srt_path = work / "subtitles.srt"
        srt_text = subtitle.build_srt(srt_lines, max_chars=max_chars, language="zh")
        with artifact_path(srt_path) as tmp_srt:
            tmp_srt.write_text(srt_text, encoding="utf-8")

        raw_concat = temp_dir / "raw_concat.mp4"
        video.concat(clips, None, raw_concat, language="zh")

        pack_src = raw_concat
        effective_pack_cfg = dict(pack_cfg)
        if aspect_ratio == "16:9":
            sfx_wav = temp_dir / "sfx_track.wav"
            tutorial_mg.synthesize_sfx_track(sfx_events, max(0.5, cursor_t), sfx_wav)
            if sfx_events:
                raw_with_sfx = temp_dir / "raw_with_sfx.mp4"
                video._run([
                    "ffmpeg", "-v", "error", "-y",
                    "-i", str(raw_concat), "-i", str(sfx_wav),
                    "-filter_complex", "[1:a]volume=0.35[sfx];[0:a][sfx]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]",
                    "-map", "0:v:0", "-map", "[aout]",
                    "-c:v", "copy", "-c:a", "aac", "-ar", "44100", "-ac", "2",
                    str(raw_with_sfx),
                ])
                pack_src = raw_with_sfx
            if pack_cfg.get("hard_subtitles") and cues:
                subbed_16_9 = temp_dir / "subbed_16_9.mp4"
                _burn_16_9_subtitles(
                    pack_src,
                    cues,
                    subbed_16_9,
                    style=str(pack_cfg.get("subtitle_style") or "pill"),
                    temp_dir=temp_dir,
                )
                pack_src = subbed_16_9
            effective_pack_cfg["hard_subtitles"] = False

        final_mp4 = work / "final.mp4"
        print(f"[{time.strftime('%H:%M:%S')}] 口播合片：烧录安全区字幕与混音", flush=True)
        with artifact_path(final_mp4) as tmp_final:
            packaging.apply_video_packaging(
                pack_src,
                cues,
                tmp_final,
                effective_pack_cfg,
                width=canvas_w,
                height=canvas_h,
                duration=max(0.5, cursor_t),
                language="zh",
                srt=srt_path,
            )

        cover_9_16 = work / "cover.png"
        if aspect_ratio == "16:9":
            print(f"[{time.strftime('%H:%M:%S')}] 口播合片：生成 16:9 与 9:16 封面", flush=True)
            cover_16_9 = work / "cover_16_9.png"
            packaging.adapt_cover(
                final_mp4,
                cover_16_9,
                ratio="16:9",
                cover_title=cover_title,
                cover_subtitle=cover_subtitle,
                language="zh",
            )
            packaging.adapt_cover(
                final_mp4,
                cover_9_16,
                ratio="9:16",
                cover_title=cover_title,
                cover_subtitle=cover_subtitle,
                language="zh",
            )
        else:
            print(f"[{time.strftime('%H:%M:%S')}] 口播合片：生成视频号 6:7 与 9:16 封面", flush=True)
            cover_6_7 = work / "cover_6_7.png"
            packaging.adapt_cover(
                final_mp4,
                cover_9_16,
                ratio="9:16",
                cover_title=cover_title,
                cover_subtitle=cover_subtitle,
                language="zh",
            )
            packaging.adapt_cover(
                final_mp4,
                cover_6_7,
                ratio="6:7",
                cover_title=cover_title,
                cover_subtitle=cover_subtitle,
                language="zh",
            )

    result = {
        "durationSec": round(cursor_t, 2),
        "segmentCount": total_segs,
        "aspectRatio": aspect_ratio,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    with artifact_path(work / "compose_result.json") as tmp_res:
        tmp_res.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    print(f"[{time.strftime('%H:%M:%S')}] 口播合片完成 ✅（{cursor_t:.1f} 秒）", flush=True)
    return result


def _normalize_pack_video(src_mp4: Path, out_mp4: Path, *, width: int = 1080, height: int = 1920) -> None:
    """将口播单段视频统一为目标分辨率 @30fps 且不含任何贴片的干净轨道片段。"""
    video._run([
        "ffmpeg", "-v", "error", "-y", "-i", str(src_mp4),
        "-vf", f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height},fps=30,format=yuv420p",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-video_track_timescale", "15360",
        "-c:a", "aac", "-ar", "44100", "-ac", "2",
        "-movflags", "+faststart",
        str(out_mp4),
    ])


def _render_pack_mg_clip(
    seg: dict,
    visual_type: str,
    render_dur: float,
    out_mp4: Path,
    *,
    broll_img: Path,
    chapters: list[dict],
    chapter_id: str | None,
    theme_accent: str,
) -> Path:
    chapter = _find_chapter(chapters, chapter_id)
    if visual_type == "chapter_bumper":
        badge = str((chapter or {}).get("badge") or seg.get("callout") or "步骤").strip()
        ch_title = str((chapter or {}).get("title") or seg.get("cardTitle") or seg.get("label") or "核心拆解").strip()
        return tutorial_mg.render_chapter_bumper_clip(badge, ch_title, render_dur, out_mp4, accent=theme_accent)
    if visual_type == "split_agenda":
        agenda_title = str(seg.get("cardTitle") or seg.get("card_title") or seg.get("label") or "今日核心内容").strip()
        items = [str(x).strip() for x in (seg.get("cardItems") or seg.get("card_items") or []) if str(x).strip()]
        if not items and chapter:
            items = list(chapter.get("items") or [])
        return tutorial_mg.render_split_agenda_clip(
            agenda_title,
            items,
            render_dur,
            out_mp4,
            rec_video_path=None,
            accent=theme_accent,
        )
    if visual_type == "knowledge_graph":
        return tutorial_mg.render_knowledge_graph_clip(seg, render_dur, out_mp4, accent=theme_accent)
    img_arg = broll_img if broll_img.is_file() else None
    return tutorial_mg.render_concept_visual_clip(seg, img_arg, render_dur, out_mp4, accent=theme_accent)


def _build_chatcut_prompt(
    *,
    title: str,
    topic: str,
    cover_title: str,
    cover_subtitle: str,
    clips: list[dict],
    has_aroll_merged: bool,
    aspect_ratio: str = "9:16",
) -> str:
    if aspect_ratio == "16:9":
        header = f"请帮我把这条「{title}」16:9 横屏（1920×1080，秋芝风深度教程结构）精剪为可直接发布的成片。"
    else:
        header = f"请帮我把这条「{title}」9:16 竖屏（1080×1920，适配微信视频号安全区）AI 前沿口播精剪为可直接发布的成片。"
    lines: list[str] = [
        header,
        "",
        "【工程要求】",
        "1. 语音剪辑：已导入分段的干净口播 A-roll（如有需要请对说话部分做去口癖、停顿、重复处理，保持真人口播自然呼吸感与连贯语义，不要切碎句子）。",
        "2. 字幕：为口播开启清晰易读的高对比动态字幕" + ("（留出左侧 210px 导航栏及左下角圆头像安全区）" if aspect_ratio == "16:9" else "（留出视频号底部与右侧交互安全区）") + "，对关键数字、结论词和对比结论做重点高亮。",
        "3. AI 人声隔离与背景音乐：对口播人声做适当人声增强/降噪；如有背景音乐请匹配轻量科技感纯音乐，并在人声说话时自动闪避降音。",
        "4. B-roll 与 MG 动画编排：",
    ]
    if has_aroll_merged:
        lines.append("   - 素材目录里同时附带了无贴片合并版 `aroll_merged.mp4` 与逐段 `clips/`，时间轴已按段落依次铺好并标注分段标记。")
    for clip in clips:
        idx = clip["index"]
        label = clip["label"]
        callout = clip.get("callout") or ""
        card_title = clip.get("cardTitle") or ""
        card_metric = clip.get("cardMetric") or ""
        card_items = clip.get("cardItems") or []
        broll = clip.get("broll")
        notes: list[str] = []
        if clip.get("kind") == "video":
            notes.append("保留真人口播主画面")
        elif clip.get("kind") == "audio":
            notes.append("本段为纯配音，请用 MG 动画/B-roll 铺满画面")
        else:
            notes.append("本段未录制，可用旁白/配音 + MG 动画信息卡呈现")
        if broll:
            broll_name = broll.get("fileName") or broll.get("relPath")
            if clip.get("pipCamera") and clip.get("kind") == "video":
                notes.append(f"在口播上方叠加 B-roll `{broll_name}`（圆角画中画或切全屏展示核心画面，注意不要遮挡人脸与字幕）")
            else:
                notes.append(f"切入全屏 B-roll `{broll_name}` 展示")
        mg_parts = [p for p in [callout, card_title, card_metric] if p]
        if card_items:
            mg_parts.append("；".join(str(x) for x in card_items[:3]))
        if mg_parts:
            notes.append(f"在关键句处弹出动态 MG 动画强调：{'｜'.join(mg_parts)}")
        lines.append(f"   - 第 {idx} 段【{label}】（{clip['startSec']:.1f}s–{clip['endSec']:.1f}s）：" + "；".join(notes) + "。")

    spec_hint = "1920×1080 30fps" if aspect_ratio == "16:9" else "1080×1920 30fps"
    lines.extend([
        "",
        f"【主题背景】{topic}",
        f"【封面参考文案】主标题：{cover_title}" + (f" ｜ 副标题：{cover_subtitle}" if cover_subtitle else ""),
        f"【交付检查】成片输出 {spec_hint}，确认无黑屏/静止帧、字幕无错别字且不遮挡口播人脸与顶部角标。",
    ])
    return "\n".join(lines)


def _build_script_markdown(
    *,
    title: str,
    topic: str,
    cover_title: str,
    cover_subtitle: str,
    personal_take: str,
    clips: list[dict],
    source_urls: list[dict],
) -> str:
    lines: list[str] = [
        f"# {title}",
        "",
        f"- **主题**：{topic}",
        f"- **封面大字（6:7 / 9:16）**：{cover_title}" + (f" / {cover_subtitle}" if cover_subtitle else ""),
    ]
    if personal_take:
        lines.append(f"- **作者实测观点**：{personal_take}")
    lines.extend(["", "## 分段脚本与素材清单", ""])
    for clip in clips:
        lines.append(f"### #{clip['index']} {clip['label']} (`{clip['segId']}`)")
        if clip.get("relPath"):
            lines.append(f"- **口播素材**：`{clip['relPath']}`（{clip['kind']}，{clip['durationSec']:.2f}s，时间轴 {clip['startSec']:.2f}s–{clip['endSec']:.2f}s）")
        else:
            lines.append("- **口播素材**：未录制（待补录或配音）")
        if clip.get("broll"):
            lines.append(f"- **B-roll 素材**：`{clip['broll']['relPath']}`（{clip['broll']['kind']}）")
        if clip.get("callout"):
            lines.append(f"- **顶部重点词**：{clip['callout']}")
        if clip.get("cardTitle") or clip.get("cardMetric") or clip.get("cardItems"):
            lines.append(
                f"- **MG 卡片建议**：{clip.get('cardTitle') or ''} {clip.get('cardMetric') or ''} "
                + ("｜".join(clip.get("cardItems") or []))
            )
        lines.extend(["", f"> {clip['narration']}", ""])

    if source_urls:
        lines.extend(["## 参考信源", ""])
        for src in source_urls:
            s_title = str(src.get("title") or "").strip()
            s_url = str(src.get("url") or "").strip()
            s_plat = str(src.get("platform") or "来源").strip()
            if s_title and s_url:
                lines.append(f"- [{s_plat}] [{s_title}]({s_url})")
    return "\n".join(lines).rstrip() + "\n"


def export_chatcut_pack(scope: str, ident: str, payload: dict) -> dict:
    """导出 Route A 标准化 ChatCut / 剪映精剪素材包与打包 ZIP，含干净无贴片 A-roll。"""
    if not isinstance(payload, dict):
        raise ValueError("素材包导出请求体格式不正确")
    segments = payload.get("segments")
    if not isinstance(segments, list) or not segments:
        raise ValueError("口播项目至少需要 1 个段落")
    for seg in segments:
        if not isinstance(seg, dict):
            raise ValueError("分段数据格式不正确")
        validate_seg_id(str(seg.get("id") or ""))
        if not str(seg.get("narration") or "").strip():
            raise ValueError("每个口播段落都需要填写口播文案")

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    aspect_ratio = _resolve_aspect_ratio(payload)
    theme_accent = _resolve_theme_accent(payload)
    chapters = _normalize_chapters(payload)
    canvas_w = tutorial_mg.CANVAS_W if aspect_ratio == "16:9" else 1080
    canvas_h = tutorial_mg.CANVAS_H if aspect_ratio == "16:9" else 1920

    trim_silence = bool(payload.get("trimSilence") if "trimSilence" in payload else payload.get("trim_silence", True))
    title = str(payload.get("title") or "AI 前沿口播").strip() or "AI 前沿口播"
    topic = str(payload.get("topic") or title).strip() or title
    cover_title = str(payload.get("coverTitle") or payload.get("cover_title") or title).strip() or title
    cover_subtitle = str(payload.get("coverSubtitle") or payload.get("cover_subtitle") or "").strip()
    personal_take = str(payload.get("personalTake") or payload.get("personal_take") or "").strip()
    raw_sources = payload.get("sourceUrls") if isinstance(payload.get("sourceUrls"), list) else []
    source_urls = [s for s in raw_sources if isinstance(s, dict)]

    pack_dir = work / "chatcut_pack"
    zip_path = work / "chatcut_pack.zip"
    aroll_work_path = work / "aroll_merged.mp4"

    with tempfile.TemporaryDirectory(dir=work) as tmp_root:
        tmp_path = Path(tmp_root)
        stage_dir = tmp_path / "chatcut_pack"
        clips_dir = stage_dir / "clips"
        broll_dir = stage_dir / "broll"
        norm_dir = tmp_path / "norm"
        stage_dir.mkdir(parents=True, exist_ok=True)
        clips_dir.mkdir(parents=True, exist_ok=True)
        broll_dir.mkdir(parents=True, exist_ok=True)
        norm_dir.mkdir(parents=True, exist_ok=True)

        mg_dir = stage_dir / "mg"
        fit_dir = stage_dir / "broll_fit"
        overlays_dir = stage_dir / "overlays"
        sfx_dir = stage_dir / "sfx"
        if aspect_ratio == "16:9":
            mg_dir.mkdir(parents=True, exist_ok=True)
            fit_dir.mkdir(parents=True, exist_ok=True)
            overlays_dir.mkdir(parents=True, exist_ok=True)
            sfx_dir.mkdir(parents=True, exist_ok=True)

        clip_records: list[dict] = []
        norm_videos: list[Path] = []
        srt_lines: list[tuple[float, float, str]] = []
        sfx_events: list[dict] = []
        nav_generated: set[str] = set()
        first_visual_src: Path | None = None
        cursor_t = 0.0
        sfx_cursor = 0.0
        recorded_count = 0

        for idx, seg in enumerate(segments, 1):
            seg_id = str(seg["id"])
            role = str(seg.get("role") or "demo")
            label = str(seg.get("label") or role).strip()
            narration = str(seg.get("narration") or "").strip()
            callout = str(seg.get("callout") or "").strip()
            callout_box = seg.get("calloutBox") if isinstance(seg.get("calloutBox"), dict) else None
            chapter_id = str(seg.get("chapterId") or seg.get("chapter_id") or "").strip() or None
            default_vtype = "talking_full" if aspect_ratio == "16:9" else "info_card"
            visual_type = str(seg.get("visualType") or seg.get("visual_type") or default_vtype)
            pip_camera = bool(seg.get("pipCamera") if "pipCamera" in seg else seg.get("pip_camera", False))
            card_items = [str(x).strip() for x in (seg.get("cardItems") or []) if str(x).strip()][:4]

            rec_mp4 = work / f"seg_{seg_id}_rec.mp4"
            rec_wav = work / f"seg_{seg_id}_rec.wav"

            kind = "none"
            rel_path: str | None = None
            duration_sec = 0.0
            start_sec = cursor_t
            end_sec = cursor_t

            if rec_mp4.is_file():
                out_clip = clips_dir / f"{idx:02d}_{seg_id}.mp4"
                duration_sec = trim_recording_media(
                    rec_mp4, out_clip, has_video=True,
                    trim_silence=trim_silence and not seg.get("localPausesShortened"),
                )
                norm_clip = norm_dir / f"{idx:02d}_{seg_id}.mp4"
                _normalize_pack_video(out_clip, norm_clip, width=canvas_w, height=canvas_h)
                norm_videos.append(norm_clip)
                kind = "video"
                rel_path = f"clips/{out_clip.name}"
                recorded_count += 1
                end_sec = start_sec + duration_sec
                cursor_t = end_sec
                srt_lines.append((start_sec, end_sec, narration))
            elif rec_wav.is_file():
                out_clip = clips_dir / f"{idx:02d}_{seg_id}.wav"
                duration_sec = trim_recording_media(rec_wav, out_clip, has_video=False, trim_silence=trim_silence)
                kind = "audio"
                rel_path = f"clips/{out_clip.name}"
                recorded_count += 1
                end_sec = start_sec + duration_sec
                cursor_t = end_sec
                srt_lines.append((start_sec, end_sec, narration))

            broll_meta: dict | None = None
            broll_img = work / f"seg_{seg_id}_broll.png"
            broll_vid = work / f"seg_{seg_id}_broll.mp4"
            if broll_img.is_file():
                dst = broll_dir / f"{idx:02d}_{seg_id}_broll.png"
                shutil.copy2(broll_img, dst)
                broll_meta = {
                    "kind": "image",
                    "fileName": dst.name,
                    "relPath": f"broll/{dst.name}",
                    "absPath": str((pack_dir / "broll" / dst.name).resolve()),
                }
                if first_visual_src is None:
                    first_visual_src = dst
            elif broll_vid.is_file():
                dst = broll_dir / f"{idx:02d}_{seg_id}_broll.mp4"
                shutil.copy2(broll_vid, dst)
                broll_meta = {
                    "kind": "video",
                    "fileName": dst.name,
                    "relPath": f"broll/{dst.name}",
                    "absPath": str((pack_dir / "broll" / dst.name).resolve()),
                }
                if first_visual_src is None:
                    first_visual_src = dst

            mg_asset_path: str | None = None
            nav_overlay_path: str | None = None
            callout_overlay_path: str | None = None
            screen_fit_path: str | None = None

            if aspect_ratio == "16:9":
                render_dur = duration_sec if duration_sec > 0.0 else max(2.5, min(6.0, len(narration) * 0.22))
                ev_start = start_sec if duration_sec > 0.0 else sfx_cursor
                sfx_events.extend(_collect_16_9_sfx_events(seg, ev_start, render_dur, visual_type))
                sfx_cursor = ev_start + render_dur

                need_mg = False
                mg_visual_type = visual_type
                mg_seg = seg
                if visual_type in ("knowledge_graph", "split_agenda", "chapter_bumper", "concept_visual"):
                    need_mg = True
                elif visual_type in ("talking_full", "talking_head") and kind != "video":
                    need_mg = True
                    mg_visual_type = "concept_visual"
                elif visual_type in ("screen_walkthrough", "screen_demo") and not broll_vid.is_file() and not broll_img.is_file():
                    need_mg = True
                    mg_visual_type = "concept_visual"
                    if not (seg.get("cardItems") or seg.get("card_items")) and seg.get("screenTask"):
                        mg_seg = {**seg, "cardItems": [str(seg.get("screenTask") or "").strip()]}

                if need_mg:
                    mg_name = f"{idx:02d}_{seg_id}.mp4"
                    stage_mg = mg_dir / mg_name
                    _render_pack_mg_clip(
                        mg_seg,
                        mg_visual_type,
                        render_dur,
                        stage_mg,
                        broll_img=broll_img,
                        chapters=chapters,
                        chapter_id=chapter_id,
                        theme_accent=theme_accent,
                    )
                    mg_asset_path = str((pack_dir / "mg" / mg_name).resolve())
                    if first_visual_src is None:
                        first_visual_src = stage_mg

                if visual_type in ("screen_walkthrough", "screen_demo") and broll_vid.is_file():
                    fit_name = f"{idx:02d}_{seg_id}_screen.mp4"
                    stage_fit = fit_dir / fit_name
                    tutorial_mg.speed_fit_screen_video(broll_vid, render_dur, stage_fit)
                    screen_fit_path = str((pack_dir / "broll_fit" / fit_name).resolve())
                    if first_visual_src is None:
                        first_visual_src = stage_fit

                if chapters and chapter_id and visual_type not in ("chapter_bumper", "split_agenda", "talking_full", "talking_head"):
                    safe_cid = _safe_chapter_id(chapter_id)
                    nav_name = f"nav_{safe_cid}.png"
                    stage_nav = overlays_dir / nav_name
                    if safe_cid not in nav_generated:
                        tutorial_mg.render_chapter_sidebar_png(chapters, chapter_id, stage_nav, accent=theme_accent)
                        nav_generated.add(safe_cid)
                    nav_overlay_path = str((pack_dir / "overlays" / nav_name).resolve())

                if visual_type in ("screen_walkthrough", "screen_demo") and (broll_vid.is_file() or broll_img.is_file()) and (callout_box or callout):
                    callout_name = f"callout_{idx:02d}_{seg_id}.png"
                    stage_callout = overlays_dir / callout_name
                    tutorial_mg.render_screen_callout_png(callout_box, callout, stage_callout, accent=theme_accent)
                    callout_overlay_path = str((pack_dir / "overlays" / callout_name).resolve())

            clip_records.append({
                "index": idx,
                "segId": seg_id,
                "role": role,
                "label": label,
                "narration": narration,
                "chapterId": chapter_id,
                "visualType": visual_type,
                "pipCamera": pip_camera,
                "callout": callout,
                "cardTitle": str(seg.get("cardTitle") or "").strip(),
                "cardMetric": str(seg.get("cardMetric") or "").strip(),
                "cardItems": card_items,
                "kind": kind,
                "relPath": rel_path,
                "absPath": str((pack_dir / rel_path).resolve()) if rel_path else None,
                "durationSec": round(duration_sec, 3),
                "startSec": round(start_sec, 3),
                "endSec": round(end_sec, 3),
                "broll": broll_meta,
                "mgAssetPath": mg_asset_path,
                "navOverlayPath": nav_overlay_path,
                "calloutOverlayPath": callout_overlay_path,
                "screenFitPath": screen_fit_path,
            })

        aroll_asset: str | None = None
        if norm_videos:
            merged_stage = stage_dir / "aroll_merged.mp4"
            if len(norm_videos) == 1:
                shutil.copy2(norm_videos[0], merged_stage)
            else:
                video.concat(norm_videos, None, merged_stage, language="zh")
            with artifact_path(aroll_work_path) as tmp_merged:
                shutil.copy2(merged_stage, tmp_merged)
            aroll_asset = "aroll_merged.mp4"
        else:
            aroll_work_path.unlink(missing_ok=True)

        sfx_pack_path: str | None = None
        if aspect_ratio == "16:9":
            stage_sfx = sfx_dir / "sfx_track.wav"
            tutorial_mg.synthesize_sfx_track(sfx_events, max(1.0, cursor_t or sfx_cursor), stage_sfx)
            sfx_pack_path = str((pack_dir / "sfx" / "sfx_track.wav").resolve())

        cover_9_16 = work / "cover.png"
        cover_6_7 = work / "cover_6_7.png"
        cover_16_9 = work / "cover_16_9.png"
        if not cover_6_7.is_file() and aroll_work_path.is_file():
            packaging.adapt_cover(
                aroll_work_path,
                cover_6_7,
                ratio="6:7",
                cover_title=cover_title,
                cover_subtitle=cover_subtitle,
                language="zh",
            )
        if not cover_9_16.is_file() and aroll_work_path.is_file():
            packaging.adapt_cover(
                aroll_work_path,
                cover_9_16,
                ratio="9:16",
                cover_title=cover_title,
                cover_subtitle=cover_subtitle,
                language="zh",
            )

        cover_16_9_pack: str | None = None
        if aspect_ratio == "16:9":
            if not cover_16_9.is_file():
                cover_src = aroll_work_path if aroll_work_path.is_file() else first_visual_src
                if cover_src is None or not cover_src.is_file():
                    cover_src = tmp_path / "cover_fallback_src.mp4"
                    tutorial_mg.render_chapter_bumper_clip("AI 教程", cover_title, 0.8, cover_src, accent=theme_accent)
                packaging.adapt_cover(
                    cover_src,
                    cover_16_9,
                    ratio="16:9",
                    cover_title=cover_title,
                    cover_subtitle=cover_subtitle,
                    language="zh",
                )
            if cover_16_9.is_file():
                shutil.copy2(cover_16_9, stage_dir / "cover_16_9.png")
                cover_16_9_pack = str((pack_dir / "cover_16_9.png").resolve())

        cover_6_7_pack: str | None = None
        if cover_6_7.is_file():
            shutil.copy2(cover_6_7, stage_dir / "cover_6_7.png")
            cover_6_7_pack = str((pack_dir / "cover_6_7.png").resolve())
        if cover_9_16.is_file():
            shutil.copy2(cover_9_16, stage_dir / "cover.png")

        max_chars = 24 if aspect_ratio == "16:9" else 16
        srt_text = subtitle.build_srt(srt_lines, max_chars=max_chars, language="zh") if srt_lines else ""
        (stage_dir / "subtitles.srt").write_text(srt_text, encoding="utf-8")

        prompt_text = _build_chatcut_prompt(
            title=title,
            topic=topic,
            cover_title=cover_title,
            cover_subtitle=cover_subtitle,
            clips=clip_records,
            has_aroll_merged=bool(aroll_asset),
            aspect_ratio=aspect_ratio,
        )
        (stage_dir / "chatcut_prompt.txt").write_text(prompt_text, encoding="utf-8")

        script_md = _build_script_markdown(
            title=title,
            topic=topic,
            cover_title=cover_title,
            cover_subtitle=cover_subtitle,
            personal_take=personal_take,
            clips=clip_records,
            source_urls=source_urls,
        )
        (stage_dir / "script.md").write_text(script_md, encoding="utf-8")

        manifest_summary = {
            "title": title,
            "topic": topic,
            "aspectRatio": aspect_ratio,
            "canvasWidth": canvas_w,
            "canvasHeight": canvas_h,
            "chapters": chapters,
            "totalDurationSec": round(cursor_t, 2),
            "recordedCount": recorded_count,
            "segmentCount": len(segments),
            "arollAsset": aroll_asset,
            "sfxPath": sfx_pack_path,
            "cover16x9Path": cover_16_9_pack,
            "clips": clip_records,
        }
        (stage_dir / "manifest.json").write_text(json.dumps(manifest_summary, ensure_ascii=False, indent=2), encoding="utf-8")

        # 原子替换 chatcut_pack 目录
        backup_dir = tmp_path / "old_pack"
        if pack_dir.exists():
            shutil.move(str(pack_dir), str(backup_dir))
        shutil.move(str(stage_dir), str(pack_dir))

        files_meta: list[dict] = []
        with artifact_path(zip_path) as tmp_zip:
            with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for file_path in sorted(pack_dir.rglob("*")):
                    if file_path.is_symlink() or not file_path.is_file():
                        continue
                    rel = file_path.relative_to(pack_dir).as_posix()
                    zf.write(file_path, arcname=rel)
                    files_meta.append({"relPath": rel, "sizeBytes": file_path.stat().st_size})

    return {
        "packDir": str(pack_dir.resolve()),
        "zipAsset": "chatcut_pack.zip",
        "arollAsset": aroll_asset,
        "srtPath": str((pack_dir / "subtitles.srt").resolve()),
        "scriptPath": str((pack_dir / "script.md").resolve()),
        "promptPath": str((pack_dir / "chatcut_prompt.txt").resolve()),
        "prompt": prompt_text,
        "cover6x7Path": cover_6_7_pack,
        "cover16x9Path": cover_16_9_pack,
        "sfxPath": sfx_pack_path,
        "aspectRatio": aspect_ratio,
        "canvasWidth": canvas_w,
        "canvasHeight": canvas_h,
        "chapters": chapters,
        "totalDurationSec": round(cursor_t, 2),
        "recordedCount": recorded_count,
        "segmentCount": len(segments),
        "clips": clip_records,
        "files": files_meta,
    }

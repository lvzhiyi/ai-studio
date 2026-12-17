"""真人原片。识别、剪点和字幕共用原片时间，所有删减都对齐 30 帧与 48kHz 音频。"""
from __future__ import annotations

import json
import math
import re
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

from . import face
from .artifacts import artifact_path

_FPS = 30
_ASR_RATE = 16_000
_SAMPLES = 48_000 // _FPS
_MAX_SECONDS = 600
_MODEL = "mlx-community/whisper-large-v3-turbo"
_ASR_LOCK = threading.Lock()
_FFMPEG = ["ffmpeg", "-nostdin", "-v", "error", "-xerror"]
_LOCAL = ["-protocol_whitelist", "file"]
_Cut = tuple[int, int]  # 半开区间 [start, end)，单位是帧。


@dataclass(frozen=True)
class _Phrase:
    start: float
    end: float
    text: str
    confidence: float = 1.0


def _packet_duration(source: Path) -> float:
    # MediaRecorder 生成的实时 WebM 经常没有 Duration 字段。
    result = subprocess.run([
        "ffprobe", "-v", "error", *_LOCAL, "-read_intervals", f"%+{_MAX_SECONDS + 2}",
        "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", str(source),
    ], capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise ValueError("无法读取原片时间戳")
    first, last = math.inf, 0.0
    for row in result.stdout.splitlines():
        fields = row.split(",")
        if len(fields) < 2 or fields[0] == "N/A":
            continue
        pts = float(fields[0])
        first = min(first, pts)
        last = max(last, pts + (float(fields[1]) if fields[1] != "N/A" else 0))
    return last - first


def _probe(source: Path) -> tuple[int, int, int]:
    result = subprocess.run([
        "ffprobe", "-v", "error", *_LOCAL, "-show_entries",
        "format=duration:stream=codec_type,width,height,sample_aspect_ratio"
        ":stream_side_data=rotation:stream_disposition=attached_pic",
        "-of", "json", str(source),
    ], capture_output=True, timeout=30)
    if result.returncode:
        raise ValueError("原片无法解码，请上传可播放的本地视频")
    info = json.loads(result.stdout)
    streams = info.get("streams", [])
    video = next((s for s in streams if s["codec_type"] == "video"
                  and not s.get("disposition", {}).get("attached_pic")), None)
    if not video:
        raise ValueError("原片没有视频画面")
    if not any(s["codec_type"] == "audio" for s in streams):
        raise ValueError("原片没有声音轨，请上传带真人原声的视频")
    raw = info.get("format", {}).get("duration")
    duration = float(raw) if raw and raw != "N/A" else _packet_duration(source)
    if duration > _MAX_SECONDS:
        raise ValueError("真人单次录制最长支持 10 分钟，请先分段")
    w, h = video["width"], video["height"]
    if min(w, h) < 2 or not math.isfinite(duration) or duration < 0.2:
        raise ValueError("视频尺寸无效或原片过短")
    sar = video.get("sample_aspect_ratio", "")
    if re.fullmatch(r"[1-9]\d*:[1-9]\d*", sar):
        a, b = map(int, sar.split(":"))
        w *= a / b
    if any(s.get("rotation", 0) % 180 == 90 for s in video.get("side_data_list", [])):
        w, h = h, w
    ratio = min(1, 1920 / max(w, h))
    return max(2, round(w * ratio / 2) * 2), max(2, round(h * ratio / 2) * 2), round(duration * _FPS)


def _voice(source: Path) -> np.ndarray:
    # 与成片使用相同的 first_pts，保留手机画面和麦克风的启动时间差。
    result = subprocess.run([
        *_FFMPEG, *_LOCAL, "-i", str(source), "-map", "0:a:0",
        "-af", f"aresample={_ASR_RATE}:async=1:first_pts=0", "-ac", "1",
        "-t", str(_MAX_SECONDS + 1), "-f", "f32le", "-",
    ], capture_output=True)
    if result.returncode:
        raise ValueError("无法读取原片声音，请检查音轨是否完整")
    samples = np.frombuffer(result.stdout, dtype="<f4")
    if len(samples) > (_MAX_SECONDS + 0.1) * _ASR_RATE:
        raise ValueError("真人单次录制最长支持 10 分钟，请先分段")
    return samples


def _transcribe(samples: np.ndarray, hint: str) -> list[dict]:
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    try:
        folder = Path(snapshot_download(_MODEL, local_files_only=True))
    except LocalEntryNotFoundError as exc:
        raise RuntimeError(f"本机缺少离线语音识别模型，请先缓存 {_MODEL}") from exc
    if not all((folder / name).is_file() for name in ("weights.safetensors", "config.json")):
        raise RuntimeError(f"本机 {_MODEL} 缓存不完整，请检查模型权重和配置")
    # 稿件只提供少量术语，不能让整段稿件成为无声或含混语音的替身。
    names = dict.fromkeys(re.findall(r"\b[A-Za-z][A-Za-z0-9.+_-]{1,30}", hint, flags=re.ASCII))
    prompt = "以下是简体中文普通话录音。" + "，".join(list(names)[:12])[:100]
    with _ASR_LOCK:
        try:
            import mlx_whisper
        except ImportError as exc:
            raise RuntimeError("本机无法加载 mlx-whisper，请确认 Apple Silicon 与引擎依赖") from exc
        result = mlx_whisper.transcribe(
            samples, path_or_hf_repo=str(folder), language="zh", word_timestamps=True,
            initial_prompt=prompt, temperature=0.0, condition_on_previous_text=False,
        )
    return result["segments"]


def _quiet_ranges(samples: np.ndarray, duration: float) -> list[tuple[float, float]]:
    """只把明显安静的连续帧作为可剪区，保护底噪较大的录音和正常换气。"""
    step = _ASR_RATE // 100
    count = len(samples) // step
    if not count:
        raise ValueError("原片声音太短，无法识别")
    rms = np.sqrt(np.mean(np.square(samples[:count * step].reshape(count, step)), axis=1))
    peak = float(np.max(rms))
    if not math.isfinite(peak) or peak < 0.0005:
        raise ValueError("未检测到可用的原声，请检查麦克风")
    threshold = min(0.005, max(peak * 0.004, float(np.percentile(rms, 90)) * 0.035))
    edges = np.flatnonzero(np.diff(np.r_[False, rms < threshold, False]))
    return [(a / 100, duration if b == count else b / 100)
            for a, b in edges.reshape(-1, 2).tolist() if b - a >= 12]


def _phrases(segments: list[dict], duration: float, quiet: list[tuple[float, float]]) -> list[_Phrase]:
    """用识别器的词边界断句，不以字数均分时间，也不在静音处显示字幕。"""
    result: list[_Phrase] = []

    def emit(start: float, end: float, text: str, confidence: float) -> None:
        start = max(start, result[-1].end if result else 0.0)
        end = min(duration, end)
        for a, b in quiet:
            if b - a < 0.25:
                continue
            if a <= start < b:
                start = b
            if a < end <= b:
                end = a
        if end > start and re.search(r"\w", text):
            result.append(_Phrase(start, end, text.strip(), confidence))

    for segment in segments:
        if segment.get("no_speech_prob", 0) > 0.6 and segment.get("avg_logprob", 0) < -0.7:
            continue
        words = segment.get("words")
        if not words:
            emit(float(segment["start"]), float(segment["end"]), segment["text"], 0.0)
            continue
        start = end = 0.0
        text = ""
        probabilities = []
        for word in words:
            token = word["word"]
            t = float(word["start"])
            if text and (t - end >= 0.30 or re.search(r"[，。？！,!?；;]$", text)
                         or len(text) + len(token) > 22) and re.search(r"\w", token):
                emit(start, end, text, sum(probabilities) / len(probabilities))
                text = ""
                probabilities = []
            if not text:
                start = t
            text += token
            probabilities.append(float(word.get("probability", 0)))
            end = float(word["end"])
        if text:
            emit(start, end, text, sum(probabilities) / len(probabilities))
    if not result:
        raise ValueError("未识别出有时间戳的说话内容，请检查原声清晰度")
    return result


def _retakes(phrases: list[_Phrase], quiet: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """比较相邻两遍各一至四个分句，允许识别器两次断句不同。只删第一遍。"""
    def key(text: str) -> str:
        # 不能将 1.2 兆和 12 兆当成相同内容。
        text = re.sub(r"(?<=\d)[.．](?=\d)", "点", text)
        return re.sub(r"[\W_]", "", text).casefold()

    def before(index: int) -> float | None:
        start = phrases[index].start
        if index == 0 and start <= .3:
            return 0.
        previous = phrases[index - 1].end if index else 0.
        for a, b in reversed(quiet):
            # 两端留保护量，避免切断辅音；不能以未识别的说话内容作剪点。
            if start - .16 <= b <= start + .12 and max(a, previous) + .12 <= min(b, start):
                return min(b, start) - .06
        return None

    keys = [key(p.text) for p in phrases]
    drops = []
    for j in range(1, len(phrases)):
        marker = re.fullmatch(r"(?:啊|哎|不对)?(?:说错了|重来|重来一遍|重新录|再录一遍|重新来一遍)", keys[j - 1])
        split = j - 1 if marker else j
        if not split or phrases[j].start - phrases[split - 1].end > (7 if marker else 2.5):
            continue
        right = before(j)
        if right is None:
            continue
        for i in range(max(0, split - 4), split):
            if right - phrases[i].start > 18:
                continue
            first = "".join(keys[i:split])
            size = split - i
            if marker:
                # 即使说了“重来”，也要求前面的分句相同且末句起头一致。
                if (j + size > len(keys) or keys[i:split - 1] != keys[j:j + size - 1]
                        or len(keys[split - 1]) < 4
                        or not keys[j + size - 1].startswith(keys[split - 1][:4])):
                    continue
            else:
                match = next((k for k in range(j + 1, min(j + 4, len(keys)) + 1)
                              if first == "".join(keys[j:k])), None)
                if match is None or len(first) < (6 if size == match - j == 1 else 10):
                    continue
                if any(p.confidence < .65 for p in phrases[i:match]):
                    continue
            left = before(i)
            if left is not None:
                drops.append((left, right))
                break
    return drops


def _cuts(phrases: list[_Phrase], quiet: list[tuple[float, float]], frames: int) -> list[_Cut]:
    duration = frames / _FPS
    drops = _retakes(phrases, quiet)
    for a, b in quiet:
        if a == 0 and b > 1.3:
            drops.append((0, b - 0.32))
        elif b >= duration - 0.02 and duration - a > 1.3:
            drops.append((a + 0.52, duration))
        elif b - a >= 1.8:
            drops.append((a + 0.40, b - 0.40))
    cuts: list[_Cut] = []
    for a, b in sorted(drops):
        start, end = max(0, math.ceil(a * _FPS)), min(frames, math.floor(b * _FPS))
        if end <= start:
            continue
        if cuts and start <= cuts[-1][1]:
            start, previous_end = cuts.pop()
            end = max(end, previous_end)
        cuts.append((start, end))
    return cuts


def _remap(phrases: list[_Phrase], cuts: list[_Cut]) -> list[dict]:
    def at(t: float) -> float:
        return round(t - sum(max(0, min(t, b / _FPS) - a / _FPS) for a, b in cuts), 3)

    result = []
    for p in phrases:
        start, end = at(p.start), at(p.end)
        if end - start >= 0.05:
            result.append({"startSec": start, "endSec": end, "text": p.text})
    if not result:
        raise ValueError("清剪后未保留有效语音，请检查录音或关闭自动清剪")
    return result


def _soften_face(frame: np.ndarray, row: np.ndarray) -> None:
    """只柔化椭圆脸区内的肤色，避开眼眉与嘴。保留轮廓、五官和画面背景。"""
    x, y, w, h = map(int, row[:4])
    if min(w, h) < 48:
        return
    x0, y0 = max(0, x), max(0, y)
    roi = frame[y0:y + h, x0:x + w]
    if not roi.size:
        return
    points = row[4:14].reshape(5, 2).astype(int) - [x0, y0]
    alpha = np.zeros(roi.shape[:2], dtype=np.uint8)
    cv2.ellipse(alpha, (x + w // 2 - x0, y + h // 2 - y0), (int(w * .43), int(h * .46)),
                0, 0, 360, 85, -1)
    for eye in points[:2]:
        cv2.ellipse(alpha, tuple(eye - [0, h // 35]), (w // 6, h // 10), 0, 0, 360, 0, -1)
    cv2.ellipse(alpha, tuple((points[3] + points[4]) // 2), (w // 4, h // 9), 0, 0, 360, 0, -1)
    skin = cv2.inRange(cv2.cvtColor(roi, cv2.COLOR_BGR2YCrCb), (30, 128, 72), (250, 183, 138))
    alpha[skin == 0] = 0
    alpha = cv2.GaussianBlur(alpha, (0, 0), max(1, w / 55))[..., None].astype(np.float32) / 255
    smooth = cv2.bilateralFilter(roi, 7, 25, 5)
    roi[:] = np.clip(roi + alpha * (smooth.astype(np.float32) + 4 - roi) + .5, 0, 255)


def _beautify(decode: list[str], encode: list[str], w: int, h: int, expected: int) -> None:
    model = face.MODEL_DIR / face.MODELS["detector"][0]
    if not model.is_file():
        raise RuntimeError("本机缺少 YuNet 人脸模型，请先准备人脸检测模型或关闭自然美颜")
    scale = min(1, 576 / max(w, h))
    size = (round(w * scale), round(h * scale))
    detector = cv2.FaceDetectorYN.create(str(model), "", size, .78, .3, 5000)
    frame = np.empty((h, w, 3), dtype=np.uint8)
    with subprocess.Popen(decode, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as reader:
        try:
            with subprocess.Popen(encode, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL) as writer:
                for _ in range(expected):
                    if reader.stdout.readinto(frame) != frame.nbytes:
                        raise ValueError("原片画面解码不完整，无法完成自然美颜")
                    small = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
                    _, rows = detector.detect(small)
                    if rows is not None and len(rows):
                        main = max(rows, key=lambda row: row[2] * row[3])
                        _soften_face(frame, main / scale)
                    writer.stdin.write(frame)
                writer.stdin.close()
                if writer.wait():
                    raise RuntimeError("原声视频编码失败，请检查原片和可用磁盘空间")
            if reader.wait():
                raise ValueError("原片视频流解码失败")
        except BrokenPipeError as exc:
            raise RuntimeError("原声视频转码异常中断") from exc
        finally:
            if reader.poll() is None:
                reader.kill()


def _render(source: Path, output: Path, w: int, h: int, frames: int, cuts: list[_Cut],
            beauty: bool, denoise: bool) -> None:
    # 每个视频帧对应一个 1600 样本的音频块，共用相同的 select 表达式。
    keep = "not(" + "+".join(f"between(n,{a},{b-1})" for a, b in cuts) + ")" if cuts else "1"
    vf = (f"fps={_FPS}:start_time=0,scale={w}:{h}:flags=lanczos,setsar=1,"
          f"tpad=stop_mode=clone:stop={frames},trim=end_frame={frames},"
          f"select='{keep}',setpts=N/({_FPS}*TB)")
    af = (f"aresample=48000:async=1:first_pts=0,apad=whole_len={frames * _SAMPLES},"
          f"atrim=end_sample={frames * _SAMPLES},asetnsamples=n={_SAMPLES},"
          f"aselect='{keep}',asetpts=N/SR/TB")
    if denoise:
        # afftdn 在 48 kHz 下延迟 25 ms，先补尾再截去等长的卷积前导。
        af += (",highpass=f=65,apad=pad_len=1200,afftdn=nr=6:nf=-45:tn=1,"
               "atrim=start_sample=1200,asetpts=N/SR/TB,loudnorm=I=-16:LRA=11:TP=-1.5")
    expected = frames - sum(b - a for a, b in cuts)
    af += f",aresample=48000,apad=whole_len={expected * _SAMPLES},atrim=end_sample={expected * _SAMPLES},asetpts=N/SR/TB"
    src = [*_LOCAL, "-i", str(source)]
    out = [
        "-af", af, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "17", "-preset", "fast",
        "-c:a", "aac", "-ar", "48000", "-b:a", "192k", "-map_metadata", "-1", "-map_chapters", "-1",
        "-movflags", "+faststart", "-f", "mp4", str(output),
    ]
    if beauty:
        decode = [*_FFMPEG, *src, "-map", "0:V:0", "-vf", vf, "-frames:v", str(expected),
                  "-pix_fmt", "bgr24", "-f", "rawvideo", "-"]
        encode = [*_FFMPEG, "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r",
                  str(_FPS), "-i", "pipe:0", *src, "-map", "0:v:0", "-map", "1:a:0", *out]
        _beautify(decode, encode, w, h, expected)
    else:
        result = subprocess.run([*_FFMPEG, *src, "-map", "0:V:0", "-map", "0:a:0", "-vf", vf, *out],
                                capture_output=True)
        if result.returncode:
            raise RuntimeError("原声视频转码失败，请检查原片和可用磁盘空间")


def process_take(source: Path, output: Path, *, beauty: bool = True, cleanup: bool = True,
                 denoise: bool = True, hint: str = "") -> dict:
    """输入保留不变，生成首帧从 0 开始的原声 MP4 和剪后字幕。"""
    if not source.is_file():
        raise ValueError("未找到真人原片")
    if output.exists() and source.samefile(output):
        raise ValueError("清剪输出不能覆盖真人原片")
    w, h, frames = _probe(source)
    samples = _voice(source)
    quiet = _quiet_ranges(samples, frames / _FPS)
    phrases = _phrases(_transcribe(samples, hint), frames / _FPS, quiet)
    cuts = _cuts(phrases, quiet, frames) if cleanup else []
    cues = _remap(phrases, cuts)
    removed = sum(b - a for a, b in cuts)
    output.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(output) as temp:
        _render(source, temp, w, h, frames, cuts, beauty, denoise)
        if _probe(temp) != (w, h, frames - removed):
            raise RuntimeError("清剪成片时长或画面尺寸校验失败")
    return {
        "durationSec": round((frames - removed) / _FPS, 3),
        "cues": cues,
        "removedCount": len(cuts),
        "removedSec": round(removed / _FPS, 3),
        "transcript": "".join(c["text"] for c in cues),
    }

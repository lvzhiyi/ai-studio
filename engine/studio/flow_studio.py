"""口播工坊 16:9「Flow 数字人」短镜头导入、停顿对时校验与多版式成片合成。"""
from __future__ import annotations

import json
import math
import re
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf
from PIL import Image, ImageDraw, ImageFilter

from . import explainer_speech, flow_finishing, flow_layout, flow_quality, flow_reference, packaging, subtitle, tutorial_mg, video
from .artifacts import artifact_path

FLOW_PREVIEW = "flow_studio.mp4"
MAX_FLOW_SHOT_BYTES = 64 * 1024 * 1024
MAX_TIMING_BYTES = 8 * 1024
SHOT_ID_RE = re.compile(r"^s[1-9]\d?$")
FLOW_SHOT_ASSET_RE = re.compile(r"^seg_([a-zA-Z0-9_-]{1,32})_flow_(s[1-9]\d?)\.mp4$")

CANVAS_W = 1920
CANVAS_H = 1080
FPS = 30
AUDIO_RATE = 48000
SAMPLES_PER_FRAME = AUDIO_RATE // FPS  # 1600

# 横屏演示保持 16:9 视口，标题、出镜标识和底部字幕各自留空。
CARD_W = 744
CARD_Y = 188
CARD_LEFT_X = 56
CARD_RIGHT_X = CANVAS_W - 56 - CARD_W
CARD_HEADER_H = 78
CARD_INNER_PAD = 20
CARD_MEDIA_W = CARD_W - CARD_INNER_PAD * 2
CARD_MEDIA_H = CARD_MEDIA_W * 9 // 16 + 6
CARD_H = CARD_MEDIA_H + CARD_HEADER_H + CARD_INNER_PAD

DEMO_MEDIA_W = 1800
DEMO_MEDIA_H = 884
DEMO_MEDIA_Y = 20

SUBTITLE_Y = 924
SUBTITLE_H = 116

_ALLOWED_MIMES = {
    "",
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "application/octet-stream",
}
FLOW_LAYOUTS = frozenset({"auto", "presenter", "left", "right", "demo", "pip", "split"})
_PCM_SR = 16000
_RMS_WIN_SEC = 0.020
_RMS_HOP_SEC = 0.010


def validate_shot_id(shot_id: object) -> str:
    if not isinstance(shot_id, str) or not SHOT_ID_RE.fullmatch(shot_id):
        raise ValueError("无效的短镜头 ID（须为 s1–s99）")
    return shot_id


def _is_finite_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def parse_flow_timing(timing: object) -> dict:
    """解析并校验 Flow 短镜头对时参数 timing。"""
    if isinstance(timing, str):
        raw_str = timing.strip()
        if not raw_str:
            raise ValueError("缺少短镜头对时参数 timing")
        if len(raw_str.encode("utf-8")) > MAX_TIMING_BYTES:
            raise ValueError("对时参数 timing 超过 8 KB 限制")
        try:
            parsed = json.loads(raw_str)
        except json.JSONDecodeError as exc:
            raise ValueError("对时参数 timing 不是合法 JSON") from exc
    elif isinstance(timing, dict):
        parsed = timing
    else:
        raise ValueError("对时参数 timing 格式无效")

    if not isinstance(parsed, dict):
        raise ValueError("对时参数 timing 必须是 JSON 对象")

    raw_target = parsed.get("targetDurationSec")
    if not _is_finite_number(raw_target):
        raise ValueError("对时参数缺少有效的 targetDurationSec")
    target_dur = float(raw_target)
    if not (0.2 <= target_dur <= 30.0):
        raise ValueError("目标镜头时长 targetDurationSec 须在 0.2s–30s 之间")

    raw_cues = parsed.get("cues")
    if not isinstance(raw_cues, list) or not (1 <= len(raw_cues) <= 16):
        raise ValueError("对时参数 cues 须为 1–16 条非空分句")

    cues: list[dict] = []
    prev_end = 0.0
    for item in raw_cues:
        if not isinstance(item, dict):
            raise ValueError("对时参数 cues 包含无效条目")
        raw_s, raw_e = item.get("startSec"), item.get("endSec")
        if not (_is_finite_number(raw_s) and _is_finite_number(raw_e)):
            raise ValueError("对时分句起止时间必须是有限数字")
        start, end = float(raw_s), float(raw_e)
        if start < -1e-6 or start < prev_end - 1e-4 or end <= start or start >= target_dur or end > target_dur + 0.1:
            raise ValueError("对时分句时间须单调递增且落在 [0, targetDurationSec + 0.1] 内")
        start = max(0.0, start)
        clamped_end = min(end, target_dur)
        if clamped_end <= start:
            raise ValueError("对时分句结束时间必须大于开始时间")
        tone = item.get("tone")
        if tone is not None and not isinstance(tone, str):
            raise ValueError("对时分句 tone 字段无效")
        entry: dict = {"startSec": start, "endSec": clamped_end}
        if tone is not None:
            entry["tone"] = tone
        cues.append(entry)
        prev_end = clamped_end

    result = {"targetDurationSec": target_dur, "cues": cues}
    for flag in ("longForm", "flowNativeVoice"):
        if flag in parsed and type(parsed[flag]) is not bool:
            raise ValueError(f"出镜标识 {flag} 必须为布尔值")
        if parsed.get(flag):
            result[flag] = True
    if "voiceId" in parsed:
        ident = parsed["voiceId"]
        if not result.get("flowNativeVoice") or not isinstance(ident, str) or not re.fullmatch(r"[a-f0-9]{32}", ident):
            raise ValueError("出镜音色须为本机原声模式的有效音色 ID")
        result["voiceId"] = ident
    return result


def _detect_video_ext(data: bytes, content_type: str) -> str:
    mime = (content_type or "").split(";", 1)[0].strip().lower()
    if mime not in _ALLOWED_MIMES:
        raise ValueError("短镜头仅支持 MP4、MOV 或 WebM 视频")
    if len(data) < 12:
        raise ValueError("短镜头视频文件损坏或过小")
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return ".webm"
    if data[4:8] in (b"ftyp", b"wide", b"moov", b"mdat", b"free"):
        return ".mov" if mime == "video/quicktime" or data[8:12] == b"qt  " else ".mp4"
    raise ValueError("短镜头文件头校验失败，仅支持 MP4、MOV 或 WebM 视频")


def _safe_pos_float(value: object) -> float | None:
    if value is None or value == "N/A":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if 0.0 < num < 86400.0 and math.isfinite(num) else None


def _probe_flow_video(path: Path, *, native_voice: bool = False) -> tuple[bool, bool, int, int, float, float]:
    r = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,width,height,duration,start_time",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        raise ValueError("无法解析短镜头视频，请确认文件完整有效")
    info = json.loads(r.stdout or "{}")
    streams = info.get("streams") or []
    v_streams = [s for s in streams if s.get("codec_type") == "video"]
    a_streams = [s for s in streams if s.get("codec_type") == "audio"]
    has_video = bool(v_streams)
    has_audio = bool(a_streams)
    width = int(v_streams[0].get("width") or 0) if v_streams else 0
    height = int(v_streams[0].get("height") or 0) if v_streams else 0
    fmt_dur = _safe_pos_float((info.get("format") or {}).get("duration"))
    v_dur = _safe_pos_float(v_streams[0].get("duration")) if v_streams else None
    a_dur = _safe_pos_float(a_streams[0].get("duration")) if a_streams else None
    duration = v_dur or fmt_dur or a_dur or 0.0
    video_duration = v_dur or duration
    if native_voice:
        if not has_video or not has_audio:
            raise ValueError("Flow 原声出镜镜头须同时包含视频流和原声音轨")
        if not (0.5 <= video_duration <= 30) or width < 320 or height < 180:
            raise ValueError("Flow 原声出镜镜头须为 0.5–30 秒且分辨率至少 320×180")
        # 不能把另有起点的音轨和画面各自归零，否则口型会整体错位。
        try:
            offset = float(a_streams[0].get("start_time", 0)) - float(v_streams[0].get("start_time", 0))
        except (ValueError, TypeError) as exc:
            raise ValueError("无法核对 Flow 原声音画起点") from exc
        if not math.isfinite(offset) or abs(offset) > 1 / FPS or (a_dur and abs(a_dur - video_duration) > .05):
            raise ValueError("Flow 原声音画起点或时长不一致，请提供同步的原始镜头")
    return has_video, has_audio, width, height, duration, video_duration


def _extract_pcm(src: Path, sr: int, channels: int) -> np.ndarray:
    r = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-i",
            str(src),
            "-map", "0:a:0",
            "-t", "30.2",
            "-vn",
            "-ac",
            str(channels),
            "-ar",
            str(sr),
            "-f",
            "f32le",
            "pipe:1",
        ],
        capture_output=True,
    )
    if r.returncode != 0 or not r.stdout:
        raise ValueError("无法提取 Flow 视频原声音轨，请确认视频包含有效音频")
    pcm = np.frombuffer(r.stdout, dtype="<f4")
    if not pcm.size or not np.isfinite(pcm).all():
        raise ValueError("Flow 视频原声数据无效")
    return pcm.reshape(-1, channels)


def _extract_mono_pcm(src: Path, sr: int = _PCM_SR) -> np.ndarray:
    return _extract_pcm(src, sr, 1)[:, 0]


def _compute_rms_envelope(pcm: np.ndarray, sr: int = _PCM_SR) -> np.ndarray:
    win = max(1, int(round(sr * _RMS_WIN_SEC)))
    hop = max(1, int(round(sr * _RMS_HOP_SEC)))
    if len(pcm) < win:
        padded = np.pad(pcm, (0, win - len(pcm)))
        return np.array([float(np.sqrt(np.mean(padded * padded)))], dtype=np.float32)
    n_frames = 1 + (len(pcm) - win) // hop
    # 使用 stride_tricks 高效滑窗计算短时 RMS
    shape = (n_frames, win)
    strides = (pcm.strides[0] * hop, pcm.strides[0])
    frames = np.lib.stride_tricks.as_strided(pcm, shape=shape, strides=strides)
    return np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1)).astype(np.float32)


def detect_speech_segments(
    pcm: np.ndarray,
    sr: int = _PCM_SR,
    source_duration: float | None = None,
) -> tuple[list[tuple[float, float]], np.ndarray]:
    """基于 20ms 窗 / 10ms 步长短时 RMS 包络与自适应底噪检测说话片段。"""
    dur = source_duration if (source_duration and source_duration > 0) else len(pcm) / sr
    rms = _compute_rms_envelope(pcm, sr=sr)
    peak = float(np.max(np.abs(pcm))) if pcm.size else 0.0
    max_rms = float(np.max(rms)) if rms.size else 0.0
    if peak < 0.01 or max_rms < 0.005:
        raise ValueError("Flow 视频原声近似静音或无人声，请上传带清晰人声原声的镜头")

    p10 = float(np.percentile(rms, 10))
    p90 = float(np.percentile(rms, 90))
    # 若整段持续讲话无静音底噪，限制底噪估计避免误判整段为静音
    noise_floor = min(p10, p90 * 0.25)
    thr = max(0.006, noise_floor * 2.5, noise_floor + 0.12 * max(0.0, p90 - noise_floor))
    thr = min(thr, max_rms * 0.5)

    active = (rms >= thr).copy()

    # 桥接 <= 80ms 的音节内短能量谷，避免把单词辅音闭合切碎
    max_bridge = 8
    idx = 0
    n = len(active)
    while idx < n:
        if not active[idx]:
            j = idx
            while j < n and not active[j]:
                j += 1
            if idx > 0 and j < n and (j - idx) <= max_bridge:
                active[idx:j] = True
            idx = j
        else:
            idx += 1

    # 提取发声区间，过滤 < 50ms 的瞬时噪声毛刺
    min_speech_frames = 5
    segs: list[tuple[float, float]] = []
    idx = 0
    while idx < n:
        if active[idx]:
            j = idx
            while j < n and active[j]:
                j += 1
            if (j - idx) >= min_speech_frames:
                start_t = idx * _RMS_HOP_SEC
                end_t = min(dur, j * _RMS_HOP_SEC + (_RMS_WIN_SEC - _RMS_HOP_SEC))
                if end_t > start_t:
                    segs.append((start_t, end_t))
            idx = j
        else:
            idx += 1

    voiced_total = sum(e - s for s, e in segs)
    if not segs or voiced_total < 0.25:
        raise ValueError("Flow 视频原声有效发声不足 0.25 秒，请确认人物正常开口讲话")

    return segs, rms


def _split_by_energy_valleys(
    segs: list[tuple[float, float]],
    rms: np.ndarray,
    target_k: int,
) -> list[tuple[float, float]]:
    """当显性静音切分不足 K 段时，在连续语音内部寻找显著能量谷点辅助切分。"""
    need = target_k - len(segs)
    if need <= 0 or len(rms) < 15:
        return list(segs)

    kernel = np.ones(5, dtype=np.float32) / 5.0
    smooth = np.convolve(rms, kernel, mode="same")
    edge_margin = 20  # 距离段边缘至少 200ms
    min_sep = 25      # 谷点间距至少 250ms

    candidates: list[tuple[float, int, int, int, int]] = []  # (depth_ratio, seg_idx, v_start, v_mid, v_end)
    for seg_idx, (s_sec, e_sec) in enumerate(segs):
        f0 = max(0, int(round(s_sec / _RMS_HOP_SEC)))
        f1 = min(len(smooth), int(round(e_sec / _RMS_HOP_SEC)))
        if f1 - f0 < edge_margin * 2 + 5:
            continue
        local_peaks: list[tuple[float, int]] = []
        for f in range(f0 + edge_margin, f1 - edge_margin):
            val = float(smooth[f])
            # 局部极小值检查（±40ms 窗口内最低）
            win_lo = max(f0, f - 4)
            win_hi = min(f1, f + 5)
            if val > float(np.min(smooth[win_lo:win_hi])) + 1e-6:
                continue
            left_peak = float(np.percentile(smooth[max(f0, f - 50):f], 85))
            right_peak = float(np.percentile(smooth[f + 1:min(f1, f + 51)], 85))
            ref = min(left_peak, right_peak)
            if ref <= 0.008:
                continue
            depth = val / ref
            if depth < 0.35:
                local_peaks.append((depth, f))
        local_peaks.sort(key=lambda x: x[0])
        chosen_f: list[int] = []
        for depth, f in local_peaks:
            if any(abs(f - cf) < min_sep for cf in chosen_f):
                continue
            chosen_f.append(f)
            # 向两侧扩展谷宽
            left_peak = float(np.percentile(smooth[max(f0, f - 50):f], 85))
            right_peak = float(np.percentile(smooth[f + 1:min(f1, f + 51)], 85))
            cut_thr = 0.45 * min(left_peak, right_peak)
            vs = f
            while vs > f0 + 10 and smooth[vs - 1] <= cut_thr:
                vs -= 1
            ve = f + 1
            while ve < f1 - 10 and smooth[ve] <= cut_thr:
                ve += 1
            candidates.append((depth, seg_idx, vs, f, ve))

    if not candidates:
        return list(segs)

    candidates.sort(key=lambda x: x[0])
    picked = candidates[:need]
    splits_by_seg: dict[int, list[tuple[int, int]]] = {}
    for _, seg_idx, vs, _, ve in picked:
        splits_by_seg.setdefault(seg_idx, []).append((vs, ve))

    out: list[tuple[float, float]] = []
    for seg_idx, (s_sec, e_sec) in enumerate(segs):
        cuts = sorted(splits_by_seg.get(seg_idx, []))
        if not cuts:
            out.append((s_sec, e_sec))
            continue
        cur = s_sec
        for vs, ve in cuts:
            cut_s = max(cur + 0.05, vs * _RMS_HOP_SEC)
            cut_e = min(e_sec - 0.05, ve * _RMS_HOP_SEC)
            if cut_s > cur + 0.05:
                out.append((cur, cut_s))
            cur = max(cut_s, cut_e)
        if e_sec > cur + 0.05:
            out.append((cur, e_sec))
    return out


def _dp_align_segments(
    segs: list[tuple[float, float]],
    target_cues: list[tuple[float, float]],
) -> list[tuple[float, float]]:
    """动态规划将 M 个检测语音段归并对齐到 K 个克隆分句（M >= K）。"""
    k_count = len(target_cues)
    work_segs = list(segs)
    # 语音过于碎片化时先合并最微小间隙，保证 DP 在极短时间内完成
    max_m = max(k_count, 40)
    while len(work_segs) > max_m:
        gaps = [work_segs[i + 1][0] - work_segs[i][1] for i in range(len(work_segs) - 1)]
        idx = int(np.argmin(gaps))
        work_segs[idx:idx + 2] = [(work_segs[idx][0], work_segs[idx + 1][1])]

    m_count = len(work_segs)
    flow_first = work_segs[0][0]
    flow_span = max(0.05, work_segs[-1][1] - flow_first)
    target_first = target_cues[0][0]
    target_span = max(0.05, target_cues[-1][1] - target_first)
    target_durs = [max(0.05, e - s) for s, e in target_cues]
    target_pauses = [max(0.0, target_cues[i + 1][0] - target_cues[i][1]) for i in range(k_count - 1)]

    # 预计算区间内部最大间隙
    seg_gaps = [max(0.0, work_segs[i + 1][0] - work_segs[i][1]) for i in range(m_count - 1)]

    def group_cost(k: int, i: int, j: int) -> float:
        gs, ge = work_segs[i][0], work_segs[j][1]
        gd = max(0.05, ge - gs)
        td = target_durs[k]
        dur_term = (math.log(gd / td)) ** 2
        rel_f = (gs - flow_first) / flow_span
        rel_t = (target_cues[k][0] - target_first) / target_span
        pos_term = 0.25 * ((rel_f - rel_t) ** 2)
        internal_pen = 0.0
        if j > i:
            max_in = max(seg_gaps[i:j])
            if max_in >= 0.35:
                internal_pen = 0.4 * max_in
        return dur_term + pos_term + internal_pen

    inf = float("inf")
    dp = [[inf] * m_count for _ in range(k_count)]
    parent = [[-1] * m_count for _ in range(k_count)]

    for j in range(0, m_count - k_count + 1):
        dp[0][j] = group_cost(0, 0, j)

    for k in range(1, k_count):
        tp = target_pauses[k - 1]
        for j in range(k, m_count - (k_count - 1 - k)):
            best_val = inf
            best_p = -1
            for p in range(k - 1, j):
                prev_cost = dp[k - 1][p]
                if not math.isfinite(prev_cost):
                    continue
                fp = seg_gaps[p]
                pause_term = 0.5 * (math.log((fp + 0.15) / (tp + 0.15))) ** 2
                total = prev_cost + pause_term + group_cost(k, p + 1, j)
                if total < best_val:
                    best_val = total
                    best_p = p
            dp[k][j] = best_val
            parent[k][j] = best_p

    # 回溯最优分组
    groups: list[tuple[int, int]] = []
    cur_end = m_count - 1
    for k in range(k_count - 1, -1, -1):
        p = parent[k][cur_end]
        cur_start = 0 if k == 0 else p + 1
        groups.append((cur_start, cur_end))
        cur_end = p
    groups.reverse()
    return [(work_segs[i][0], work_segs[j][1]) for i, j in groups]


def analyze_flow_alignment(
    pcm: np.ndarray,
    source_duration: float,
    timing: dict,
    sr: int = _PCM_SR,
) -> tuple[dict, list[tuple[float, float, float, float]]]:
    """对 Flow 原声与克隆分句做停顿对时与严重错配校验，返回 (alignment, speech_anchors)。"""
    target_dur = float(timing["targetDurationSec"])
    target_cues = [(float(c["startSec"]), float(c["endSec"])) for c in timing["cues"]]
    k_count = len(target_cues)

    segs, rms = detect_speech_segments(pcm, sr=sr, source_duration=source_duration)
    flow_first = segs[0][0]
    flow_last = segs[-1][1]
    flow_span = max(0.05, flow_last - flow_first)
    flow_voiced = max(0.05, sum(e - s for s, e in segs))

    target_first = target_cues[0][0]
    target_last = target_cues[-1][1]
    target_span = max(0.05, target_last - target_first)
    target_voiced = max(0.05, sum(e - s for s, e in target_cues))

    span_ratio = flow_span / target_span
    voiced_ratio = flow_voiced / target_voiced

    if timing.get("flowNativeVoice"):
        # 原声镜头的时钟由原片决定。只把文案时间轴投到原声上，不能按克隆语速裁切或拉伸表演。
        candidates = _split_by_energy_valleys(segs, rms, k_count) if len(segs) < k_count else segs
        if len(candidates) >= k_count:
            matched = _dp_align_segments(candidates, target_cues)
        else:
            # 连读时只能按每句占比估算字幕，所有镜头的起止点仍以各自的实际发声为准。
            matched = [
                (flow_first + (a - target_first) * span_ratio, flow_first + (b - target_first) * span_ratio)
                for a, b in target_cues
            ]
        meta = {
            "status": "aligned",
            "sourceDurationSec": round(source_duration, 3),
            "targetDurationSec": round(target_dur, 3),
            "ratio": round(span_ratio, 3),
            "speedFactor": 1.0,
            "matchedCues": min(k_count, len(candidates)),
            "totalCues": k_count,
            "offsetSec": round(flow_first - target_first, 3),
        }
        if len(segs) < k_count or not (0.55 <= span_ratio <= 1.85 and 0.45 <= voiced_ratio <= 2.15):
            meta.update(status="warning", message="原声与分句节奏存在差异，已保留原速，请核对原声台词和字幕时间")
        return meta, [(a, b, c, d) for (a, b), (c, d) in zip(matched, target_cues)]

    if not (0.55 <= span_ratio <= 1.85):
        raise ValueError(
            f"Flow 镜头语段总跨度与克隆配音严重错配（比例 {span_ratio:.2f}x，允许 0.55x–1.85x），请确认镜头台词一致或重新生成"
        )
    if not (0.45 <= voiced_ratio <= 2.15):
        raise ValueError(
            f"Flow 镜头有效发声总时长与克隆配音严重错配（比例 {voiced_ratio:.2f}x，允许 0.45x–2.15x），请确认镜头台词一致或重新生成"
        )

    status = "aligned"
    message: str | None = None

    if k_count == 1:
        anchors = [(flow_first, flow_last, target_first, target_last)]
        speed_factor = flow_span / target_span
        matched_cues = 1
        if not (0.72 <= span_ratio <= 1.38):
            status = "warning"
            message = f"单句语速与克隆配音存在偏差（比例 {span_ratio:.2f}x），合成时将自动变速贴合"
    else:
        target_pauses = [max(0.0, target_cues[i + 1][0] - target_cues[i][1]) for i in range(k_count - 1)]
        max_target_pause = max(target_pauses, default=0.0)
        has_major_pause = max_target_pause >= 0.55

        used_valleys = False
        candidate_segs = segs
        if len(segs) < k_count:
            candidate_segs = _split_by_energy_valleys(segs, rms, k_count)
            used_valleys = len(candidate_segs) >= k_count

        if len(candidate_segs) >= k_count:
            matched = _dp_align_segments(candidate_segs, target_cues)
            cue_ratios = [
                (fe - fs) / max(0.05, te - ts)
                for (fs, fe), (ts, te) in zip(matched, target_cues)
            ]
            log_devs = [abs(math.log(max(0.05, r))) for r in cue_ratios]
            mean_log_dev = sum(log_devs) / k_count

            if any(r < 0.45 or r > 2.2 for r in cue_ratios):
                worst = max(cue_ratios, key=lambda r: abs(math.log(max(0.05, r))))
                raise ValueError(
                    f"Flow 镜头单句时长与克隆配音严重错配（偏差达 {worst:.2f}x，允许 0.45x–2.20x），请重新生成或核对镜头归属"
                )
            if mean_log_dev > 0.48:
                raise ValueError(
                    f"Flow 镜头多句节奏与克隆配音严重错配（平均对数偏差 {mean_log_dev:.2f} > 0.48），请检查分句停顿后重新生成"
                )

            if used_valleys and has_major_pause:
                matched_pauses = [
                    max(0.0, matched[i + 1][0] - matched[i][1])
                    for i in range(k_count - 1)
                ]
                missing_major = any(
                    tp >= 0.55 and fp < 0.12
                    for tp, fp in zip(target_pauses, matched_pauses)
                )
                if missing_major and not (0.72 <= span_ratio <= 1.38):
                    raise ValueError(
                        f"克隆配音含明显停顿（{max_target_pause:.2f}s），但 Flow 原声停顿不足且总时长比 {span_ratio:.2f}x 超出 0.72x–1.38x"
                    )

            anchors = [
                (fs, fe, ts, te)
                for (fs, fe), (ts, te) in zip(matched, target_cues)
            ]
            speed_factor = sum(fe - fs for fs, fe in matched) / target_voiced
            matched_cues = k_count
            if used_valleys:
                status = "warning"
                message = "Flow 原声句间停顿较弱，已按能量谷点分段对时，建议成片后检查口型节奏"
            elif not (0.72 <= span_ratio <= 1.38) or any(r < 0.68 or r > 1.48 for r in cue_ratios):
                status = "warning"
                message = "部分分句语速与克隆配音存在差异，合成时将自动分段变速贴合"
        else:
            # Flow 原声中未检出足够停顿或能量谷点
            if not (0.72 <= span_ratio <= 1.38):
                if has_major_pause:
                    raise ValueError(
                        f"克隆配音包含明显停顿（{max_target_pause:.2f}s），但 Flow 原声未检测到有效停顿且总体时长比 {span_ratio:.2f}x 超出 0.72x–1.38x，已拒绝导入"
                    )
                raise ValueError(
                    f"Flow 原声未检测到句间停顿且总体时长比 {span_ratio:.2f}x 超出 0.72x–1.38x，请检查镜头是否匹配"
                )
            anchors = [(flow_first, flow_last, target_first, target_last)]
            speed_factor = flow_span / target_span
            matched_cues = len(candidate_segs)
            status = "warning"
            message = "Flow 原声句间停顿较弱，已按首尾语音区温和对时，建议预览核对口型"

    alignment: dict = {
        "status": status,
        "sourceDurationSec": round(source_duration, 3),
        "targetDurationSec": round(target_dur, 3),
        "ratio": round(span_ratio, 3),
        "speedFactor": round(speed_factor, 3),
        "matchedCues": matched_cues,
        "totalCues": k_count,
        "offsetSec": round(flow_first - target_first, 3),
    }
    if message:
        alignment["message"] = message
    return alignment, anchors


def save_segment_flow_shot(
    work: Path,
    seg_id: str,
    shot_id: str,
    data: bytes,
    content_type: str,
    timing: object,
    *,
    local: bool = False,
) -> dict:
    """校验、停顿对时并原子保存单个 Flow 短镜头到 work / seg_{seg_id}_flow_{shot_id}.mp4。"""
    validate_shot_id(shot_id)
    parsed_timing = parse_flow_timing(timing)
    native_voice = parsed_timing.get("flowNativeVoice") is True
    if native_voice and not local:
        raise ValueError("原声出镜仅支持本机 Flow 讲解项目")
    if not data:
        raise ValueError("短镜头视频不能为空")
    if len(data) > MAX_FLOW_SHOT_BYTES:
        raise ValueError("短镜头视频不能超过 64 MB")
    ext = _detect_video_ext(data, content_type)

    work.mkdir(parents=True, exist_ok=True)
    target = work / f"seg_{seg_id}_flow_{shot_id}.mp4"

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_path = Path(tmp) / f"flow_upload{ext}"
        raw_path.write_bytes(data)

        has_video, has_audio, width, height, duration, v_duration = _probe_flow_video(raw_path, native_voice=native_voice)
        if not has_video:
            raise ValueError("短镜头视频缺少视频流")
        if not has_audio:
            raise ValueError("短镜头视频缺少原声音轨，无法进行停顿对时校验")
        if width < 320 or height < 180:
            raise ValueError(f"短镜头分辨率过低（{width}×{height}），至少需要 320×180")
        if not (0.5 <= v_duration <= 30.0) or not (0.5 <= duration <= 30.0):
            raise ValueError(f"短镜头时长须在 0.5s–30s 之间（当前 {v_duration:.2f}s）")
        if local and parsed_timing.get("longForm"):
            flow_reference.check_start_frame(raw_path, flow_reference.approved_frame())

        pcm = _extract_mono_pcm(raw_path, sr=_PCM_SR)
        # 在触碰目标文件前完成对时与严重错配校验，失败时绝不覆盖旧镜头
        alignment, _ = analyze_flow_alignment(pcm, duration, parsed_timing, sr=_PCM_SR)
        if native_voice and parsed_timing.get("voiceId"):
            from . import flow_voice
            flow_voice.review(parsed_timing["voiceId"], raw_path, alignment)

        with artifact_path(target) as temp_mp4:
            video._run([
                "ffmpeg", "-v", "error", "-y", "-i", str(raw_path),
                "-map", "0:v:0", "-map", "0:a:0",
                "-vf", "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                "-video_track_timescale", "15360", "-movie_timescale", "15360",
                "-c:a", "aac", "-ar", str(AUDIO_RATE), "-ac", "2", "-b:a", "128k",
                "-movflags", "+faststart",
                str(temp_mp4),
            ])
            has_v2, has_a2, final_w, final_h, final_dur, _ = _probe_flow_video(temp_mp4, native_voice=native_voice)
            if not has_v2 or not has_a2 or final_dur < 0.4:
                raise ValueError("短镜头转码后缺少有效音视频流")

    alignment["sourceDurationSec"] = round(final_dur, 3)
    return {
        "asset": target.name,
        "durationSec": round(final_dur, 3),
        "width": final_w,
        "height": final_h,
        "alignment": alignment,
    }


def delete_segment_flow_shot(work: Path, seg_id: str, shot_id: str) -> dict:
    validate_shot_id(shot_id)
    (work / f"seg_{seg_id}_flow_{shot_id}.mp4").unlink(missing_ok=True)
    return {"deleted": True}


# ------------------------------------------------------------------ 排版时间轴规划（纯函数）
def _has_broll_material(seg: dict) -> bool:
    return bool(seg.get("brollAsset") or seg.get("broll") or seg.get("hasBroll"))


def _has_card_data(seg: dict) -> bool:
    if str(seg.get("cardTitle") or seg.get("card_title") or "").strip():
        return True
    if str(seg.get("cardMetric") or seg.get("card_metric") or "").strip():
        return True
    if str(seg.get("callout") or "").strip():
        return True
    items = seg.get("cardItems") or seg.get("card_items") or []
    if isinstance(items, list) and any(str(x).strip() for x in items):
        return True
    nodes = seg.get("graphNodes") or seg.get("graph_nodes") or []
    if isinstance(nodes, list) and len(nodes) > 0:
        return True
    return False


def plan_flow_layout(
    seg: dict,
    cues: list[dict] | None,
    duration: float,
    seg_index: int = 0,
    *,
    analysis: flow_layout.DemoAnalysis | None = None,
) -> list[dict]:
    """根据段落 flowLayout、演示素材与分句语气规划无缝覆盖 [0, duration] 的版式时间轴。"""
    dur = max(0.0, float(duration))
    if dur <= 0.0:
        return []

    raw_layout = str(seg.get("flowLayout") or "auto").strip().lower()
    layout = raw_layout if raw_layout in FLOW_LAYOUTS else "auto"
    has_broll = _has_broll_material(seg)
    has_card = _has_card_data(seg)

    def whole(mode: str) -> list[dict]:
        if mode in ("pip", "split"):
            choice = flow_layout.choose_layout(mode, "", analysis)
        else:
            choice = {"mode": mode}
        return [{"startSec": 0.0, "endSec": dur, **choice}]

    if layout == "presenter":
        return whole("presenter")
    if layout in ("left", "right"):
        return whole(layout if has_broll or has_card else "presenter")
    if layout in ("split", "pip"):
        return whole(layout if has_broll else "presenter")
    if layout == "demo":
        return whole("presenter" if not has_broll and not has_card and seg.get("flowClips") else "demo")

    # 自动模式。只有信息卡的旧工程沿用侧卡，其余按语义和实测安全区编排。
    visual_type = str(seg.get("visualType") or seg.get("visual_type") or "talking_full")
    if not has_broll and (not has_card or visual_type in ("talking_full", "talking_head", "chapter_bumper")):
        return whole("presenter")
    card_side = "right" if (seg_index % 2 == 0) else "left"
    if not cues:
        cues = [{"text": seg.get("narration", "")}]

    raw_intervals: list[dict] = []
    for i, cue in enumerate(cues):
        start_t = 0.0 if i == 0 else max(0.0, min(dur, float(cue.get("startSec", 0.0))))
        if i + 1 < len(cues):
            end_t = max(start_t, min(dur, float(cues[i + 1].get("startSec", dur))))
        else:
            end_t = dur
        if end_t <= start_t + 1e-6:
            continue
        tone = str(cue.get("tone") or "explain").strip().lower()
        if not has_broll:
            choice = {"mode": "presenter" if tone in ("question", "closing") else card_side}
        elif tone == "reaction" and visual_type == "concept_visual":
            choice = {"mode": "demo"}
        else:
            text = str(cue.get("text") or seg.get("narration") or "")
            choice = flow_layout.choose_layout("auto", text, analysis, tone=tone)
        raw_intervals.append({"startSec": start_t, "endSec": end_t, **choice})

    if not raw_intervals:
        return whole("split" if has_broll else card_side)

    # 合并相邻同态区间并确保严格无缝覆盖 [0, dur]
    merged: list[dict] = []
    for item in raw_intervals:
        if merged and merged[-1]["mode"] == item["mode"]:
            merged[-1]["endSec"] = item["endSec"]
        else:
            merged.append(dict(item))
    merged[0]["startSec"] = 0.0
    merged[-1]["endSec"] = dur
    for idx in range(1, len(merged)):
        merged[idx]["startSec"] = merged[idx - 1]["endSec"]
    return [m for m in merged if m["endSec"] > m["startSec"] + 1e-6]


# ------------------------------------------------------------------ 分段对时视频映射与合成
def _build_piecewise_plan(
    anchors: list[tuple[float, float, float, float]],
    source_duration: float,
    target_frames: int,
) -> list[tuple[float, float, int]]:
    """将语音锚点 [(src_s, src_e, dst_s, dst_e)] 转为帧精确的 [(src_s, src_e, n_frames)] 拼接表。"""
    target_dur = target_frames / FPS
    raw_pieces: list[tuple[float, float, float, float]] = []  # (src_s, src_e, dst_s, dst_e)

    first_src_s, _, first_dst_s, _ = anchors[0]
    if first_dst_s > 1e-3:
        if first_src_s >= first_dst_s:
            raw_pieces.append((first_src_s - first_dst_s, first_src_s, 0.0, first_dst_s))
        elif first_src_s >= 0.04:
            raw_pieces.append((0.0, first_src_s, 0.0, first_dst_s))
        else:
            raw_pieces.append((first_src_s, first_src_s, 0.0, first_dst_s))

    for idx, (ss, se, ds, de) in enumerate(anchors):
        raw_pieces.append((ss, se, ds, de))
        if idx + 1 < len(anchors):
            next_ss, _, next_ds, _ = anchors[idx + 1]
            if next_ds > de + 1e-3:
                if next_ss - se >= 0.04:
                    raw_pieces.append((se, next_ss, de, next_ds))
                else:
                    hold = min(max(0.0, se), max(0.0, source_duration - 0.04))
                    raw_pieces.append((hold, hold, de, next_ds))

    _, last_src_e, _, last_dst_e = anchors[-1]
    if target_dur > last_dst_e + 1e-3:
        tail_dst = target_dur - last_dst_e
        tail_src = max(0.0, source_duration - last_src_e)
        if tail_src >= tail_dst:
            raw_pieces.append((last_src_e, last_src_e + tail_dst, last_dst_e, target_dur))
        elif tail_src >= 0.04:
            # 尾部余量较短时至多放慢到 0.65x，剩余部分定格末帧避免剧烈卡顿
            stretch_dst = min(tail_dst, tail_src / 0.65)
            raw_pieces.append((last_src_e, source_duration, last_dst_e, last_dst_e + stretch_dst))
            if last_dst_e + stretch_dst < target_dur - 1e-3:
                hold = max(0.0, source_duration - 0.04)
                raw_pieces.append((hold, hold, last_dst_e + stretch_dst, target_dur))
        else:
            hold = max(0.0, min(last_src_e, source_duration - 0.04))
            raw_pieces.append((hold, hold, last_dst_e, target_dur))

    # 量化为整数帧，确保所有片段总帧数严格等于 target_frames
    framed: list[tuple[float, float, int]] = []
    cursor = 0
    for i, (ss, se, _ds, de) in enumerate(raw_pieces):
        end_f = target_frames if i == len(raw_pieces) - 1 else max(cursor, min(target_frames, round(de * FPS)))
        n_frames = end_f - cursor
        if n_frames <= 0:
            continue
        framed.append((max(0.0, ss), max(0.0, min(source_duration, se)), n_frames))
        cursor = end_f

    if not framed:
        framed.append((0.0, min(source_duration, target_dur), target_frames))
    elif cursor < target_frames:
        ss, se, nf = framed[-1]
        framed[-1] = (ss, se, nf + (target_frames - cursor))
    return framed


def _render_aligned_flow_clip(
    src_mp4: Path,
    timing: dict,
    target_frames: int,
    out_mp4: Path,
    *,
    audit: flow_quality.PresenterAudit | None = None,
    visible: np.ndarray | None = None,
    opening: bool = False,
) -> dict:
    """重新校验 Flow 短镜头对时，并用 FFmpeg 分段 trim/setpts 渲染精确帧数的无声 1080p@30fps 镜头。"""
    has_v, has_a, w, h, src_dur, v_dur = _probe_flow_video(src_mp4)
    if not has_v or not has_a or w < 320 or h < 180 or v_dur < 0.4:
        raise ValueError(f"Flow 短镜头文件无效：{src_mp4.name}")
    pcm = _extract_mono_pcm(src_mp4, sr=_PCM_SR)
    alignment, anchors = analyze_flow_alignment(pcm, src_dur, timing, sr=_PCM_SR)
    safe_dur = min(src_dur, v_dur)
    safe_max_start = max(0.0, safe_dur - 0.08)
    pieces = _build_piecewise_plan(anchors, safe_dur, target_frames)
    if opening:
        # 常规对时会裁掉开口前的空白。长篇开场从原帧 0 连续进入，保留确认过的起始画面。
        _, end, frames = pieces[0]
        if end < .04 and len(pieces) > 1:
            # 原片一开场就有台词时，把不足一帧的引子并入首句，避免先定格才开口。
            _, end, following = pieces.pop(1)
            frames += following
        pieces[0] = (0.0, end, frames)

    filters: list[str] = [
        f"[0:v]scale={CANVAS_W}:{CANVAS_H}:force_original_aspect_ratio=increase,"
        f"crop={CANVAS_W}:{CANVAS_H},setsar=1,format=yuv420p[norm]"
    ]
    if len(pieces) > 1:
        splits = "".join(f"[s{i}]" for i in range(len(pieces)))
        filters.append(f"[norm]split={len(pieces)}{splits}")
        src_labels = [f"s{i}" for i in range(len(pieces))]
    else:
        src_labels = ["norm"]

    rendered_pieces = []
    for idx, (ss, se, n_frames) in enumerate(pieces):
        piece_dur = n_frames / FPS
        clamped_ss = min(ss, safe_max_start)
        src_span = se - clamped_ss
        if src_span >= 0.04 and ss <= safe_max_start:
            rendered_pieces.append((clamped_ss, se, n_frames))
            pts_scale = piece_dur / src_span
            fps = f"{FPS}:round=up" if opening and idx == 0 else str(FPS)
            filters.append(
                f"[{src_labels[idx]}]trim=start={clamped_ss:.6f}:end={se:.6f},"
                f"setpts=(PTS-STARTPTS)*{pts_scale:.6f},fps={fps},"
                f"tpad=stop_mode=clone:stop=-1,trim=end_frame={n_frames},setpts=PTS-STARTPTS[p{idx}]"
            )
        else:
            rendered_pieces.append((ss, ss, n_frames))
            hold_t = max(0.0, min(safe_max_start, ss))
            filters.append(
                f"[{src_labels[idx]}]trim=start={hold_t:.6f}:duration=0.12,"
                f"setpts=PTS-STARTPTS,fps={FPS},"
                f"tpad=stop_mode=clone:stop=-1,trim=end_frame={n_frames},setpts=PTS-STARTPTS[p{idx}]"
            )

    if audit is not None:
        audit.add(src_mp4, target_frames, visible=visible, pieces=rendered_pieces, opening=opening)
    if len(pieces) > 1:
        joined = "".join(f"[p{i}]" for i in range(len(pieces)))
        filters.append(f"{joined}concat=n={len(pieces)}:v=1:a=0,settb=1/{FPS},setpts=N[vout]")
    else:
        filters.append(f"[p0]settb=1/{FPS},setpts=N[vout]")

    # 显式 -an 彻底丢弃 Flow 原声，绝不混入成片
    video._run([
        "ffmpeg", "-v", "error", "-y", "-i", str(src_mp4),
        "-filter_complex", ";".join(filters),
        "-map", "[vout]", "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-video_track_timescale", "15360", "-movie_timescale", "15360",
        str(out_mp4),
    ])
    return alignment


# ------------------------------------------------------------------ 演示卡片、底板与字幕绘制
def _rounded_image(im: Image.Image, radius: int) -> Image.Image:
    rgba = im.convert("RGBA")
    mask = Image.new("L", rgba.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, rgba.width - 1, rgba.height - 1), radius=radius, fill=255)
    out = Image.new("RGBA", rgba.size, (0, 0, 0, 0))
    out.paste(rgba, (0, 0), mask)
    return out


def _render_rounded_mask_png(width: int, height: int, radius: int, dest: Path) -> Path:
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, width - 1, height - 1), radius=radius, fill=255)
    mask.save(dest)
    return dest


def _card_info_lines(seg: dict) -> tuple[str, str, list[str]]:
    header = str(seg.get("callout") or seg.get("cardTitle") or seg.get("label") or "演示要点").strip()
    metric = str(seg.get("cardMetric") or "").strip()
    items = [str(x).strip() for x in (seg.get("cardItems") or []) if str(x).strip()][:4]
    if not items and isinstance(seg.get("graphNodes"), list):
        items = [
            str(n.get("label") or n.get("title") or "").strip()
            for n in seg["graphNodes"]
            if isinstance(n, dict) and str(n.get("label") or n.get("title") or "").strip()
        ][:4]
    if not items:
        narr = str(seg.get("narration") or "").strip()
        if narr:
            items = [narr[:56]]
    return header, metric, items


def _render_side_card_png(
    seg: dict,
    broll_img: Path | None,
    accent_rgb: tuple[int, int, int],
    dest: Path,
    *,
    video_slot: bool = False,
) -> Path:
    """绘制圆角演示卡片，支持内嵌截图、视频或信息卡。"""
    card = Image.new("RGBA", (CARD_W, CARD_H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(card)
    # 深色半透明演播卡底板与边框
    draw.rounded_rectangle(
        (0, 0, CARD_W - 1, CARD_H - 1),
        radius=26,
        fill=(14, 18, 28, 240),
        outline=(*accent_rgb, 185),
        width=3,
    )
    # 顶栏强调点与标题
    header, metric, items = _card_info_lines(seg)
    draw.ellipse((24, 30, 40, 46), fill=(*accent_rgb, 255))
    f_head = packaging.find_font(30, bold=True, language="zh")
    head_lines = packaging.wrap_lines(draw, header, f_head, CARD_W - 84, language="zh", max_lines=1)
    draw.text((54, 21), (head_lines[0] if head_lines else header[:16]), font=f_head, fill=(244, 247, 252, 255))
    draw.line((20, CARD_HEADER_H - 4, CARD_W - 20, CARD_HEADER_H - 4), fill=(46, 54, 72, 220), width=2)

    mx, my = CARD_INNER_PAD, CARD_HEADER_H + 6
    mw, mh = CARD_MEDIA_W, CARD_MEDIA_H - 6
    if video_slot:
        # 视频 B-roll 将叠加在此深色内嵌视口上方
        draw.rounded_rectangle((mx, my, mx + mw - 1, my + mh - 1), radius=18, fill=(8, 11, 18, 255))
    elif broll_img and broll_img.is_file():
        draw.rounded_rectangle((mx, my, mx + mw - 1, my + mh - 1), radius=18, fill=(8, 11, 18, 255))
        with Image.open(broll_img) as raw:
            src = raw.convert("RGB")
            scale = min(mw / max(1, src.width), mh / max(1, src.height))
            nw, nh = max(2, int(src.width * scale)), max(2, int(src.height * scale))
            resized = _rounded_image(src.resize((nw, nh), Image.Resampling.LANCZOS), radius=16)
            card.paste(resized, (mx + (mw - nw) // 2, my + (mh - nh) // 2), resized)
    else:
        # 降级信息卡
        cursor_y = my + 24
        if metric:
            f_metric = packaging.find_font(56, bold=True, language="zh")
            m_lines = packaging.wrap_lines(draw, metric, f_metric, mw - 24, language="zh", max_lines=1)
            draw.text((mx + 12, cursor_y), m_lines[0] if m_lines else metric[:12], font=f_metric, fill=(*accent_rgb, 255))
            cursor_y += 88
        f_body = packaging.find_font(30, bold=False, language="zh")
        for idx, item in enumerate(items, 1):
            if cursor_y > CARD_H - 110:
                break
            lines = packaging.wrap_lines(draw, item, f_body, mw - 86, language="zh", max_lines=2)
            box_h = 38 + 40 * max(1, len(lines))
            draw.rounded_rectangle(
                (mx + 4, cursor_y, mx + mw - 4, cursor_y + box_h),
                radius=14,
                fill=(24, 30, 44, 245),
                outline=(52, 62, 82, 220),
                width=1,
            )
            draw.text((mx + 22, cursor_y + 18), f"{idx:02d}", font=f_body, fill=(*accent_rgb, 255))
            for li, text_line in enumerate(lines):
                draw.text((mx + 74, cursor_y + 18 + li * 40), text_line, font=f_body, fill=(240, 244, 250, 255))
            cursor_y += box_h + 18

    card.save(dest)
    return dest


def _render_demo_fullscreen_png(
    seg: dict,
    broll_img: Path | None,
    accent_rgb: tuple[int, int, int],
    dest: Path,
) -> Path:
    """绘制 1920x1080 演示全屏底图（截图或降级图卡），底部 y >= 880 留白给字幕。"""
    bg = Image.new("RGB", (CANVAS_W, CANVAS_H), (12, 16, 25))
    draw_bg = ImageDraw.Draw(bg)
    for x in range(80, CANVAS_W, 140):
        draw_bg.line((x, 40, x, CANVAS_H - 40), fill=(20, 26, 38), width=1)
    for y in range(80, CANVAS_H, 140):
        draw_bg.line((40, y, CANVAS_W - 40, y), fill=(20, 26, 38), width=1)

    if broll_img and broll_img.is_file():
        with Image.open(broll_img) as raw:
            src = raw.convert("RGB")
            # 轻度模糊环境背景，保持主体清晰
            amb_s = max(CANVAS_W / max(1, src.width), CANVAS_H / max(1, src.height))
            amb = src.resize((max(1, int(src.width * amb_s)), max(1, int(src.height * amb_s))), Image.Resampling.BILINEAR)
            ax = max(0, (amb.width - CANVAS_W) // 2)
            ay = max(0, (amb.height - CANVAS_H) // 2)
            amb = amb.crop((ax, ay, ax + CANVAS_W, ay + CANVAS_H)).filter(ImageFilter.GaussianBlur(radius=28))
            bg = Image.alpha_composite(amb.convert("RGBA"), Image.new("RGBA", (CANVAS_W, CANVAS_H), (12, 16, 25, 224))).convert("RGB")

            scale = min(DEMO_MEDIA_W / max(1, src.width), DEMO_MEDIA_H / max(1, src.height))
            nw, nh = max(2, int(src.width * scale)), max(2, int(src.height * scale))
            fg = _rounded_image(src.resize((nw, nh), Image.Resampling.LANCZOS), radius=24)
            fx = (CANVAS_W - nw) // 2
            fy = DEMO_MEDIA_Y + (DEMO_MEDIA_H - nh) // 2
            canvas = bg.convert("RGBA")
            draw = ImageDraw.Draw(canvas)
            draw.rounded_rectangle((fx - 3, fy - 3, fx + nw + 3, fy + nh + 3), radius=26, outline=(*accent_rgb, 190), width=3)
            canvas.paste(fg, (fx, fy), fg)
            canvas.convert("RGB").save(dest)
            return dest

    # 降级全屏信息卡（完全位于 y=72..820，底部留出字幕区）
    canvas = bg.convert("RGBA")
    draw = ImageDraw.Draw(canvas)
    header, metric, items = _card_info_lines(seg)
    cw, ch = 1480, 740
    fx, fy = (CANVAS_W - cw) // 2, 76
    draw.rounded_rectangle(
        (fx, fy, fx + cw, fy + ch),
        radius=28,
        fill=(18, 22, 32, 245),
        outline=(*accent_rgb, 190),
        width=3,
    )
    draw.rounded_rectangle((fx + 44, fy + 44, fx + 56, fy + 114), radius=6, fill=(*accent_rgb, 255))
    f_title = packaging.find_font(50, bold=True, language="zh")
    t_lines = packaging.wrap_lines(draw, header, f_title, cw - 120, language="zh", max_lines=1)
    draw.text((fx + 78, fy + 48), t_lines[0] if t_lines else header[:22], font=f_title, fill=(244, 246, 250, 255))

    cy = fy + 150
    if metric:
        f_m = packaging.find_font(62, bold=True, language="zh")
        draw.text((fx + 56, cy), metric[:24], font=f_m, fill=(*accent_rgb, 255))
        cy += 94
    f_body = packaging.find_font(34, bold=False, language="zh")
    for idx, item in enumerate(items, 1):
        if cy > fy + ch - 110:
            break
        lines = packaging.wrap_lines(draw, item, f_body, cw - 200, language="zh", max_lines=2)
        bh = 40 + 44 * max(1, len(lines))
        draw.rounded_rectangle(
            (fx + 48, cy, fx + cw - 48, cy + bh),
            radius=16,
            fill=(26, 32, 46, 240),
            outline=(56, 66, 86, 220),
            width=1,
        )
        draw.text((fx + 76, cy + 20), f"{idx:02d}", font=f_body, fill=(*accent_rgb, 255))
        for li, text_line in enumerate(lines):
            draw.text((fx + 144, cy + 20 + li * 44), text_line, font=f_body, fill=(242, 245, 250, 255))
        cy += bh + 20
    canvas.convert("RGB").save(dest)
    return dest


def bilingual_subtitles(value: object, duration: float) -> list[dict]:
    """导入的双语字幕用段内原时码。校验失败时提示用户，不静默改用旁白。"""
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > 240:
        raise ValueError("分镜双语字幕格式或条数无效")
    result = []
    last = 0.0
    for i, row in enumerate(value, 1):
        if not isinstance(row, dict):
            raise ValueError(f"第 {i} 条双语字幕格式无效")
        start, end = row.get("startSec"), row.get("endSec")
        if (not _is_finite_number(start) or not _is_finite_number(end)
                or not last <= start < end <= duration + 0.001 or start >= duration):
            raise ValueError(f"第 {i} 条双语字幕时间无效、重叠或超出段长")
        zh, en = row.get("zh"), row.get("en")
        if any(not isinstance(s, str) or not s.strip() or len(s) > 400
               or re.search(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]", s) for s in (zh, en)):
            raise ValueError(f"第 {i} 条双语字幕须包含各一行中文和英文")
        last = min(end, duration)
        result.append({"startSec": start, "endSec": last, "zh": zh.strip(), "en": en.strip()})
    return result


def _build_subtitle_track(
    work: Path, cues: list[dict], total_frames: int, *,
    subtitles: list[dict] | None = None, start_sec: float = 0.0, native_voice: bool = False,
) -> Path | None:
    """生成一条稀疏 PNG 字幕轨。有双语时码时不再切分或叠加旁白。"""
    if subtitles:
        sub_entries = [(row["startSec"], row["endSec"], row["en"]) for row in subtitles]
    else:
        raw_lines = [
            (float(c["startSec"]), float(c["endSec"]), str(c["text"]).strip())
            for c in cues
            if str(c.get("text") or "").strip()
        ]
        sub_entries = (explainer_speech.native_captions(raw_lines) if native_voice
                       else subtitle.build_cues(raw_lines, max_chars=24, language="zh"))
    if not sub_entries:
        return None

    blank = Image.new("RGBA", (CANVAS_W, SUBTITLE_H), (0, 0, 0, 0))
    blank.save(work / "sub_empty.png")

    manifest: list[str] = []
    cursor = 0
    first_frame = round(start_sec * FPS)

    def emit(name: str, length: int) -> None:
        if length > 0:
            manifest.append(f"file {name}.png\noption framerate {FPS}\nduration {length / FPS:.8f}\n")

    for idx, (a, b, text) in enumerate(sub_entries):
        left = max(cursor, round((start_sec + a) * FPS) - first_frame)
        right = min(total_frames, round((start_sec + b) * FPS) - first_frame)
        if right <= left:
            continue
        emit("sub_empty", left - cursor)
        strip = blank.copy()
        pill = (flow_finishing.bilingual_caption(subtitles[idx]["zh"], text)
                if subtitles else flow_finishing.caption(text))
        strip.alpha_composite(pill, ((CANVAS_W - pill.width) // 2, (SUBTITLE_H - pill.height) // 2))
        name = f"sub_{idx}"
        strip.save(work / f"{name}.png")
        emit(name, right - left)
        cursor = right

    emit("sub_empty", total_frames - cursor)
    manifest.append(f"file sub_empty.png\noption framerate {FPS}\n")
    track_path = work / "sub_track.txt"
    track_path.write_text("".join(manifest), encoding="utf-8")
    return track_path


def _prepare_native_video(
    src_vid: Path, seg_frames: int, out_mp4: Path, *, strict: bool = False, match_canvas: bool = False,
) -> Path:
    """原速归一。逐段导入的主持人和演示限原片长度，不允许用静帧填充缺口。"""
    adapt = f"fps={FPS}:round=up" if strict else f"fps={FPS},tpad=stop_mode=clone:stop=-1"
    if match_canvas:
        # 多个不同清晰度的原片须先统一画布，避免直接拼接时在切镜处丢帧。
        adapt += (f",scale={CANVAS_W}:{CANVAS_H}:force_original_aspect_ratio=increase,"
                  f"crop={CANVAS_W}:{CANVAS_H},setsar=1")
    video._run([
        "ffmpeg", "-v", "error", "-y", "-i", str(src_vid),
        "-an",
        "-vf", f"setpts=PTS-STARTPTS,{adapt},trim=end_frame={seg_frames},format=yuv420p",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
        "-r", str(FPS), "-video_track_timescale", "15360", "-movie_timescale", "15360",
        str(out_mp4),
    ])
    if strict:
        flow_layout.check_frames(out_mp4, seg_frames)
    return out_mp4


def _render_layout_piece(
    mode: str,
    start_frame: int,
    n_frames: int,
    presenter_mp4: Path | None,
    broll_vid_mp4: Path | None,
    side_card_png: Path | None,
    side_mask_png: Path | None,
    demo_full_png: Path | None,
    out_mp4: Path,
) -> None:
    """渲染单个版式区间（presenter / left / right / demo），输出无声精确 n_frames 帧 1080p@30fps。"""
    end_frame = start_frame + n_frames
    if mode == "presenter":
        assert presenter_mp4 is not None
        video._run([
            "ffmpeg", "-v", "error", "-y", "-i", str(presenter_mp4),
            "-vf", (
                f"trim=start_frame={start_frame}:end_frame={end_frame},setpts=PTS-STARTPTS,"
                f"scale={CANVAS_W}:{CANVAS_H}:force_original_aspect_ratio=increase,"
                f"crop={CANVAS_W}:{CANVAS_H},setsar=1,format=yuv420p"
            ),
            "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
            "-r", str(FPS), "-video_track_timescale", "15360", "-movie_timescale", "15360",
            str(out_mp4),
        ])
        return

    if mode in ("left", "right"):
        assert presenter_mp4 is not None and side_card_png is not None
        # 人物保持全幅主角，根据卡片所在侧向反方向平移构图避免遮挡
        # 缩放至 2304x1296（1.2x），左卡片则裁切 x=0（人物右移），右卡片则裁切 x=384（人物左移）
        crop_x = 0 if mode == "left" else 384
        card_x = CARD_LEFT_X if mode == "left" else CARD_RIGHT_X
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(presenter_mp4), "-i", str(side_card_png)]
        filters = [
            f"[0:v]trim=start_frame={start_frame}:end_frame={end_frame},setpts=PTS-STARTPTS,"
            f"scale=2304:1296:force_original_aspect_ratio=increase,crop=2304:1296,"
            f"crop={CANVAS_W}:{CANVAS_H}:{crop_x}:54,setsar=1[pres]",
            f"[pres][1:v]overlay={card_x}:{CARD_Y}:eof_action=repeat[withcard]",
        ]
        top_layer = "withcard"
        if broll_vid_mp4 is not None and side_mask_png is not None:
            inner_w = CARD_MEDIA_W
            inner_h = CARD_MEDIA_H - 6
            cmd.extend(["-i", str(broll_vid_mp4), "-i", str(side_mask_png)])
            filters.extend([
                f"[2:v]trim=start_frame={start_frame}:end_frame={end_frame},setpts=PTS-STARTPTS,"
                f"scale={inner_w}:{inner_h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                f"pad={inner_w}:{inner_h}:(ow-iw)/2:(oh-ih)/2:color=0x080b12,setsar=1,format=rgba[bv]",
                "[bv][3:v]alphamerge[bvr]",
                f"[withcard][bvr]overlay={card_x + CARD_INNER_PAD}:{CARD_Y + CARD_HEADER_H + 6}:eof_action=pass[final]",
            ])
            top_layer = "final"
        filters.append(f"[{top_layer}]trim=end_frame={n_frames},format=yuv420p[vout]")
        video._run(cmd + [
            "-filter_complex", ";".join(filters),
            "-map", "[vout]", "-an",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
            "-r", str(FPS), "-video_track_timescale", "15360", "-movie_timescale", "15360",
            str(out_mp4),
        ])
        return

    # demo 全屏模式
    if broll_vid_mp4 is not None:
        pad_y = f"({DEMO_MEDIA_Y}+({DEMO_MEDIA_H}-ih)/2)"
        video._run([
            "ffmpeg", "-v", "error", "-y", "-i", str(broll_vid_mp4),
            "-vf", (
                f"trim=start_frame={start_frame}:end_frame={end_frame},setpts=PTS-STARTPTS,"
                f"scale={DEMO_MEDIA_W}:{DEMO_MEDIA_H}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                f"pad={CANVAS_W}:{CANVAS_H}:(ow-iw)/2:{pad_y}:color=0x0c1019,setsar=1,"
                f"trim=end_frame={n_frames},format=yuv420p"
            ),
            "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
            "-r", str(FPS), "-video_track_timescale", "15360", "-movie_timescale", "15360",
            str(out_mp4),
        ])
    else:
        assert demo_full_png is not None
        video._run([
            "ffmpeg", "-v", "error", "-y",
            "-loop", "1", "-framerate", str(FPS), "-i", str(demo_full_png),
            "-vf", f"trim=end_frame={n_frames},setpts=PTS-STARTPTS,format=yuv420p",
            "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
            "-r", str(FPS), "-video_track_timescale", "15360", "-movie_timescale", "15360",
            str(out_mp4),
        ])


def _validate_and_order_flow_clips(
    work: Path,
    seg_id: str,
    raw_clips: object,
    cue_count: int,
    *,
    require_clips: bool,
) -> list[dict]:
    if raw_clips is None:
        clips_list: list = []
    elif isinstance(raw_clips, list):
        clips_list = raw_clips
    else:
        raise ValueError(f"段落 {seg_id} 的 flowClips 格式无效")

    validated: list[dict] = []
    seen_shots: set[str] = set()
    for item in clips_list:
        if not isinstance(item, dict):
            raise ValueError(f"段落 {seg_id} 包含无效的 flowClip 条目")
        shot_id = validate_shot_id(item.get("shotId"))
        if shot_id in seen_shots:
            raise ValueError(f"段落 {seg_id} 存在重复的短镜头 ID：{shot_id}")
        seen_shots.add(shot_id)
        expected_asset = f"seg_{seg_id}_flow_{shot_id}.mp4"
        if item.get("asset") != expected_asset:
            raise ValueError(f"段落 {seg_id} 的短镜头资产名非法：{item.get('asset')}")
        clip_path = work / expected_asset
        if clip_path.is_symlink() or not clip_path.is_file():
            raise ValueError(f"段落 {seg_id} 缺少短镜头文件：{expected_asset}")

        beat_start = item.get("beatStart")
        beat_end = item.get("beatEnd")
        if (
            type(beat_start) is not int
            or type(beat_end) is not int
            or not (0 <= beat_start <= beat_end < cue_count)
        ):
            raise ValueError(f"段落 {seg_id} 短镜头 {shot_id} 的分句范围无效")
        shot_index = item.get("shotIndex", 0)
        if type(shot_index) is not int or shot_index < 0:
            shot_index = 0
        validated.append({
            "shotId": shot_id,
            "shotIndex": shot_index,
            "beatStart": beat_start,
            "beatEnd": beat_end,
            "asset": expected_asset,
            "path": clip_path,
        })

    if not validated:
        if require_clips:
            raise ValueError(f"段落 {seg_id} 缺少已导入的 Flow 短镜头，无法合成成片")
        return []

    validated.sort(key=lambda c: (c["beatStart"], c["shotIndex"]))
    if require_clips:
        if validated[0]["beatStart"] != 0 or validated[-1]["beatEnd"] != cue_count - 1:
            raise ValueError(f"段落 {seg_id} 的 Flow 短镜头未完整覆盖全部分句（0–{cue_count - 1}）")
        for prev, curr in zip(validated, validated[1:]):
            if curr["beatStart"] != prev["beatEnd"] + 1:
                raise ValueError(f"段落 {seg_id} 的 Flow 短镜头分句区间存在空隙或重叠")
    return validated


def _timed_presenter(plan: list[dict], frames: int) -> tuple[list[dict], np.ndarray]:
    """以实际输出帧为边界。旧侧卡、全屏演示不计入长篇最低出镜时长。"""
    visible = np.zeros(frames, dtype=bool)
    cursor = 0
    quantized = []
    for i, step in enumerate(plan):
        end = frames if i + 1 == len(plan) else min(frames, round(step["endSec"] * FPS))
        if end > cursor:
            visible[cursor:end] = step["mode"] in ("presenter", "split", "pip")
            quantized.append({**step, "startSec": cursor / FPS, "endSec": end / FPS})
            cursor = end
    return quantized, visible


def _native_subtitles(
    rows: list[dict], original: list[dict], actual: list[dict], old_duration: float, duration: float,
) -> list[dict]:
    """分句内按相对位置迁移双语行。连读处原本重合的两个边界分开映射，保留原声停顿。"""
    if not rows:
        return []

    def edges(cues: list[dict], end: float) -> np.ndarray:
        return np.array([0.0, *(c[k] for c in cues for k in ("startSec", "endSec")), end])

    before, after = edges(original, old_duration), edges(actual, duration)
    mapped = []
    for i, row in enumerate(rows, 1):
        start = float(np.interp(row["startSec"], before, after))
        end = float(-np.interp(-row["endSec"], -before[::-1], -after[::-1]))
        if round(end * FPS) <= round(start * FPS):
            raise ValueError(f"第 {i} 条双语字幕在原声时间轴不足一帧，请调整分句")
        mapped.append({**row, "startSec": start, "endSec": end})
    return bilingual_subtitles(mapped, duration)


def _native_voice_track(
    clips: list[dict], cues: list[dict], dest: Path,
) -> tuple[list[int], list[dict], list[dict]]:
    """逐镜保留立体声，切点按原片帧数计算。仅消除 AAC 尾部填充和不足帧的量化误差。"""
    frames, actual, alignments = [], [], []
    cursor = 0
    with sf.SoundFile(dest, mode="w", samplerate=AUDIO_RATE, channels=2, subtype="PCM_16") as track:
        for clip in clips:
            src = clip["path"]
            _, _, _, _, _, duration = _probe_flow_video(src, native_voice=True)
            count = round(duration * FPS)
            samples = count * SAMPLES_PER_FRAME
            pcm = _extract_pcm(src, AUDIO_RATE, 2)
            if abs(len(pcm) - samples) > round(.05 * AUDIO_RATE):
                raise ValueError(f'镜头 {clip["shotId"]} 的原声音轨长度与画面不符')
            if len(pcm) < samples:
                pcm = np.pad(pcm, ((0, samples - len(pcm)), (0, 0)))
            pcm = pcm[:samples]
            group = cues[clip["beatStart"]:clip["beatEnd"] + 1]
            base = group[0]["startSec"]
            timing = {
                "flowNativeVoice": True, "targetDurationSec": group[-1]["endSec"] - base,
                "cues": [{"startSec": c["startSec"] - base, "endSec": c["endSec"] - base} for c in group],
            }
            alignment, anchors = analyze_flow_alignment(pcm.mean(axis=1), count / FPS, timing, sr=AUDIO_RATE)
            for cue, (a, b, _, _) in zip(group, anchors):
                actual.append({**cue, "startSec": cursor / FPS + a, "endSec": min((cursor + count) / FPS, cursor / FPS + b)})
            alignments.append({"shotId": clip["shotId"], "alignment": alignment})
            frames.append(count)
            track.write(pcm)
            cursor += count
    return frames, actual, alignments


def _recorded_track(
    work: Path, seg: dict, dest: Path, *, preserve_mix: bool, start_sec: float, verify_voice: bool = False,
) -> tuple[int, float, list[dict], list[dict]]:
    """回填时保留连续混音，普通项目和纯演示段读取已绑定的段落配音。"""
    seg_id = seg["id"]
    rec_wav = work / f"seg_{seg_id}_rec.wav"
    if rec_wav.is_symlink() or not rec_wav.is_file():
        raise ValueError(f"段落 {seg_id} 缺少有效的克隆配音文件 seg_{seg_id}_rec.wav")
    if seg.get("recordingAsset", rec_wav.name) != rec_wav.name:
        raise ValueError(f"段落 {seg_id} 未绑定有效克隆配音 seg_{seg_id}_rec.wav")
    if verify_voice:
        try:
            explainer_speech.voice_bounds(rec_wav)
        except (OSError, RuntimeError) as exc:
            raise ValueError(f"段落 {seg_id} 演示配音无法读取，请重新配音") from exc
    video._run([
        "ffmpeg", "-v", "error", "-y", "-i", str(rec_wav),
        "-vn", "-ar", str(AUDIO_RATE), "-ac", "2", "-c:a", "pcm_s24le" if preserve_mix else "pcm_s16le",
        str(dest),
    ])
    if preserve_mix:
        # 24fps 原片拆出来的连续混音不能逐段补静音。按全片绝对边界量化，避免切点误差累积。
        duration_sec = sf.info(dest).duration
        seg_frames = round((start_sec + duration_sec) * FPS) - round(start_sec * FPS)
        if seg_frames < 1:
            raise ValueError(f"段落 {seg_id} 的原混音长度不足一帧")
    else:
        duration_sec = explainer_speech.pad_to_video_frame(dest, FPS)
        seg_frames = round(duration_sec * FPS)
    subtitles = bilingual_subtitles(seg.get("subtitles"), duration_sec)
    cues = explainer_speech.segment_cues(seg.get("speechCues"), duration_sec)
    if not cues:
        raise ValueError(f"段落 {seg_id} 缺少有效的分句时间轴 speechCues，请重新合成克隆配音")
    return seg_frames, duration_sec, cues, subtitles


def render_flow_segment(
    work: Path,
    seg: dict,
    seg_index: int,
    tmp_dir: Path,
    clip_out_mp4: Path,
    *,
    broll_img: Path | None,
    broll_vid: Path | None,
    theme_accent: str = "lime",
    preserve_mix: bool = False,
    native_voice: bool = False,
    start_sec: float = 0.0,
    audit: flow_quality.PresenterAudit | None = None,
) -> dict:
    """按出镜原声、段落配音或回填混音的时码渲染单个 Flow 段落。"""
    seg_id = str(seg["id"])
    native_voice = native_voice and not preserve_mix
    requested = str(seg.get("flowLayout") or "auto").strip().lower()
    demo_source = broll_vid or broll_img
    if native_voice:
        if requested not in FLOW_LAYOUTS:
            raise ValueError(f"段落 {seg_id} 出镜形式无效")
        if not demo_source and (seg.get("brollAsset") or requested in ("split", "pip")):
            raise ValueError(f"段落 {seg_id} 缺少已绑定的演示素材，请核对录屏或图片")
        if requested == "demo" and not demo_source and not _has_card_data(seg):
            raise ValueError(f"段落 {seg_id} 缺少演示素材或图卡")
        if not seg.get("flowClips") and requested != "demo" and (requested != "auto" or not demo_source):
            raise ValueError(f"段落 {seg_id} 缺少原声出镜短镜头，请先导入 Flow 视频")
    seg_work = tmp_dir / f"seg_{seg_index:02d}_{seg_id}"
    seg_work.mkdir(parents=True, exist_ok=True)

    # 1. 原声段仅沿用文案和分句参照，不把配音 WAV 混入出镜镜头。
    seg_audio_wav = seg_work / "voice.wav"
    original_frames: list[int] = []
    clip_alignments: list[dict] = []
    if native_voice and requested != "demo" and seg.get("flowClips"):
        # 每段至多 8 句，每镜至多 30 秒。录音的时码只用于定位分句和双语字幕。
        original = explainer_speech.segment_cues(seg.get("speechCues"), 8 * 30)
        if not original:
            raise ValueError(f"段落 {seg_id} 缺少有效的原声分句参照 speechCues")
        ordered_clips = _validate_and_order_flow_clips(
            work, seg_id, seg["flowClips"], len(original), require_clips=True,
        )
        original_frames, cues, clip_alignments = _native_voice_track(ordered_clips, original, seg_audio_wav)
        seg_frames = sum(original_frames)
        duration_sec = seg_frames / FPS
        old_duration = original[-1]["endSec"]
        for shot in seg["flowClips"]:
            end = shot.get("targetEndSec")
            if _is_finite_number(end) and old_duration < end <= 8 * 30:
                old_duration = end
        subtitles = _native_subtitles(
            bilingual_subtitles(seg.get("subtitles"), old_duration), original, cues, old_duration, duration_sec,
        )
    else:
        seg_frames, duration_sec, cues, subtitles = _recorded_track(
            work, seg, seg_audio_wav, preserve_mix=preserve_mix, start_sec=start_sec, verify_voice=native_voice,
        )

    # 2. 规划视觉排版时间轴并校验 flowClips 安全性与完整性
    seg_for_plan = {
        **seg,
        "hasBroll": bool(broll_img or broll_vid),
        "brollAsset": (broll_img.name if broll_img else (broll_vid.name if broll_vid else None)),
    }
    analysis = None
    if audit is not None and requested == "auto" and not demo_source:
        # 与长篇拍摄前的保底估时一致，无演示轨时不自动改成旧版侧卡。
        seg_for_plan["flowLayout"] = "presenter"
    if demo_source and requested in ("auto", "pip"):
        analysis = flow_layout.inspect_demo(demo_source, duration_sec)
    layout_plan = plan_flow_layout(seg_for_plan, cues, duration_sec, seg_index, analysis=analysis)
    if original_frames and all(step["mode"] == "demo" for step in layout_plan):
        # 自动编排可能把整段留给密集操作。没有出镜画面时仍使用演示配音及其原时码。
        seg_frames, duration_sec, cues, subtitles = _recorded_track(
            work, seg, seg_audio_wav, preserve_mix=False, start_sec=start_sec, verify_voice=True,
        )
        layout_plan = [{"mode": "demo", "startSec": 0.0, "endSec": duration_sec}]
        original_frames, clip_alignments = [], []
    visible = None
    if audit is not None or native_voice:
        layout_plan, visible = _timed_presenter(layout_plan, seg_frames)
        if audit is not None and seg_index == 0 and (not layout_plan or layout_plan[0]["mode"] != "presenter"):
            raise ValueError("长篇开场第一镜必须由本人全屏出镜")
    needs_presenter = any(step["mode"] != "demo" for step in layout_plan)
    if not original_frames:
        ordered_clips = _validate_and_order_flow_clips(
            work, seg_id, seg.get("flowClips"), len(cues),
            require_clips=needs_presenter or (not native_voice and requested != "demo"),
        )

    # 3. 原片按混音裁尾，克隆配音按停顿对时，拼接为精确 seg_frames 帧的无声人物轨。
    presenter_mp4: Path | None = None
    if needs_presenter:
        aligned_parts: list[Path] = []
        cursor_frame = 0
        for ci, clip in enumerate(ordered_clips):
            beat_s, beat_e = clip["beatStart"], clip["beatEnd"]
            t_start = 0.0 if ci == 0 else float(cues[beat_s]["startSec"])
            if original_frames:
                end_frame = cursor_frame + original_frames[ci]
            elif ci + 1 < len(ordered_clips):
                next_beat_s = ordered_clips[ci + 1]["beatStart"]
                end_frame = max(cursor_frame + 1, min(seg_frames - (len(ordered_clips) - 1 - ci), round(cues[next_beat_s]["startSec"] * FPS)))
            else:
                end_frame = seg_frames
            clip_frames = end_frame - cursor_frame
            clip_dur = clip_frames / FPS
            part_mp4 = seg_work / f"flow_part_{ci}.mp4"
            opening = audit is not None and seg_index == 0 and ci == 0
            shot_visible = visible[cursor_frame:end_frame] if visible is not None else None
            if preserve_mix or original_frames:
                # 原生镜头与混音已同步。只归一帧率、裁掉多余片尾，不重算停顿或拉伸时间。
                video.require_video_duration(clip["path"], clip_dur)
                if audit is not None:
                    audit.add(clip["path"], clip_frames, opening=opening, visible=shot_visible)
                aligned_parts.append(_prepare_native_video(
                    clip["path"], clip_frames, part_mp4, strict=True, match_canvas=len(original_frames) > 1,
                ))
                cursor_frame = end_frame
                continue
            rel_cues = [
                {
                    "startSec": max(0.0, float(cues[b]["startSec"]) - t_start),
                    "endSec": min(clip_dur, float(cues[b]["endSec"]) - t_start),
                    "tone": cues[b].get("tone"),
                }
                for b in range(beat_s, beat_e + 1)
            ]
            # 保护极端帧边界下最后一句 endSec
            for rc in rel_cues:
                if rc["endSec"] <= rc["startSec"]:
                    rc["endSec"] = min(clip_dur, rc["startSec"] + 0.05)
            align_meta = _render_aligned_flow_clip(
                clip["path"],
                {"targetDurationSec": clip_dur, "cues": rel_cues},
                clip_frames,
                part_mp4,
                audit=audit,
                visible=shot_visible,
                opening=opening,
            )
            aligned_parts.append(part_mp4)
            clip_alignments.append({"shotId": clip["shotId"], "alignment": align_meta})
            cursor_frame = end_frame

        if len(aligned_parts) == 1:
            presenter_mp4 = aligned_parts[0]
        else:
            presenter_mp4 = seg_work / "presenter.mp4"
            list_txt = seg_work / "presenter_concat.txt"
            list_txt.write_text("".join(f"file {p.name}\n" for p in aligned_parts), encoding="utf-8")
            video._run([
                "ffmpeg", "-v", "error", "-y", "-f", "concat", "-i", str(list_txt),
                "-c:v", "copy", "-an", str(presenter_mp4),
            ])

    # 4. 准备演示卡片/全屏素材（视频 B-roll 一律 -an）
    accent_rgb = tutorial_mg.resolve_accent(theme_accent)
    uses_side = any(step["mode"] in ("left", "right") for step in layout_plan)
    uses_demo = any(step["mode"] == "demo" for step in layout_plan)

    broll_vid_norm: Path | None = None
    uses_mixed = any(step["mode"] in ("split", "pip") for step in layout_plan)
    if broll_vid and (uses_side or uses_demo or uses_mixed):
        if native_voice:
            try:
                video.require_video_duration(broll_vid, seg_frames / FPS)
            except ValueError as exc:
                raise ValueError(f"段落 {seg_id} 演示视频不足 {seg_frames / FPS:.2f} 秒，请提供完整录屏") from exc
        broll_vid_norm = _prepare_native_video(
            broll_vid, seg_frames, seg_work / "broll_norm.mp4", strict=preserve_mix or native_voice,
        )

    side_card_png: Path | None = None
    side_mask_png: Path | None = None
    if uses_side:
        side_card_png = _render_side_card_png(
            seg,
            broll_img if not broll_vid_norm else None,
            accent_rgb,
            seg_work / "side_card.png",
            video_slot=broll_vid_norm is not None,
        )
        if broll_vid_norm is not None:
            side_mask_png = _render_rounded_mask_png(
                CARD_MEDIA_W,
                CARD_MEDIA_H - 6,
                16,
                seg_work / "side_mask.png",
            )

    demo_full_png: Path | None = None
    if uses_demo and broll_vid_norm is None:
        demo_full_png = _render_demo_fullscreen_png(seg, broll_img, accent_rgb, seg_work / "demo_full.png")

    # 5. 按版式时间轴逐段渲染并无缝拼接为无声 1080p@30fps 视频
    layout_parts: list[Path] = []
    f_cursor = 0
    for li, step in enumerate(layout_plan):
        end_f = seg_frames if li == len(layout_plan) - 1 else max(f_cursor, min(seg_frames, round(step["endSec"] * FPS)))
        n_frames = end_f - f_cursor
        if n_frames <= 0:
            continue
        piece_mp4 = seg_work / f"layout_{li}.mp4"
        if step["mode"] in ("split", "pip"):
            mixed_demo = broll_vid_norm or broll_img
            if not presenter_mp4 or not mixed_demo:
                raise ValueError("混排缺少主持人或演示轨")
            flow_layout.render_piece(
                presenter_mp4, mixed_demo, piece_mp4, plan=step, start_frame=f_cursor, frames=n_frames, fps=FPS,
            )
        else:
            _render_layout_piece(
                step["mode"], f_cursor, n_frames, presenter_mp4, broll_vid_norm,
                side_card_png, side_mask_png, demo_full_png, piece_mp4,
            )
        layout_parts.append(piece_mp4)
        f_cursor = end_f

    if len(layout_parts) == 1:
        base_video_mp4 = layout_parts[0]
    else:
        base_video_mp4 = seg_work / "base_video.mp4"
        layout_list = seg_work / "layout_concat.txt"
        layout_list.write_text("".join(f"file {p.name}\n" for p in layout_parts), encoding="utf-8")
        video._run([
            "ffmpeg", "-v", "error", "-y", "-f", "concat", "-i", str(layout_list),
            "-c:v", "copy", "-an", str(base_video_mp4),
        ])

    # 6. 底部字幕与出镜标识。只在人像出现时标识，避免挡住实操界面。
    sub_track = _build_subtitle_track(
        seg_work, cues, seg_frames, subtitles=subtitles, start_sec=start_sec if preserve_mix else 0.0,
        native_voice=native_voice,
    )
    seg_video_mp4 = seg_work / "segment_video.mp4"
    if sub_track is not None:
        extra = []
        picture = "0:v"
        badge_filter = ""
        if needs_presenter:
            badge = seg_work / "disclosure.png"
            flow_finishing.disclosure(badge)
            extra = ["-i", str(badge)]
            # 画中画的标识随主持人移动，禁止使用固定左上角遮盖软件菜单和读数。
            badges: dict[tuple[int, int], list[str]] = {}
            for step in layout_plan:
                if step["mode"] == "demo":
                    continue
                pos = (step.get("badgeX", 50), step.get("badgeY", 42))
                start, end = round(step["startSec"] * FPS), round(step["endSec"] * FPS)
                badges.setdefault(pos, []).append(f"gte(n,{start})*lt(n,{end})")
            for i, ((x, y), spans) in enumerate(badges.items()):
                enabled = "+".join(spans)
                badge_filter += f"[{picture}][2:v]overlay={x}:{y}:enable='{enabled}'[marked{i}];"
                picture = f"marked{i}"
        video._run([
            "ffmpeg", "-v", "error", "-y",
            "-i", str(base_video_mp4),
            "-f", "concat", "-safe", "0", "-i", str(sub_track), *extra,
            "-filter_complex", (
                f"{badge_filter}[1:v]fps={FPS}[sub];"
                f"[{picture}][sub]overlay=0:{SUBTITLE_Y}:eof_action=pass,trim=end_frame={seg_frames},"
                "scale=out_color_matrix=bt709,format=yuv420p[vout]"
            ),
            "-map", "[vout]", "-an",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
            "-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709",
            "-r", str(FPS), "-video_track_timescale", "15360", "-movie_timescale", "15360",
            str(seg_video_mp4),
        ])
    else:
        seg_video_mp4 = base_video_mp4
    if native_voice:
        flow_layout.check_frames(seg_video_mp4, seg_frames)

    # 7. 合成导出单段 clips/01_<segId>.mp4（仅含段落 WAV 转出的 AAC 192k 48kHz stereo）
    clip_out_mp4.parent.mkdir(parents=True, exist_ok=True)
    video._run([
        "ffmpeg", "-v", "error", "-y",
        "-i", str(seg_video_mp4),
        "-i", str(seg_audio_wav),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy",
        "-c:a", "aac", "-b:a", "192k", "-ar", str(AUDIO_RATE), "-ac", "2",
        "-movflags", "+faststart",
        str(clip_out_mp4),
    ])

    return {
        "videoPath": seg_video_mp4,
        "audioPath": seg_audio_wav,
        "durationSec": duration_sec,
        "frames": seg_frames,
        "cues": cues,
        "subtitles": subtitles,
        "layoutPlan": layout_plan,
        "flowLayout": requested if requested in FLOW_LAYOUTS else "auto",
        "clipAlignments": clip_alignments,
        "audioSource": "flow" if original_frames else ("mix" if preserve_mix else "recording"),
    }


def concat_flow_segments(
    seg_videos: list[Path],
    seg_audios: list[Path],
    out_mp4: Path,
    total_frames: int,
    work_dir: Path,
    *,
    preserve_mix: bool = False,
) -> Path:
    """将全部分段无声视频与 PCM 音轨一次拼接编码为最终 flow_studio.mp4。"""
    if not seg_videos or len(seg_videos) != len(seg_audios):
        raise ValueError("缺少可用于合成 Flow 成片的分段素材")
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    v_list = work_dir / "flow_videos.txt"
    a_list = work_dir / "flow_audios.txt"

    def _concat_line(path: Path) -> str:
        try:
            rel = path.resolve().relative_to(work_dir.resolve()).as_posix()
            return f"file {rel}\n"
        except ValueError:
            escaped = str(path.resolve()).replace("'", "'\\''")
            return f"file '{escaped}'\n"

    v_list.write_text("".join(_concat_line(p) for p in seg_videos), encoding="utf-8")
    a_list.write_text("".join(_concat_line(p) for p in seg_audios), encoding="utf-8")
    if preserve_mix:
        audio_args = ["-map", "0:v:0", "-map", "1:a:0"]
    else:
        music, mix = flow_finishing.music_mix(total_frames / FPS, work_dir)
        audio_args = [*music, "-filter_complex", mix, "-map", "0:v:0", "-map", "[mix]"]
    video._run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "concat", "-safe", "0", "-i", str(v_list),
        "-f", "concat", "-safe", "0", "-i", str(a_list),
        *audio_args,
        "-c:v", "copy",
        "-c:a", "aac", "-b:a", "192k", "-ar", str(AUDIO_RATE), "-ac", "2",
        "-movflags", "+faststart",
        str(out_mp4),
    ])
    video.require_video_duration(out_mp4, total_frames / FPS)
    return out_mp4

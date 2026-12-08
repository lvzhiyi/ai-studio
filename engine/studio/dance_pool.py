"""Dance reference material pool: low-rate URL intake, 5-gate screening, and compliant normalization."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from . import dance_clone as DC
from . import face
from .artifacts import artifact_path
from .config import ROOT
from .web import characters as C

ALLOWED_SOURCE_HOSTS = frozenset({
    'instagram.com',
    'www.instagram.com',
    'm.instagram.com',
    'tiktok.com',
    'www.tiktok.com',
    'vm.tiktok.com',
})
STRIP_QUERY_PREFIXES = ('utm_', 'igsh', 'fbclid', 'gclid', '_r', 'is_from_webapp', 'sender_device')
IG_PATH_RE = re.compile(r'^/(?:[A-Za-z0-9._]+/)?(?:reel|reels|p)/[A-Za-z0-9_-]+/?$')
MAX_BATCH_ITEMS = 10
MIN_DURATION_SEC = 3.0
MAX_DURATION_SEC = 30.0
MIN_SHORT_SIDE = 540
POOL_AUDIO_FILENAME = 'source_audio.m4a'
POOL_MEDIA_ASSETS = {
    'normalized.mp4': 'video/mp4',
    'preview.png': 'image/png',
    'contact.png': 'image/png',
}


def pool_folder(scope: str, ident: str) -> Path:
    """Return validated storage directory for a single pool material item."""
    C.folder(scope)
    if not isinstance(ident, str) or not DC.UUID_RE.fullmatch(ident):
        raise ValueError('无效的素材 ID')
    return ROOT / 'output' / '_dance_pool' / scope / ident


def batch_folder(scope: str, batch_id: str) -> Path:
    """Return validated storage directory for a URL import batch."""
    C.folder(scope)
    if not isinstance(batch_id, str) or not DC.UUID_RE.fullmatch(batch_id):
        raise ValueError('无效的批量导入任务 ID')
    return ROOT / 'output' / '_dance_pool' / scope / '_batches' / batch_id


def validate_source_url(raw: str) -> str:
    """Validate and canonicalize an Instagram/TikTok video URL."""
    text = (raw or '').strip()
    if not text or len(text) > 512:
        raise ValueError('请输入有效的视频链接（不超过 512 字）')
    parts = urlsplit(text)
    if parts.scheme.lower() != 'https':
        raise ValueError('仅支持 HTTPS 链接')
    if parts.username or parts.password:
        raise ValueError('链接格式无效')
    host = (parts.hostname or '').lower()
    if host not in ALLOWED_SOURCE_HOSTS:
        raise ValueError('仅支持 Instagram 或 TikTok 公开视频链接')
    if parts.port not in (None, 443):
        raise ValueError('链接端口不受支持')
    path = parts.path or '/'
    if 'instagram.com' in host:
        if not IG_PATH_RE.fullmatch(path):
            raise ValueError('请输入有效的 Instagram Reel/帖子链接（/reel/... 或 /p/...）')
        clean_path = path.rstrip('/')
        return urlunsplit(('https', host, clean_path, '', ''))
    if path == '/' or len(path) < 2:
        raise ValueError('请输入有效的 TikTok 视频链接')
    kept_q = [
        (k, v) for k, v in parse_qsl(parts.query, keep_blank_values=False)
        if not any(k.lower().startswith(prefix) for prefix in STRIP_QUERY_PREFIXES)
    ]
    return urlunsplit(('https', host, path.rstrip('/'), urlencode(kept_q), ''))


def _count_scene_cuts(video_path: Path) -> int:
    res = subprocess.run(
        ['ffmpeg', '-v', 'info', '-i', str(video_path), '-vf', 'fps=5,scdet=t=12', '-f', 'null', '-'],
        capture_output=True,
        text=True,
    )
    return (res.stderr or '').count('lavfi.scd.time')


def _check_faces_optional(video_path: Path, duration: float) -> dict:
    """Detect faces on up to 4 sampled frames when local YuNet model is already available."""
    model_path = face.MODEL_DIR / face.MODELS['detector'][0]
    if not (model_path.is_file() and model_path.stat().st_size > 100_000):
        return {'faceChecked': False, 'faceCoverage': None, 'maxFaces': None, 'avgFaceHeight': None}
    try:
        import cv2
        import numpy as np
    except ImportError:
        return {'faceChecked': False, 'faceCoverage': None, 'maxFaces': None, 'avgFaceHeight': None}

    detector = cv2.FaceDetectorYN.create(str(model_path), '', (320, 320), 0.65, 0.3, 5000)
    fractions = (0.15, 0.40, 0.65, 0.85)
    detected_frames = 0
    max_faces = 0
    heights: list[float] = []

    with tempfile.TemporaryDirectory(dir=video_path.parent) as tmp:
        tmp_dir = Path(tmp)
        for idx, frac in enumerate(fractions):
            ts = round(max(0.1, min(duration - 0.1, duration * frac)), 2)
            frame_path = tmp_dir / f's_{idx}.png'
            r = subprocess.run(
                ['ffmpeg', '-v', 'error', '-y', '-ss', str(ts), '-i', str(video_path), '-frames:v', '1', str(frame_path)],
                capture_output=True,
                text=True,
            )
            if r.returncode != 0 or not frame_path.is_file():
                continue
            img = cv2.imdecode(np.fromfile(str(frame_path), dtype=np.uint8), cv2.IMREAD_COLOR)
            if img is None:
                continue
            h, w = img.shape[:2]
            detector.setInputSize((w, h))
            _, faces = detector.detect(img)
            count = 0 if faces is None else len(faces)
            if count > 0:
                detected_frames += 1
                max_faces = max(max_faces, count)
                largest_h = max(float(row[3]) / h for row in faces)
                heights.append(round(largest_h, 3))

    return {
        'faceChecked': True,
        'faceCoverage': round(detected_frames / len(fractions), 2),
        'maxFaces': max_faces,
        'avgFaceHeight': round(sum(heights) / len(heights), 3) if heights else 0.0,
    }


def evaluate_screening(orig_meta: dict, scene_cuts: int, dark_warnings: list[str], face_info: dict) -> tuple[str, int, list[str]]:
    """Compute screening verdict ('pass'|'warn'|'reject'), score (0..100), and warnings."""
    score = 100
    warnings: list[str] = []
    force_reject = False

    orig_w = int(orig_meta.get('width') or 0)
    orig_h = int(orig_meta.get('height') or 0)
    orig_dur = float(orig_meta.get('durationSec') or 0.0)

    if orig_w >= orig_h:
        score -= 45
        force_reject = True
        warnings.append('非竖屏视频（宽 >= 高），不适合竖屏动作复刻')
    if min(orig_w, orig_h) < MIN_SHORT_SIDE:
        score -= 20
        warnings.append('原视频清晰度偏低（短边不足 540p）')

    if orig_dur < MIN_DURATION_SEC:
        score -= 50
        force_reject = True
        warnings.append('视频时长不足 3 秒，动作过短')
    elif orig_dur > MAX_DURATION_SEC:
        score -= 10
        warnings.append('原视频超过 30 秒，已自动截取前 30 秒')

    if scene_cuts >= 3:
        score -= 40
        force_reject = True
        warnings.append(f'检测到 {scene_cuts} 次硬切镜头，多切镜会导致动作复刻崩坏')
    elif scene_cuts >= 1:
        score -= 15
        warnings.append(f'检测到 {scene_cuts} 次切镜，建议预览确认画面衔接')

    if dark_warnings:
        score -= 35
        force_reject = True
        warnings.extend(dark_warnings)

    if face_info.get('faceChecked'):
        max_faces = int(face_info.get('maxFaces') or 0)
        coverage = float(face_info.get('faceCoverage') or 0.0)
        avg_fh = float(face_info.get('avgFaceHeight') or 0.0)
        if max_faces >= 3:
            score -= 35
            force_reject = True
            warnings.append(f'检测到多人同框（最多 {max_faces} 人），不适合单人动作复刻')
        elif max_faces == 2:
            score -= 25
            warnings.append('检测到 2 人同框，可能干扰主体动作追踪')
        if coverage < 0.25:
            score -= 35
            force_reject = True
            warnings.append('大部分画面未检测到清晰人脸，Kling 动作驱动容易拒单')
        elif coverage < 0.5:
            score -= 15
            warnings.append('部分片段人脸偏转或遮挡，建议人工预览确认')
        if coverage >= 0.25 and avg_fh > 0:
            if avg_fh < 0.05:
                score -= 15
                warnings.append('人物距离镜头较远（人脸占比偏小），动作细节还原可能偏弱')
            elif avg_fh > 0.45:
                score -= 20
                warnings.append('画面偏大头特写，可能缺少完整上半身导致 Kling 拒单')

    score = max(0, min(100, score))
    if force_reject or score < 50:
        verdict = 'reject'
    elif warnings or score < 80:
        verdict = 'warn'
    else:
        verdict = 'pass'
    return verdict, score, warnings


def analyze_and_ingest_file(
    scope: str,
    ident: str,
    raw_path: Path,
    *,
    source_url: str = '',
    title: str = '',
) -> dict:
    """Normalize a source video (silent 720x1280 @ 30fps) and run 5-gate screening."""
    orig_meta = DC._probe_video(raw_path)
    work = pool_folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    norm_mp4 = work / 'normalized.mp4'
    preview_png = work / 'preview.png'
    contact_png = work / 'contact.png'

    with artifact_path(norm_mp4) as temp_mp4:
        cmd = [
            'ffmpeg', '-v', 'error', '-y', '-i', str(raw_path),
            '-t', '30',
            '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=30,format=yuv420p',
            '-c:v', 'libx264', '-preset', 'fast', '-crf', '20',
            '-an', '-movflags', '+faststart', str(temp_mp4),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0 or not temp_mp4.is_file():
            raise ValueError('视频转码失败，请确认文件格式有效')

    norm_meta = DC._probe_video(norm_mp4)
    norm_dur = float(norm_meta['durationSec'])

    preview_ts = round(min(0.5, max(0.0, norm_dur * 0.2)), 2)
    with artifact_path(preview_png) as temp_preview:
        res = subprocess.run(
            ['ffmpeg', '-v', 'error', '-y', '-ss', str(preview_ts), '-i', str(norm_mp4), '-frames:v', '1', str(temp_preview)],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0 or not temp_preview.is_file():
            raise ValueError('无法抽取视频预览帧')

    total_frames = max(4, int(round(norm_dur * 30)))
    indices = [min(total_frames - 1, int(total_frames * f)) for f in (0.05, 0.35, 0.65, 0.90)]
    expr = '+'.join(f'eq(n,{idx})' for idx in indices)
    with artifact_path(contact_png) as temp_contact:
        r_contact = subprocess.run(
            [
                'ffmpeg', '-v', 'error', '-y', '-i', str(norm_mp4),
                '-vf', f"select='{expr}',scale=180:320,tile=4x1",
                '-frames:v', '1', str(temp_contact),
            ],
            capture_output=True,
            text=True,
        )
        if r_contact.returncode != 0 or not temp_contact.is_file():
            shutil.copyfile(preview_png, temp_contact)

    scene_cuts = _count_scene_cuts(norm_mp4)
    dark_warnings = DC._check_dark_flash_warning(norm_mp4)
    face_info = _check_faces_optional(norm_mp4, norm_dur)
    verdict, score, warnings = evaluate_screening(orig_meta, scene_cuts, dark_warnings, face_info)

    source_audio = work / POOL_AUDIO_FILENAME
    if orig_meta['hasAudio']:
        DC.save_reference_audio(raw_path, source_audio)
    else:
        source_audio.unlink(missing_ok=True)

    result = {
        'id': ident,
        'title': (title or '').strip()[:80] or '动作参考素材',
        'sourceUrl': source_url,
        'verdict': verdict,
        'score': score,
        'warnings': warnings,
        'metrics': {
            'durationSec': norm_meta['durationSec'],
            'origDurationSec': orig_meta['durationSec'],
            'origWidth': orig_meta['width'],
            'origHeight': orig_meta['height'],
            'width': norm_meta['width'],
            'height': norm_meta['height'],
            'fps': 30,
            'sceneCuts': scene_cuts,
            'hasDarkFlash': bool(dark_warnings),
            'faceChecked': face_info['faceChecked'],
            'faceCoverage': face_info['faceCoverage'],
            'maxFaces': face_info['maxFaces'],
            'avgFaceHeight': face_info['avgFaceHeight'],
            'sourceHasAudio': bool(orig_meta['hasAudio']),
        },
    }
    with artifact_path(work / 'meta.json') as temp_meta:
        temp_meta.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    return result


def save_and_analyze_upload(scope: str, ident: str, data: bytes, media_type: str, title: str = '') -> dict:
    """Validate an uploaded video buffer and ingest it into the dance material pool."""
    mime = (media_type or '').split(';', 1)[0].strip().lower()
    ext = DC.VIDEO_EXT_BY_MIME.get(mime)
    if not ext or not data or len(data) > DC.MAX_REFERENCE_VIDEO_BYTES:
        raise ValueError('请上传不超过 30 MB 的 MP4、MOV 或 WebM 视频')
    work = pool_folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_path = Path(tmp) / f'upload{ext}'
        raw_path.write_bytes(data)
        return analyze_and_ingest_file(scope, ident, raw_path, title=title)


def _friendly_download_error(stderr: str) -> str:
    low = (stderr or '').lower()
    if '429' in low or 'rate-limit' in low or 'too many requests' in low or 'please wait' in low:
        return '触发平台频率限制，请稍后再试（已自动停止后续请求以保护网络与账号）'
    if 'login required' in low or 'sign in' in low or 'cookies' in low or 'private' in low:
        return '该链接需要登录或非公开视频，当前仅支持无需登录的公开链接'
    if 'file is larger' in low or 'max-filesize' in low:
        return '原视频超过 30 MB 上限，已跳过'
    if 'not available' in low or '404' in low or 'unable to extract' in low:
        return '无法解析该视频链接，请确认链接有效且为公开 Reels 视频'
    return '视频下载失败，请检查链接或网络环境'


def download_reel_video(
    url: str,
    dst_dir: Path,
    *,
    max_bytes: int = DC.MAX_REFERENCE_VIDEO_BYTES,
    timeout: int = 90,
) -> tuple[Path, str]:
    """Download a single public Reel/TikTok video via yt-dlp without cookies."""
    canonical = validate_source_url(url)
    dst_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        sys.executable, '-m', 'yt_dlp',
        '--no-playlist',
        '--no-warnings',
        '--no-simulate',
        '--socket-timeout', '20',
        '--max-filesize', str(max_bytes),
        '-f', 'b[ext=mp4][height<=1280]/bv*[height<=1280]+ba/b[ext=mp4]/bv*+ba/b/bv*',
        '--merge-output-format', 'mp4',
        '--print', 'after_move:title',
        '-o', str(dst_dir / 'video.%(ext)s'),
        canonical,
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError('下载超时，请稍后重试') from exc
    if res.returncode != 0:
        raise RuntimeError(_friendly_download_error(res.stderr or res.stdout))

    files = [
        p for p in dst_dir.iterdir()
        if p.is_file() and p.name.startswith('video.') and not p.name.endswith('.part')
    ]
    if not files:
        raise RuntimeError(_friendly_download_error(res.stderr or res.stdout))
    if files[0].stat().st_size > max_bytes:
        raise RuntimeError('下载文件超过 30 MB 上限')
    title = next((line.strip() for line in (res.stdout or '').splitlines() if line.strip()), '')
    return files[0], title[:80]


def prepare_url_import_batch(scope: str, batch_id: str, items: list[dict]) -> None:
    """Validate and persist a batch URL import manifest before background execution."""
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_BATCH_ITEMS:
        raise ValueError(f'每次批量导入需包含 1–{MAX_BATCH_ITEMS} 条链接')
    normalized_items = []
    for raw_item in items:
        if not isinstance(raw_item, dict):
            raise ValueError('批量导入项格式无效')
        ident = str(raw_item.get('id') or '')
        pool_folder(scope, ident)
        url = validate_source_url(str(raw_item.get('url') or ''))
        normalized_items.append({'id': ident, 'url': url, 'status': 'pending'})
    bf = batch_folder(scope, batch_id)
    bf.mkdir(parents=True, exist_ok=True)
    payload = {'batchId': batch_id, 'scope': scope, 'items': normalized_items}
    with artifact_path(bf / 'batch.json') as temp:
        temp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')


def read_url_import_batch(scope: str, batch_id: str) -> dict:
    """Read current status of a URL import batch."""
    path = batch_folder(scope, batch_id) / 'batch.json'
    if not path.is_file():
        raise FileNotFoundError('找不到对应的批量导入任务')
    return json.loads(path.read_text(encoding='utf-8'))


def run_url_import_batch(scope: str, batch_id: str, *, delay_sec: float = 3.0) -> None:
    """Sequentially download and screen each URL in a batch with polite rate limiting."""
    bf = batch_folder(scope, batch_id)
    manifest_path = bf / 'batch.json'
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    items = manifest.get('items') or []

    def save_manifest() -> None:
        with artifact_path(manifest_path) as temp:
            temp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')

    rate_limited = False
    for idx, item in enumerate(items):
        if rate_limited:
            item['status'] = 'failed'
            item['error'] = '前序请求触发平台频控，已中止本批剩余下载'
            save_manifest()
            continue

        item['status'] = 'downloading'
        save_manifest()
        print(f'[选材导入] ({idx + 1}/{len(items)}) 拉取与质检中', flush=True)
        try:
            with tempfile.TemporaryDirectory(dir=bf) as tmp:
                dl_path, title = download_reel_video(item['url'], Path(tmp))
                analysis = analyze_and_ingest_file(
                    scope,
                    item['id'],
                    dl_path,
                    source_url=item['url'],
                    title=title,
                )
            item['status'] = 'ready'
            item['analysis'] = analysis
            item.pop('error', None)
        except Exception as exc:
            msg = str(exc)
            item['status'] = 'failed'
            item['error'] = msg
            if '频率限制' in msg:
                rate_limited = True
        save_manifest()

        if idx < len(items) - 1 and not rate_limited and delay_sec > 0:
            time.sleep(delay_sec)


def copy_to_dance_project(scope: str, item_id: str, project_id: str) -> dict:
    """Copy the silent motion reference and its separate audio into the project."""
    src_dir = pool_folder(scope, item_id)
    src_mp4 = src_dir / 'normalized.mp4'
    src_preview = src_dir / 'preview.png'
    meta_path = src_dir / 'meta.json'
    if not src_mp4.is_file() or not meta_path.is_file():
        raise FileNotFoundError('选材视频尚未就绪或不存在')

    meta = json.loads(meta_path.read_text(encoding='utf-8'))
    dst_dir = DC.folder(scope, project_id)
    dst_dir.mkdir(parents=True, exist_ok=True)

    with artifact_path(dst_dir / 'reference.mp4') as temp_mp4:
        shutil.copyfile(src_mp4, temp_mp4)
    if src_preview.is_file():
        with artifact_path(dst_dir / 'reference_first.png') as temp_png:
            shutil.copyfile(src_preview, temp_png)
    src_audio = src_dir / POOL_AUDIO_FILENAME
    dst_audio = dst_dir / DC.REFERENCE_AUDIO_FILENAME
    has_audio = src_audio.is_file() and not src_audio.is_symlink()
    if has_audio:
        with artifact_path(dst_audio) as temp_audio:
            shutil.copyfile(src_audio, temp_audio)
    else:
        dst_audio.unlink(missing_ok=True)

    metrics = meta.get('metrics') or {}
    analysis = {
        'durationSec': metrics.get('durationSec', 0.0),
        'width': metrics.get('width', 720),
        'height': metrics.get('height', 1280),
        'fps': 30,
        'hasAudio': has_audio,
        'warnings': meta.get('warnings') or [],
    }
    with artifact_path(dst_dir / 'analysis.json') as temp_json:
        temp_json.write_text(json.dumps(analysis, ensure_ascii=False, indent=2), encoding='utf-8')
    return analysis

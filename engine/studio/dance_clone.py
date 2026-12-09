"""Single-track dance video clone pipeline: reference preprocessing, dark-flash warning, motion control, and final export."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import dance_outfits, packaging
from .artifacts import artifact_path
from .comfy import make_editor, make_image
from .config import ROOT
from .remote_media import RemoteImage, RemoteMotionControl, enabled as remote_enabled
from .web import assets as A
from .web import characters as C

UUID_RE = re.compile(r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
MAX_REFERENCE_VIDEO_BYTES = 30 * 1024 * 1024
MAX_FAL_VIDEO_BYTES = 24 * 1024 * 1024
VIDEO_EXT_BY_MIME = {
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'application/octet-stream': '.mp4',
}
TRACKS = ('a',)
REFERENCE_AUDIO_FILENAME = 'reference_audio.m4a'


def folder(scope: str, ident: str) -> Path:
    C.folder(scope)
    if not isinstance(ident, str) or not UUID_RE.fullmatch(ident):
        raise ValueError('无效的动作复刻项目 ID')
    return ROOT / 'output' / '_dance' / scope / ident


def _check_track(track: str) -> str:
    if track not in TRACKS:
        raise ValueError('当前仅支持单轨复刻（轨道 a）')
    return track


def _probe_video(path: Path) -> dict:
    r = subprocess.run(
        [
            'ffprobe', '-v', 'error',
            '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate',
            '-of', 'json', str(path),
        ],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        raise ValueError('无法解析参考视频文件，请确认是有效的 MP4、MOV 或 WebM 视频')
    info = json.loads(r.stdout or '{}')
    streams = info.get('streams') or []
    video_stream = next((s for s in streams if s.get('codec_type') == 'video'), None)
    if not video_stream:
        raise ValueError('参考文件中没有检测到视频画面')
    has_audio = any(s.get('codec_type') == 'audio' for s in streams)
    duration = float((info.get('format') or {}).get('duration') or 0.0)
    if duration < 1.0:
        raise ValueError('参考视频时长至少需要 1 秒')
    rate_raw = str(video_stream.get('r_frame_rate') or '30/1')
    num, _, den = rate_raw.partition('/')
    fps = round(float(num) / max(1.0, float(den or 1.0)), 2) if num else 30.0
    return {
        'durationSec': round(duration, 2),
        'width': int(video_stream.get('width') or 720),
        'height': int(video_stream.get('height') or 1280),
        'fps': fps,
        'hasAudio': has_audio,
    }


def _check_dark_flash_warning(video_path: Path) -> list[str]:
    """Warn (without blocking) if the reference video has dark silhouettes or bimodal flashes."""
    w, h = 32, 56
    r = subprocess.run(
        [
            'ffmpeg', '-v', 'error', '-i', str(video_path),
            '-vf', f'fps=5,scale={w}:{h},format=gray',
            '-f', 'rawvideo', '-',
        ],
        capture_output=True,
    )
    raw = r.stdout
    frame_size = w * h
    n_frames = len(raw) // frame_size
    if n_frames < 5:
        return []
    means = sorted(sum(raw[i * frame_size:(i + 1) * frame_size]) / frame_size for i in range(n_frames))
    p10 = means[max(0, int(n_frames * 0.10))]
    p90 = means[min(n_frames - 1, int(n_frames * 0.90))]
    if p10 < 35.0 and (p90 - p10) >= 45.0:
        return ['检测到参考视频包含较暗剪影或明暗闪切，Kling 动作驱动可能会自动截断暗段，建议优先使用全程亮灯一镜到底的跳舞视频。']
    return []


def save_reference_audio(source: Path, target: Path) -> None:
    with artifact_path(target) as temp_audio:
        result = subprocess.run(
            ['ffmpeg', '-v', 'error', '-y', '-i', str(source), '-t', '30', '-vn',
             '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', str(temp_audio)],
            capture_output=True,
        )
        if result.returncode != 0 or not temp_audio.is_file() or temp_audio.stat().st_size == 0:
            raise ValueError('无法提取参考视频音轨，请检查原视频后重试')


def save_video_first_frame(source: Path, target: Path) -> None:
    with artifact_path(target) as temp_png:
        result = subprocess.run(
            ['ffmpeg', '-v', 'error', '-y', '-i', str(source), '-frames:v', '1', str(temp_png)],
            capture_output=True,
        )
        if result.returncode != 0 or not temp_png.is_file() or temp_png.stat().st_size == 0:
            raise ValueError('无法抽取视频首帧')


def save_and_analyze_reference(scope: str, ident: str, data: bytes, media_type: str) -> dict:
    mime = (media_type or '').split(';', 1)[0].strip().lower()
    ext = VIDEO_EXT_BY_MIME.get(mime)
    if not ext or not data or len(data) > MAX_REFERENCE_VIDEO_BYTES:
        raise ValueError('请上传不超过 30 MB 的 MP4、MOV 或 WebM 参考视频')

    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    ref_mp4 = work / 'reference.mp4'
    ref_first = work / 'reference_first.png'
    ref_audio = work / REFERENCE_AUDIO_FILENAME

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        raw_path = Path(tmp) / f'upload{ext}'
        raw_path.write_bytes(data)
        meta = _probe_video(raw_path)
        staged_audio = Path(tmp) / REFERENCE_AUDIO_FILENAME
        if meta['hasAudio']:
            save_reference_audio(raw_path, staged_audio)

        with artifact_path(ref_mp4) as temp_mp4:
            cmd = [
                'ffmpeg', '-v', 'error', '-y', '-i', str(raw_path),
                '-t', '30',
                '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=30,format=yuv420p',
                '-c:v', 'libx264', '-preset', 'fast', '-crf', '20',
                '-an', '-movflags', '+faststart', str(temp_mp4),
            ]
            res = subprocess.run(cmd, capture_output=True, text=True)
            if res.returncode != 0 or not temp_mp4.is_file():
                raise ValueError('参考视频转码失败，请换一个 MP4 视频重试')
            save_video_first_frame(temp_mp4, ref_first)

        if staged_audio.is_file():
            staged_audio.replace(ref_audio)
        else:
            ref_audio.unlink(missing_ok=True)

    norm_meta = _probe_video(ref_mp4)
    warnings = _check_dark_flash_warning(ref_mp4)
    analysis = {
        'durationSec': norm_meta['durationSec'],
        'width': norm_meta['width'],
        'height': norm_meta['height'],
        'fps': 30,
        'hasAudio': ref_audio.is_file(),
        'warnings': warnings,
    }
    with artifact_path(work / 'analysis.json') as temp_json:
        temp_json.write_text(json.dumps(analysis, ensure_ascii=False, indent=2), encoding='utf-8')
    return analysis


def prepare_frame_request(scope: str, ident: str, track: str, payload: dict) -> None:
    _check_track(track)
    work = folder(scope, ident)
    work.mkdir(parents=True, exist_ok=True)
    character_id = str(payload.get('characterId') or '')
    role = C.profile(scope, character_id)
    scene_desc = ''
    scene_id = payload.get('sceneId') if isinstance(payload.get('sceneId'), str) else ''
    if scene_id:
        scene_desc = A.profile(scope, 'scenes', scene_id).get('description', '')

    prompt = str(payload.get('prompt') or '').strip()
    if len(prompt) > 1000:
        raise ValueError('首帧描述不能超过 1000 字')

    use_reference_first = bool(payload.get('useReferenceFirst', False))
    use_portrait = bool(payload.get('usePortrait', True))
    use_scene = bool(payload.get('useScene', False))
    outfit_id = str(payload.get('outfitId') or '').strip()

    if use_reference_first and not (work / 'reference_first.png').is_file():
        raise ValueError('当前项目尚未上传参考视频，无法使用参考视频首帧')
    if use_portrait and not (C.folder(scope, role['id']) / 'portrait.png').is_file():
        raise ValueError('当前角色尚未上传或生成定妆照，请先准备定妆照或取消勾选')
    if use_scene:
        if not scene_id or not (A.folder(scope, 'scenes', scene_id) / 'image.png').is_file():
            raise ValueError('当前未绑定带图片的常驻场景，请先选择带图片的场景或取消勾选')
    if outfit_id:
        dance_outfits.resolve_outfit(outfit_id)

    has_any_ref = use_reference_first or use_portrait or use_scene or bool(outfit_id)
    if not has_any_ref and not prompt:
        raise ValueError('请至少勾选一张参考图或填写首帧提示词')

    req_data = {
        'character_id': role['id'],
        'character_look': role.get('look', ''),
        'scene_id': scene_id,
        'scene_description': scene_desc,
        'prompt': prompt,
        'use_reference_first': use_reference_first,
        'use_portrait': use_portrait,
        'use_scene': use_scene,
        'outfit_id': outfit_id,
    }
    with artifact_path(work / f'frame_{track}_input.json') as temp:
        temp.write_text(json.dumps(req_data, ensure_ascii=False), encoding='utf-8')


def _build_frame_prompt(data: dict, ref_roles: list[str]) -> str:
    parts: list[str] = []
    has_outfit = 'outfit' in ref_roles
    for idx, role_key in enumerate(ref_roles, start=1):
        if role_key == 'reference_first':
            parts.append(
                f'Image {idx} is the dance reference opening frame: match ONLY the camera framing, character scale in frame, '
                f'camera angle, and starting body pose/orientation from Image {idx}. Strictly ignore the original person\'s face, hair, clothing, and background in Image {idx}.'
            )
        elif role_key == 'portrait':
            outfit_note = '' if has_outfit else ' Keep the person\'s outfit aligned with their portrait unless instructed otherwise.'
            parts.append(
                f'Image {idx} is the target character portrait: keep the exact same person from Image {idx}, '
                f'strictly preserving facial features, bone structure, skin tone, and hair identity.{outfit_note}'
            )
        elif role_key == 'outfit':
            parts.append(
                f'Image {idx} is the outfit reference: dress the character in the complete outfit shown in Image {idx}, '
                f'faithfully reproducing its silhouette, fabric, color, and styling details fitted naturally to the pose. Ignore any model, mannequin, or background inside Image {idx}.'
            )
        elif role_key == 'scene':
            parts.append(
                f'Image {idx} is the background scene reference: place the character naturally inside the environment, lighting, '
                f'and architectural details of Image {idx} with consistent floor shadows and ambient lighting.'
            )

    if 'portrait' not in ref_roles and data.get('character_look'):
        parts.append(f"Character baseline appearance: {data['character_look']}.")
    if 'scene' not in ref_roles and data.get('scene_description'):
        parts.append(f"Setting reference: {data['scene_description']}.")
    if data.get('prompt'):
        parts.append(f"Additional creative instructions: {data['prompt']}")
    parts.append(
        'Photorealistic 9:16 vertical smartphone dance video opening frame, clean uncropped full-body or mid-thigh framing, '
        'crisp focus, natural realistic lighting, no text or watermarks.'
    )
    return ' '.join(p for p in parts if p).strip()


def build_frame_brief(scope: str, ident: str, track: str, payload: dict) -> dict:
    """Resolve active reference image paths and synthesis prompt for external Agent handoff."""
    _check_track(track)
    work = folder(scope, ident)
    character_id = str(payload.get('characterId') or '')
    role = C.profile(scope, character_id)
    scene_id = payload.get('sceneId') if isinstance(payload.get('sceneId'), str) else ''
    scene_profile = A.profile(scope, 'scenes', scene_id) if scene_id else {}
    scene_desc = scene_profile.get('description', '')
    scene_name = scene_profile.get('name', '')
    prompt = str(payload.get('prompt') or '').strip()

    use_ref_first = bool(payload.get('useReferenceFirst', False))
    use_portrait = bool(payload.get('usePortrait', True))
    use_scene = bool(payload.get('useScene', False))
    outfit_id = str(payload.get('outfitId') or '').strip()

    references: list[dict] = []
    ref_roles: list[str] = []

    def append_ref(key: str, label: str, purpose: str, path: Path) -> None:
        idx = len(references) + 1
        ref_roles.append(key)
        references.append({
            'key': key,
            'index': idx,
            'label': label,
            'purpose': purpose,
            'localPath': str(path.resolve()),
        })

    ref_first_path = work / 'reference_first.png'
    if use_ref_first and ref_first_path.is_file():
        append_ref(
            'reference_first',
            '参考视频首帧',
            '仅对齐景别、机位、人物占比与起始动作姿态，严格忽略原人物的脸、发型、服装与背景',
            ref_first_path,
        )

    portrait_path = C.folder(scope, role['id']) / 'portrait.png'
    if use_portrait and portrait_path.is_file():
        role_label = role.get('name') or role['id']
        append_ref(
            'portrait',
            f'角色定妆照（{role_label}）',
            '严格锁定同一人物的五官、骨相、肤色与发型身份',
            portrait_path,
        )

    if outfit_id:
        try:
            outfit_path = dance_outfits.resolve_outfit(outfit_id)
        except ValueError:
            outfit_path = None
        if outfit_path is not None:
            append_ref(
                'outfit',
                f'穿搭服装图（{outfit_id}）',
                '让角色完整穿上该服装并自然贴合动作姿态，忽略服装图中的模特或背景',
                outfit_path,
            )

    scene_path = A.folder(scope, 'scenes', scene_id) / 'image.png' if scene_id else None
    if use_scene and scene_path is not None and scene_path.is_file():
        scene_label = f'常驻场景图（{scene_name}）' if scene_name else '常驻场景图'
        append_ref(
            'scene',
            scene_label,
            '将角色自然融入该环境、建筑细节与光照阴影中',
            scene_path,
        )

    full_prompt = _build_frame_prompt(
        {
            'character_look': role.get('look', ''),
            'scene_description': scene_desc,
            'prompt': prompt,
        },
        ref_roles,
    )
    return {
        'track': track,
        'prompt': full_prompt,
        'targetPath': str((work / f'frame_{track}.png').resolve()),
        'references': references,
    }


def generate_dance_frame(cfg: dict, scope: str, ident: str, track: str = 'a') -> None:
    _check_track(track)
    work = folder(scope, ident)
    req_path = work / f'frame_{track}_input.json'
    data = json.loads(req_path.read_text(encoding='utf-8'))

    has_explicit_flags = any(
        k in data for k in ('use_reference_first', 'use_portrait', 'use_scene', 'outfit_id')
    )
    use_ref_first = bool(data.get('use_reference_first', False))
    use_portrait = bool(data.get('use_portrait', True))
    use_scene = bool(data.get('use_scene', False))
    outfit_id = str(data.get('outfit_id') or '').strip()

    raw_refs: list[tuple[str, Path]] = []
    ref_first_path = work / 'reference_first.png'
    portrait_path = C.folder(scope, data['character_id']) / 'portrait.png'
    scene_id = str(data.get('scene_id') or '').strip()
    scene_path = A.folder(scope, 'scenes', scene_id) / 'image.png' if scene_id else None

    if use_ref_first:
        if not ref_first_path.is_file():
            raise ValueError('找不到参考视频首帧，请先上传参考视频')
        raw_refs.append(('reference_first', ref_first_path))
    if use_portrait:
        if portrait_path.is_file():
            raw_refs.append(('portrait', portrait_path))
        elif has_explicit_flags:
            raise ValueError('找不到角色定妆照，请先准备定妆照或取消勾选')
    if outfit_id:
        raw_refs.append(('outfit', dance_outfits.resolve_outfit(outfit_id)))
    if use_scene:
        if scene_path is None or not scene_path.is_file():
            raise ValueError('找不到常驻场景参考图，请先上传或生成场景图')
        raw_refs.append(('scene', scene_path))

    ref_roles = [role_key for role_key, _ in raw_refs]
    full_prompt = _build_frame_prompt(data, ref_roles)

    with tempfile.TemporaryDirectory(dir=work) as tmp:
        tmp_dir = Path(tmp)
        prepared: dict[str, Path] = {
            role_key: dance_outfits.ensure_png_for_api(src, tmp_dir)
            for role_key, src in raw_refs
        }
        ordered_paths = [prepared[role_key] for role_key in ref_roles]

        editor = make_editor(cfg.get('comfy', {})) if ordered_paths else None
        client = editor or make_image(cfg.get('comfy', {}))
        try:
            with artifact_path(work / f'frame_{track}.png') as temp:
                if editor is not None and ordered_paths:
                    if isinstance(editor, RemoteImage):
                        editor.generate(full_prompt, temp, ref_images=ordered_paths)
                    else:
                        print(f'[首帧生成] 使用本地 ComfyUI 合成首帧（参考图 {len(ordered_paths)} 张，768×1344）', flush=True)
                        editor.generate(full_prompt, temp, ref_images=ordered_paths, size=(768, 1344))
                else:
                    client.generate(full_prompt, temp)
        finally:
            client.free()
            req_path.unlink(missing_ok=True)


def prepare_motion_request(scope: str, ident: str, track: str, payload: dict) -> None:
    _check_track(track)
    work = folder(scope, ident)
    if not (work / 'reference.mp4').is_file():
        raise ValueError('请先上传参考跳舞视频')
    if not (work / f'frame_{track}.png').is_file():
        raise ValueError('请先上传或生成角色首帧图')
    req_data = {
        'model': str(payload.get('model') or 'fal-ai/kling-video/v2.6/pro/motion-control'),
        'characterOrientation': str(payload.get('characterOrientation') or 'video'),
        'keepOriginalSound': bool(payload.get('keepOriginalSound', False)),
        'prompt': str(payload.get('prompt') or '').strip()[:1000],
    }
    with artifact_path(work / f'motion_{track}_input.json') as temp:
        temp.write_text(json.dumps(req_data, ensure_ascii=False), encoding='utf-8')


def run_motion_control(cfg: dict, scope: str, ident: str, track: str = 'a') -> None:
    _check_track(track)
    if not remote_enabled('video'):
        raise RuntimeError('未注入 fal 视频模型授权，请在「模型管理」添加并保存 fal 视频模型')
    work = folder(scope, ident)
    req_path = work / f'motion_{track}_input.json'
    data = json.loads(req_path.read_text(encoding='utf-8'))
    frame = work / f'frame_{track}.png'
    ref_mp4 = work / 'reference.mp4'
    if not frame.is_file():
        raise FileNotFoundError('缺少角色首帧图')
    if not ref_mp4.is_file():
        raise FileNotFoundError('缺少预处理后的参考视频')

    ref_meta = _probe_video(ref_mp4)
    print(f'[动作驱动] 提交到 {data["model"]}（orientation={data["characterOrientation"]}）', flush=True)
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        driving_video = ref_mp4
        if ref_mp4.stat().st_size > MAX_FAL_VIDEO_BYTES:
            compressed = Path(tmp) / 'driving_small.mp4'
            r = subprocess.run(
                [
                    'ffmpeg', '-v', 'error', '-y', '-i', str(ref_mp4),
                    '-vf', 'scale=720:1280,fps=30,format=yuv420p',
                    '-c:v', 'libx264', '-preset', 'fast', '-crf', '26', '-an', str(compressed),
                ],
                capture_output=True,
                text=True,
            )
            if r.returncode == 0 and compressed.is_file():
                driving_video = compressed
        out_mp4 = work / f'track_{track}.mp4'
        with artifact_path(out_mp4) as temp_mp4:
            stats = RemoteMotionControl().generate(
                frame,
                driving_video,
                temp_mp4,
                model=data['model'],
                character_orientation=data['characterOrientation'],
                keep_original_sound=data['keepOriginalSound'],
                prompt=data.get('prompt', ''),
            )
            out_meta = _probe_video(temp_mp4)
        print(f'[动作驱动] 完成，生成 {out_meta["durationSec"]}s，耗时 {stats["sec"]}s', flush=True)
        if abs(out_meta['durationSec'] - ref_meta['durationSec']) > 0.6:
            print(
                f'⚠ 输出时长 {out_meta["durationSec"]}s 与参考视频 {ref_meta["durationSec"]}s 偏差较大（模型可能因暗帧或硬切截断了片段）',
                flush=True,
            )
    req_path.unlink(missing_ok=True)


def prepare_compose_request(scope: str, ident: str, payload: dict) -> None:
    work = folder(scope, ident)
    if not (work / 'track_a.mp4').is_file():
        raise ValueError('请先完成动作驱动生成视频')
    req_data = {
        'keepAudio': str(payload.get('keepAudio') or 'none'),
        'title': str(payload.get('title') or '动作复刻'),
        'coverTitle': str(payload.get('coverTitle') or ''),
        'coverSubtitle': str(payload.get('coverSubtitle') or ''),
    }
    with artifact_path(work / 'compose_input.json') as temp:
        temp.write_text(json.dumps(req_data, ensure_ascii=False), encoding='utf-8')


def compose_dance_video(cfg: dict, scope: str, ident: str) -> None:
    work = folder(scope, ident)
    req_path = work / 'compose_input.json'
    data = json.loads(req_path.read_text(encoding='utf-8'))
    keep_audio = data.get('keepAudio', 'none')
    track_a = work / 'track_a.mp4'
    ref_audio = work / REFERENCE_AUDIO_FILENAME
    _probe_video(track_a)

    print(f'[成片合成] 开始合成最终视频（audio={keep_audio}）', flush=True)
    final_mp4 = work / 'final.mp4'
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        tmp_dir = Path(tmp)
        raw_out = tmp_dir / 'composed.mp4'
        norm_filter = 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=30,format=yuv420p'

        cmd = ['ffmpeg', '-v', 'error', '-y', '-i', str(track_a)]
        has_audio = keep_audio == 'reference' and ref_audio.is_file()
        if has_audio:
            cmd += ['-i', str(ref_audio)]
        cmd += ['-vf', norm_filter, '-map', '0:v:0']
        if has_audio:
            cmd += ['-map', '1:a:0', '-c:a', 'aac', '-shortest']
        else:
            cmd += ['-an']
        cmd += ['-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-movflags', '+faststart', str(raw_out)]

        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0 or not raw_out.is_file():
            raise RuntimeError('FFmpeg 合成视频失败：' + r.stderr[-800:])
        with artifact_path(final_mp4) as temp_final:
            shutil.copyfile(raw_out, temp_final)

        cover_dir = tmp_dir / 'cover_work'
        (cover_dir / 'opening').mkdir(parents=True, exist_ok=True)
        frame_a = work / 'frame_a.png'
        if frame_a.is_file():
            shutil.copyfile(frame_a, cover_dir / 'opening' / 'selected.png')
        else:
            subprocess.run(
                ['ffmpeg', '-v', 'error', '-y', '-ss', '0.3', '-i', str(final_mp4), '-frames:v', '1', str(cover_dir / 'opening' / 'selected.png')],
                capture_output=True,
                text=True,
            )
        pack_cfg = {
            'generateCover': True,
            'coverTitle': data.get('coverTitle') or data.get('title') or '动作复刻',
            'coverSubtitle': data.get('coverSubtitle') or '',
        }
        sb_stub = {'title': pack_cfg['coverTitle'], 'shots': [{'id': 1}]}
        cover_out = work / 'cover.png'
        with artifact_path(cover_out) as temp_cover:
            packaging.generate_cover(cover_dir, sb_stub, temp_cover, pack_cfg, language='zh')

    req_path.unlink(missing_ok=True)
    print(f'[成片合成] 完成：{final_mp4.name} + cover.png', flush=True)

"""Reusable scenes and voice presets, scoped like the character library."""
import hashlib
import json
import re
import subprocess
import tempfile
import wave
from pathlib import Path
from uuid import uuid4

from ..artifacts import artifact_path
from ..comfy import make_image
from ..config import ROOT
from . import characters
from .projects import NotFound, file_url

VOICE_MODES = ('builtin', 'clone')
MAX_VOICE_REF_BYTES = 10 * 1024 * 1024
VOICE_REF_TYPES = {
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/mp4': '.m4a',
    'audio/x-m4a': '.m4a',
    'audio/m4a': '.m4a',
    'audio/flac': '.flac',
    'audio/ogg': '.ogg',
    'audio/webm': '.webm',
}
DEFAULT_DESIGN_TEXT_ZH = '今天天气真不错，阳光照在窗边很舒服，我们慢慢聊聊接下来的故事。'
DEFAULT_DESIGN_TEXT_EN = 'The morning light feels warm by the window today, let me tell you what happened next.'

FIELDS = {
    'scenes': {'name': 80, 'description': 2000},
    'voices': {'name': 80, 'voice': 80, 'emotion': 300, 'design_prompt': 600, 'ref_text': 500},
}


def folder(scope, kind, ident=None):
    if kind not in FIELDS:
        raise NotFound("找不到该资产分类")
    characters.folder(scope)  # Validate the same account scope used by characters.
    root = ROOT / 'output' / '_assets' / scope / kind
    if ident is None:
        return root
    if not isinstance(ident, str) or not re.fullmatch(r'[a-f0-9]{32}', ident):
        raise NotFound("找不到该资产")
    return root / ident


def profile(scope, kind, ident):
    path = folder(scope, kind, ident)
    try:
        data = json.loads((path / 'profile.json').read_text(encoding='utf-8'))
    except FileNotFoundError:
        raise NotFound("找不到该资产") from None
    item = {**data, 'id': ident}
    if kind == 'voices':
        mode = data.get('mode') if data.get('mode') in VOICE_MODES else 'builtin'
        item.setdefault('voice', '')
        item.setdefault('emotion', '')
        item['mode'] = mode
        item['design_prompt'] = data.get('design_prompt', '')
        item['ref_text'] = data.get('ref_text', '')
        item['ref_audio'] = file_url(path / 'ref.wav')
        item['sample'] = file_url(path / 'sample.wav')
    if kind == 'scenes':
        item['image'] = file_url(path / 'image.png')
    return item


def list_profiles(scope, kind):
    rows = (profile(scope, kind, p.parent.name) for p in folder(scope, kind).glob('*/profile.json')
            if not (p.parent / '.removed').exists())
    return sorted(rows, key=lambda item: item['name'])


def remove(scope, kind, ident):
    # Keep media and bindings readable for stories that already use this preset.
    profile(scope, kind, ident)
    (folder(scope, kind, ident) / '.removed').touch()


def save(scope, kind, data, ident=None):
    folder(scope, kind)
    if not isinstance(data, dict):
        raise ValueError('资产资料格式不正确')
    clean = {}
    for key, limit in FIELDS[kind].items():
        value = data.get(key, '')
        if not isinstance(value, str) or len(value) > limit:
            raise ValueError('资产资料格式不正确')
        clean[key] = value.strip()
    previous = None
    if ident is not None:
        previous = profile(scope, kind, ident)
        if (folder(scope, kind, ident) / '.removed').exists():
            raise NotFound('该资产已从资产库移除')
    if kind == 'voices':
        raw_mode = data.get('mode')
        if raw_mode is None:
            mode = previous.get('mode', 'builtin') if previous else 'builtin'
        elif not isinstance(raw_mode, str) or raw_mode not in VOICE_MODES:
            raise ValueError('无效的音色模式')
        else:
            mode = raw_mode
        clean['mode'] = mode
        if not clean['name'] or (mode == 'builtin' and not clean['voice']):
            raise ValueError('请填写名称及基础音色')
    elif not clean['name'] or not clean['description']:
        raise ValueError('请填写名称及场景描述')
    if ident is None:
        ident = uuid4().hex
    path = folder(scope, kind, ident)
    path.mkdir(parents=True, exist_ok=True)
    with artifact_path(path / 'profile.json') as temp:
        temp.write_text(json.dumps(clean, ensure_ascii=False), encoding='utf-8')
    return profile(scope, kind, ident)


def voice_job_project(scope, ident):
    folder(scope, 'voices', ident)
    return f'voice:{scope}:{ident}'


def scene_job_project(scope, ident):
    folder(scope, 'scenes', ident)
    return f'scene:{scope}:{ident}'


def generate_scene_image(cfg, scope, ident):
    scene = profile(scope, 'scenes', ident)
    target = folder(scope, 'scenes', ident) / 'image.png'
    prompt = f"Environment reference, an empty scene without people.\n{scene['description']}"
    with artifact_path(target) as temp:
        make_image(cfg['comfy']).generate(prompt, temp)


def _normalize_ref_wav(src: Path, dst: Path, min_sec: float = 1.0, max_sec: float = 30.0) -> None:
    r = subprocess.run(
        ['ffmpeg', '-v', 'error', '-y', '-i', str(src), '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', str(dst)],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0 or not dst.is_file():
        raise ValueError('无法读取该音频，请上传 1–30 秒的 WAV、MP3、M4A、FLAC 或 OGG 音频')
    try:
        with wave.open(str(dst), 'rb') as w:
            dur = w.getnframes() / float(w.getframerate() or 1)
    except (wave.Error, OSError):
        raise ValueError('无法读取该音频，请上传 1–30 秒的 WAV、MP3、M4A、FLAC 或 OGG 音频') from None
    if dur < min_sec or dur > max_sec:
        raise ValueError('参考音频时长需在 1–30 秒之间')


def save_voice_reference(path: Path, data: bytes, media_type: str) -> None:
    mime = (media_type or '').split(';', 1)[0].strip().lower()
    ext = VOICE_REF_TYPES.get(mime)
    if not ext or not data or len(data) > MAX_VOICE_REF_BYTES:
        raise ValueError('请上传不超过 10 MB 的 WAV、MP3、M4A、FLAC 或 OGG 音频')
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        raw_audio = Path(tmp) / f'upload{ext}'
        norm_wav = Path(tmp) / 'norm.wav'
        raw_audio.write_bytes(data)
        _normalize_ref_wav(raw_audio, norm_wav)
        with artifact_path(path) as temp:
            temp.write_bytes(norm_wav.read_bytes())


def prepare_design(scope: str, ident: str, payload: dict | None = None) -> None:
    voice = profile(scope, 'voices', ident)
    if (folder(scope, 'voices', ident) / '.removed').exists():
        raise NotFound('该资产已从资产库移除')
    body = payload if isinstance(payload, dict) else {}
    lang_code = body.get('lang_code', 'chinese')
    if lang_code not in ('chinese', 'english'):
        raise ValueError('仅支持中文或英文参考音色生成')
    raw_prompt = body.get('design_prompt') if isinstance(body.get('design_prompt'), str) else voice.get('design_prompt', '')
    design_prompt = raw_prompt.strip()
    if not design_prompt or len(design_prompt) > 600:
        raise ValueError('请填写 1–600 字的音色描述')
    default_text = DEFAULT_DESIGN_TEXT_EN if lang_code == 'english' else DEFAULT_DESIGN_TEXT_ZH
    raw_text = body.get('ref_text') if isinstance(body.get('ref_text'), str) and body.get('ref_text').strip() else (
        voice.get('ref_text') or default_text
    )
    ref_text = raw_text.strip()
    if len(ref_text) > 500:
        raise ValueError('参考文本不能超过 500 字')
    path = folder(scope, 'voices', ident)
    with artifact_path(path / 'design-input.json') as temp:
        temp.write_text(json.dumps({
            'design_prompt': design_prompt,
            'ref_text': ref_text,
            'lang_code': lang_code,
        }, ensure_ascii=False), encoding='utf-8')


def generate_design(cfg: dict, scope: str, ident: str) -> None:
    from ..tts import Voice

    path = folder(scope, 'voices', ident)
    request = path / 'design-input.json'
    try:
        data = json.loads(request.read_text(encoding='utf-8'))
        with tempfile.TemporaryDirectory(dir=path) as tmp:
            raw_wav = Path(tmp) / 'raw.wav'
            norm_wav = Path(tmp) / 'norm.wav'
            Voice(cfg['tts']).design(
                data['ref_text'],
                raw_wav,
                instruct=data['design_prompt'],
                lang_code=data.get('lang_code', 'chinese'),
            )
            _normalize_ref_wav(raw_wav, norm_wav, min_sec=0.5, max_sec=45.0)
            with artifact_path(path / 'ref.wav') as temp:
                temp.write_bytes(norm_wav.read_bytes())
        current = profile(scope, 'voices', ident)
        updated = {
            'name': current['name'],
            'mode': 'clone',
            'voice': current.get('voice', ''),
            'emotion': current.get('emotion', ''),
            'design_prompt': data['design_prompt'],
            'ref_text': data['ref_text'],
        }
        with artifact_path(path / 'profile.json') as temp:
            temp.write_text(json.dumps(updated, ensure_ascii=False), encoding='utf-8')
    finally:
        request.unlink(missing_ok=True)


def voice_snapshot(scope: str, ident: str) -> dict:
    item = profile(scope, 'voices', ident)
    if item['mode'] == 'clone':
        source = folder(scope, 'voices', ident) / 'ref.wav'
        if not source.is_file():
            raise ValueError(f"音色「{item['name']}」尚未生成或上传参考音频")
        ref_text = (item.get('ref_text') or '').strip()
        if not ref_text:
            raise ValueError(f"音色「{item['name']}」缺少参考音频对应的文本")
        audio_bytes = source.read_bytes()
        digest = hashlib.sha256(audio_bytes).hexdigest()
        version = source.with_name(f'ref-{digest}.wav')
        if not version.exists():
            with artifact_path(version) as temp:
                temp.write_bytes(audio_bytes)
        return {
            'mode': 'clone',
            'voice': item['name'],
            'emotion': '',
            'ref_path': version,
            'ref_rel': str(version.relative_to(ROOT)),
            'ref_text': ref_text,
        }
    return {
        'mode': 'builtin',
        'voice': item['voice'],
        'emotion': item['emotion'],
        'ref_path': None,
        'ref_rel': None,
        'ref_text': '',
    }


def prepare_sample(scope, ident, text):
    snap = voice_snapshot(scope, ident)
    payload = {
        'voice': snap['voice'],
        'emotion': snap['emotion'],
        **({'ref_audio': str(snap['ref_path']), 'ref_text': snap['ref_text']} if snap['mode'] == 'clone' else {}),
    }
    characters.write_sample_request(folder(scope, 'voices', ident), payload, text)


def generate_sample(cfg, scope, ident):
    characters.generate_sample(cfg, folder(scope, 'voices', ident))


def resolve_bindings(scope, data):
    """Store a generation snapshot; only a storyboard save syncs edits from the library."""
    scenes, voices = {}, {}
    for shot in data.get('shots') or []:
        shot.pop('scene_description', None)
        scene_id = shot.get('scene_id')
        if scene_id is not None:
            folder(scope, 'scenes', scene_id)
            if scene_id not in scenes:
                scenes[scene_id] = profile(scope, 'scenes', scene_id)
            shot['scene_description'] = scenes[scene_id]['description']
        voice_id = shot.get('voice_id')
        if voice_id is not None:
            if shot.get('speaker') is not None:
                raise ValueError('配音角色和资产库音色只能选择一种')
            folder(scope, 'voices', voice_id)
            if voice_id not in voices:
                voices[voice_id] = voice_snapshot(scope, voice_id)
            snap = voices[voice_id]
            shot.pop('voice_ref', None)
            shot.pop('voice_ref_text', None)
            shot['voice'] = snap['voice']
            if snap['mode'] == 'clone':
                shot['voice_ref'] = snap['ref_rel']
                shot['voice_ref_text'] = snap['ref_text']
                shot.pop('emotion', None)
            elif snap['emotion']:
                shot['emotion'] = snap['emotion']
            else:
                shot.pop('emotion', None)
        elif shot.get('speaker') is None:
            shot.pop('voice_ref', None)
            shot.pop('voice_ref_text', None)

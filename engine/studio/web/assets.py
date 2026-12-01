"""Reusable scenes and voice presets, scoped like the character library."""
import json
import re
from uuid import uuid4

from ..artifacts import artifact_path
from ..comfy import ComfyClient
from ..config import ROOT
from . import characters
from .projects import NotFound, file_url

FIELDS = {"scenes": {"name": 80, "description": 2000}, "voices": {"name": 80, "voice": 80, "emotion": 300}}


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
        item['sample'] = file_url(path / 'sample.wav')
    if kind == 'scenes':
        item['image'] = file_url(path / 'image.png')
    return item


def list_profiles(scope, kind):
    rows = (profile(scope, kind, p.parent.name) for p in folder(scope, kind).glob('*/profile.json'))
    return sorted(rows, key=lambda item: item['name'])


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
    if not clean['name'] or not clean['description' if kind == 'scenes' else 'voice']:
        raise ValueError('请填写名称及场景描述或音色')
    if ident is not None:
        profile(scope, kind, ident)
    else:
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
        ComfyClient(cfg['comfy']).generate(prompt, temp)


def prepare_sample(scope, ident, text):
    voice = profile(scope, 'voices', ident)
    characters.write_sample_request(folder(scope, 'voices', ident), voice, text)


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
                voices[voice_id] = profile(scope, 'voices', voice_id)
            shot['voice'] = voices[voice_id]['voice']
            if voices[voice_id]['emotion']:
                shot['emotion'] = voices[voice_id]['emotion']
            else:
                shot.pop('emotion', None)

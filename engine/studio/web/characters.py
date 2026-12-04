"""Reusable character profiles, separate from project-owned assets."""
import json
import hashlib
from io import BytesIO
import re
from pathlib import Path
from uuid import uuid4

from ..artifacts import artifact_path
from ..config import ROOT
from .projects import NotFound, file_url

STANDARD_PORTRAIT_VIEWS = {
    'half': ('正面半身', 'portrait.png', 'Front-facing half-body portrait, framed from head to waist, both shoulders visible'),
    'slight-left': ('向左微转', 'portrait-slight-left.png', 'Match the front half-body portrait framing, shoulders square to the camera, face and gaze turned only 15–20 degrees toward the left edge of the image, both eyes visible, lips relaxed and closed'),
    'three-quarter-left': ('左四分之三侧脸', 'portrait-three-quarter-left.png', 'Chest-up three-quarter portrait, nose turned 35–45 degrees toward the left edge of the image, both eyes visible'),
    'three-quarter-right': ('右四分之三侧脸', 'portrait-three-quarter-right.png', 'Chest-up three-quarter portrait, nose turned 35–45 degrees toward the right edge of the image, both eyes visible'),
    'side': ('左 90° 侧脸', 'portrait-side.png', 'True 90-degree side profile, nose pointing toward the left edge of the image, far eye hidden, chest-up portrait'),
    'profile-right': ('右 90° 侧脸', 'portrait-profile-right.png', 'True 90-degree side profile, nose pointing toward the right edge of the image, far eye hidden, chest-up portrait'),
    'full': ('正面全身', 'portrait-full.png', 'Front-facing full-body shot, head to toe, both shoes visible, leave space above the head and below the feet; do not crop'),
    'full-side-left': ('左侧全身', 'portrait-full-side-left.png', 'Full-body 90-degree side view from head to toe, face, torso and shoe toes pointing toward the left edge of the image, both shoes uncropped'),
    'full-side-right': ('右侧全身', 'portrait-full-side-right.png', 'Full-body 90-degree side view from head to toe, face, torso and shoe toes pointing toward the right edge of the image, both shoes uncropped'),
    'full-back': ('背面全身', 'portrait-full-back.png', 'Full-body back view from head to toe, standing squarely with back to the camera, no face visible, both shoes uncropped'),
}

PORTRAIT_VIEWS = {
    **STANDARD_PORTRAIT_VIEWS,
    'close': ('面部特写', 'portrait-close.png', 'Tight frontal facial close-up, face fills the frame from hairline to chin, eyes and facial details in sharp focus'),
}


def folder(scope: str, ident: str | None = None) -> Path:
    if scope != "local" and not re.fullmatch(r"[a-f0-9]{64}", scope):
        raise ValueError("无效的角色库")
    root = ROOT / "output" / "_characters" / scope
    if ident is None:
        return root
    if not re.fullmatch(r"[a-f0-9]{32}", ident):
        raise NotFound("找不到该角色")
    return root / ident


def profile(scope: str, ident: str) -> dict:
    path = folder(scope, ident)
    try:
        data = json.loads((path / "profile.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise NotFound("找不到该角色") from None
    portraits = {view: file_url(path / filename) for view, (_, filename, _) in PORTRAIT_VIEWS.items()}
    return {**data, 'id': ident, 'portrait': portraits['half'], 'portraits': portraits, 'sample': file_url(path / 'sample.wav')}


def list_profiles(scope: str) -> list[dict]:
    return sorted((profile(scope, p.parent.name) for p in folder(scope).glob('*/profile.json')), key=lambda item: item['name'])


def save(scope: str, data: dict, ident: str | None = None) -> dict:
    if not isinstance(data, dict):
        raise ValueError('角色资料格式不正确')
    fields = {"name": 80, "look": 2000, "background": 1000, "voice": 80, "emotion": 300}
    clean = {}
    for key, limit in fields.items():
        value = data.get(key, "")
        if not isinstance(value, str) or len(value) > limit:
            raise ValueError("角色资料格式不正确")
        clean[key] = value.strip()
    if not clean["name"] or not clean["look"]:
        raise ValueError("请填写角色名称和外貌描述")
    if ident is not None:
        previous = profile(scope, ident)
        if 'background' not in data:
            clean['background'] = previous.get('background', '')
    else:
        ident = uuid4().hex
    path = folder(scope, ident)
    path.mkdir(parents=True, exist_ok=True)
    with artifact_path(path / "profile.json") as temp:
        temp.write_text(json.dumps(clean, ensure_ascii=False), encoding="utf-8")
    return profile(scope, ident)


def prepare_sample(scope: str, ident: str, text: str) -> None:
    write_sample_request(folder(scope, ident), profile(scope, ident), text)


def write_sample_request(path: Path, data: dict, text: str) -> None:
    if not isinstance(text, str) or not text.strip() or len(text) > 500:
        raise ValueError("请输入 1–500 字的旁白")
    with artifact_path(path / "sample-input.json") as temp:
        temp.write_text(json.dumps({"line": text.strip(), "voice": data["voice"], "emotion": data["emotion"]}, ensure_ascii=False), encoding="utf-8")


def job_project(scope: str, ident: str) -> str:
    folder(scope, ident)
    return f'character:{scope}:{ident}'


MAX_REFERENCE_BYTES = 5 * 1024 * 1024
REFERENCE_TYPES = {'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WEBP'}


def pending_reference(scope: str, ident: str) -> Path:
    # Keep source photos outside the web-served output directory.
    folder(scope, ident)
    return ROOT / 'tmp' / 'character-references' / scope / ident / 'reference.png'


def save_reference(path: Path, data: bytes, media_type: str) -> None:
    from PIL import Image, ImageOps, UnidentifiedImageError

    image_format = REFERENCE_TYPES.get(media_type)
    if not image_format or not data or len(data) > MAX_REFERENCE_BYTES:
        raise ValueError('请上传不超过 5 MB 的 PNG、JPEG 或 WebP 图片')
    try:
        with Image.open(BytesIO(data), formats=[image_format]) as image:
            if max(image.size) > 4096 or getattr(image, 'is_animated', False):
                raise ValueError('请上传最长边不超过 4096 像素的静态图片')
            clean = ImageOps.exif_transpose(image).convert('RGB')
            clean.thumbnail((1536, 1536))
            clean.info.clear()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise ValueError('无法读取该参考图，请换一张图片') from None
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with artifact_path(path) as temp:
        clean.save(temp, format='PNG')


def resolve_bindings(scope: str, data: dict) -> None:
    """Only resolve library IDs in the trusted account scope, never paths from the browser."""
    if not isinstance(data, dict):
        raise ValueError('分镜格式不正确')
    characters = data.get('characters') or {}
    if not isinstance(characters, dict):
        return
    cache = {}
    for cid, item in characters.items():
        if not isinstance(item, dict):
            raise ValueError('角色资料格式不正确')
        ident = item.get('library_id')
        if ident is None:
            continue
        if not isinstance(ident, str) or cid != f'role_{ident}':
            raise ValueError('角色库绑定不正确')
        role = profile(scope, ident)
        item.update(name=role['name'], look=role['look'])
        item.pop('ref', None)
        if role['portrait']:
            source = folder(scope, ident) / 'portrait.png'
            image = source.read_bytes()
            digest = hashlib.sha256(image).hexdigest()
            version = source.with_name(f'portrait-{digest}.png')
            if not version.exists():
                with artifact_path(version) as temp:
                    temp.write_bytes(image)
            item['ref'] = str(version.relative_to(ROOT))
        cache[cid] = role
    on_screen = set()
    speakers = set()
    for shot in data.get('shots') or []:
        if not isinstance(shot, dict):
            raise ValueError('镜头格式不正确')
        speaker = shot.get('speaker')
        on_screen.update(shot.get('characters') or [])
        on_screen.update(re.findall(r'\{(role_[a-f0-9]{32})\}', shot.get('image') or ''))
        if speaker is not None:
            if not isinstance(speaker, str) or speaker not in cache:
                raise ValueError('旁白角色必须来自该项目已引用的角色库')
            role = cache[speaker]
            speakers.add(speaker)
            for key in ('voice', 'emotion'):
                if role[key]:
                    shot[key] = role[key]
                else:
                    shot.pop(key, None)
    for cid in cache:
        if cid not in on_screen and cid not in speakers:
            del characters[cid]


def generate(cfg: dict, scope: str, ident: str, action: str, view: str = 'half') -> None:
    path = folder(scope, ident)
    if action in ("portrait", "portrait-reference"):
        from ..comfy import make_image, make_editor
        upload = pending_reference(scope, ident) if action == 'portrait-reference' else None
        clients = {}
        try:
            if upload is not None and not upload.is_file():
                raise ValueError('参考图不存在，请重新上传')
            role = profile(scope, ident)
            primary = path / PORTRAIT_VIEWS['half'][1]
            views = [key for key in STANDARD_PORTRAIT_VIEWS if not role['portraits'][key]] if view == 'missing' else [view]
            for key in views:
                _, filename, framing = PORTRAIT_VIEWS[key]
                reference = upload or (primary if key != 'half' and primary.is_file() else None)
                mode = 'edit' if reference else 'text'
                if mode not in clients:
                    clients[mode] = make_editor(cfg['comfy']) if reference else make_image(cfg['comfy'])
                    if clients[mode] is None:
                        raise ValueError('出图服务未启用参考图工作流')
                prompt = (f'{framing}. Single subject, plain gray studio background, soft even lighting. '
                          f'Character appearance and wardrobe: {role["look"]}.')
                if reference:
                    prompt = f'Show the same person in the reference image. Keep their face, hairstyle and wardrobe. {prompt}'
                with artifact_path(path / filename) as temp:
                    clients[mode].generate(prompt, temp, ref_image=reference)
        finally:
            if upload is not None:
                upload.unlink(missing_ok=True)
            # Both clients share the same ComfyUI instance.
            client = next((item for item in clients.values() if item is not None), None)
            if client is not None:
                client.free()
    else:
        generate_sample(cfg, path)


def generate_sample(cfg: dict, path: Path) -> None:
    from ..tts import Voice

    request = path / "sample-input.json"
    try:
        data = json.loads(request.read_text(encoding="utf-8"))
        with artifact_path(path / "sample.wav") as temp:
            Voice(cfg["tts"]).say(data["line"], temp, voice=data["voice"], instruct=data["emotion"])
    except Exception:
        raise RuntimeError("旁白合成失败，请检查配音模型与音色配置") from None
    finally:
        request.unlink(missing_ok=True)

"""Call the Studio server for a queued media task, without provider credentials."""
import base64
import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image, ImageOps

from .artifacts import artifact_path
from .prompt_trace import record

PNG_MAGIC = b'\x89PNG\r\n\x1a\n'
MAX_IMAGE_BYTES = 5 * 1024 * 1024


def enabled(kind):
    return bool(os.environ.get(f'STUDIO_{kind.upper()}_GRANT'))


def supports_reference(kind='video'):
    model = str(grant_meta(kind).get('model') or '')
    return enabled(kind) and model.startswith('minimax/h3-')


def grant_meta(kind):
    token = os.environ.get(f'STUDIO_{kind.upper()}_GRANT', '')
    claim = token.split('.', 1)[0]
    if not claim:
        return {}
    try:
        padded = claim + '=' * (-len(claim) % 4)
        parsed = json.loads(base64.urlsafe_b64decode(padded.encode('ascii')).decode('utf-8'))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def describe(kind):
    meta = grant_meta(kind)
    label = str(meta.get('label') or '').strip()
    model = str(meta.get('model') or '').strip()
    if label and model:
        return label if model in label else f'{label}（{model}）'
    return label or model or None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _normalize_downloaded_image(path: Path, max_bytes: int = MAX_IMAGE_BYTES) -> None:
    if path.stat().st_size <= max_bytes:
        with path.open('rb') as f:
            if f.read(8) == PNG_MAGIC:
                return
    with Image.open(path) as opened:
        im = ImageOps.exif_transpose(opened)
        if im.mode not in ('RGB', 'RGBA'):
            im = im.convert('RGBA' if 'A' in im.getbands() else 'RGB')
        im.save(path, format='PNG', optimize=True)
        while path.stat().st_size > max_bytes and max(im.size) > 512:
            next_size = (max(256, int(im.width * 0.85)), max(256, int(im.height * 0.85)))
            im = im.resize(next_size, Image.Resampling.LANCZOS)
            im.save(path, format='PNG', optimize=True)


def _generate(kind, out, prompt, image=None, images=None, **options):
    payload = {'prompt': prompt, **options}
    if images is not None:
        encoded_images = []
        for item in images:
            if item.stat().st_size > 5 * 1024 * 1024:
                raise ValueError('远端模型每张参考图不能超过 5 MB')
            encoded_images.append(base64.b64encode(item.read_bytes()).decode('ascii'))
        payload['images'] = encoded_images
    elif image is not None:
        if image.stat().st_size > 5 * 1024 * 1024:
            raise ValueError('远端模型参考图不能超过 5 MB')
        payload['image'] = base64.b64encode(image.read_bytes()).decode('ascii')
    base = os.environ.get('STUDIO_MEDIA_BASE', 'http://127.0.0.1:3000').rstrip('/')
    req = urllib.request.Request(f'{base}/internal/model-media/{kind}', data=json.dumps(payload).encode(), headers={
        'Content-Type': 'application/json', 'X-Studio-Grant': os.environ[f'STUDIO_{kind.upper()}_GRANT'],
    })
    try:
        stage = ('图生视频' if image else '文生视频') if kind == 'video' else '图片生成'
        if images and len(images) > 1:
            stage = f'多参考图合成（{len(images)} 张）'
        if options.get('characterReference'):
            stage = '角色定妆照参考 · 不指定首帧'
        if options.get('sceneReferences'):
            stage = '角色定妆照 + 场景图' if len(options['sceneReferences']) == 2 else '场景参考图'
        record(stage, describe(kind), prompt)
        with urllib.request.build_opener(_NoRedirect()).open(req, timeout=910 if kind == 'video' else 250) as res:
            with artifact_path(out) as temp:
                with temp.open('wb') as file:
                    limit = (96 if kind == 'video' else 25) * 1024 * 1024
                    while chunk := res.read(1024 * 1024):
                        limit -= len(chunk)
                        if limit < 0:
                            raise ValueError('远端模型产物过大')
                        file.write(chunk)
                if kind == 'image':
                    _normalize_downloaded_image(temp)
    except urllib.error.HTTPError as error:
        with error:
            try:
                message = json.loads(error.read(4096)).get('message', '')
            except (ValueError, AttributeError):
                message = ''
        raise RuntimeError(f'远端{kind}模型失败（HTTP {error.code}）{message}') from None
    except OSError:
        raise RuntimeError('无法连接模型服务器或请求超时') from None
    return out


class RemoteImage:
    url = 'https://api.openai.com'

    @property
    def profile(self):
        return describe('image') or '远端图片模型'

    def ping(self):
        return {}

    def free(self):
        pass

    def generate(self, prompt, out_path, seed=None, retries=1, ref_image=None, ref_images=None):
        if ref_images is not None:
            valid = [p for p in ref_images if p is not None]
            if len(valid) == 1:
                return _generate('image', out_path, prompt, valid[0])
            if len(valid) > 1:
                return _generate('image', out_path, prompt, images=valid)
            return _generate('image', out_path, prompt)
        return _generate('image', out_path, prompt, ref_image)


class RemoteVideo:
    dialogue_audio = None

    def audio_options(self):
        return {'dialogueAudio': self.dialogue_audio} if self.dialogue_audio else {}

    def generate_scene(self, opening, portrait, scene, prompt, frames, out, seed):
        started = time.monotonic()
        refs = []
        for path in (portrait, scene):
            if path is not None:
                if path.stat().st_size > 5 * 1024 * 1024:
                    raise ValueError('每张参考图不能超过 5 MB')
                refs.append(base64.b64encode(path.read_bytes()).decode('ascii'))
        _generate('video', out, prompt, opening, duration=(frames - 1) / self.fps, seed=seed, sceneReferences=refs, **self.audio_options())
        return {'sec': round(time.monotonic() - started, 1), 'peak_gb': None}

    def __init__(self, cfg):
        self.fps = int(cfg.get('fps', 24))

    @property
    def label(self):
        return describe('video') or '已选远端视频模型'

    def check(self):
        return []

    def generate(self, image, prompt, frames, out, seed, *, character_reference=False):
        started = time.monotonic()
        _generate('video', out, prompt, image, duration=(frames - 1) / self.fps, seed=seed,
                  **({'characterReference': True} if character_reference else {}), **self.audio_options())
        return {'sec': round(time.monotonic() - started, 1), 'peak_gb': None}


class RemoteMotionControl:
    """调用服务端代理的 fal Kling Motion Control 动作驱动接口。"""

    @property
    def label(self):
        return describe('video') or 'fal · Kling Motion Control'

    def generate(
        self,
        image,
        video,
        out,
        *,
        model='fal-ai/kling-video/v2.6/pro/motion-control',
        character_orientation='video',
        keep_original_sound=False,
        prompt='',
    ):
        if image.stat().st_size > 5 * 1024 * 1024:
            raise ValueError('首帧参考图不能超过 5 MB')
        if video.stat().st_size > 25 * 1024 * 1024:
            raise ValueError('动作参考视频不能超过 25 MB')
        started = time.monotonic()
        payload = {
            'image': base64.b64encode(image.read_bytes()).decode('ascii'),
            'video': base64.b64encode(video.read_bytes()).decode('ascii'),
            'model': model,
            'characterOrientation': character_orientation,
            'keepOriginalSound': bool(keep_original_sound),
            'prompt': (prompt or '').strip()[:2000],
        }
        base = os.environ.get('STUDIO_MEDIA_BASE', 'http://127.0.0.1:3000').rstrip('/')
        req = urllib.request.Request(
            f'{base}/internal/model-media/motion-control',
            data=json.dumps(payload).encode('utf-8'),
            headers={
                'Content-Type': 'application/json',
                'X-Studio-Grant': os.environ['STUDIO_VIDEO_GRANT'],
            },
        )
        try:
            record('动作驱动', f'{self.label} ({model})', payload['prompt'] or f'orientation={character_orientation}')
            with urllib.request.build_opener(_NoRedirect()).open(req, timeout=910) as res:
                with artifact_path(out) as temp, temp.open('wb') as file:
                    limit = 96 * 1024 * 1024
                    while chunk := res.read(1024 * 1024):
                        limit -= len(chunk)
                        if limit < 0:
                            raise ValueError('远端动作驱动产物过大')
                        file.write(chunk)
        except urllib.error.HTTPError as error:
            with error:
                try:
                    message = json.loads(error.read(4096)).get('message', '')
                except (ValueError, AttributeError):
                    message = ''
            raise RuntimeError(f'远端动作驱动失败（HTTP {error.code}）{message}') from None
        except OSError:
            raise RuntimeError('无法连接模型服务器或动作驱动请求超时') from None
        return {'sec': round(time.monotonic() - started, 1)}


class RemoteVoiceConvert:
    """复用远端视频模型授权，调用服务端代理的音色转换服务。"""

    def __init__(self, cfg=None):
        self.cfg = cfg or {}

    @property
    def label(self):
        return 'fal · Chatterbox S2S'

    def check(self):
        return [] if enabled('video') else ['未启用远端视频模型授权']

    def convert(self, source, target, out):
        max_bytes = 2_500_000
        if source.stat().st_size > max_bytes or target.stat().st_size > max_bytes:
            raise ValueError('音色转换 WAV 文件不能超过 2.5 MB')
        started = time.monotonic()
        payload = {
            'sourceAudio': base64.b64encode(source.read_bytes()).decode('ascii'),
            'targetAudio': base64.b64encode(target.read_bytes()).decode('ascii'),
            'highQuality': bool(self.cfg.get('high_quality', True)),
        }
        base = os.environ.get('STUDIO_MEDIA_BASE', 'http://127.0.0.1:3000').rstrip('/')
        req = urllib.request.Request(
            f'{base}/internal/model-media/voice-convert',
            data=json.dumps(payload).encode(),
            headers={
                'Content-Type': 'application/json',
                'X-Studio-Grant': os.environ['STUDIO_VIDEO_GRANT'],
            },
        )
        timeout = int(self.cfg.get('timeout_sec', 250))
        delays = tuple(float(x) for x in self.cfg.get('retry_delays', (1.5, 3.0)))
        for attempt in range(len(delays) + 1):
            try:
                with urllib.request.build_opener(_NoRedirect()).open(req, timeout=timeout) as res:
                    with artifact_path(out) as temp, temp.open('wb') as file:
                        limit = 25 * 1024 * 1024
                        while chunk := res.read(1024 * 1024):
                            limit -= len(chunk)
                            if limit < 0:
                                raise ValueError('远端音色转换产物过大')
                            file.write(chunk)
                return {'sec': round(time.monotonic() - started, 1)}
            except urllib.error.HTTPError as error:
                with error:
                    try:
                        message = json.loads(error.read(4096)).get('message', '')
                    except (ValueError, AttributeError):
                        message = ''
                    code = error.code
                if code in (429, 500, 502, 503, 504) and attempt < len(delays):
                    time.sleep(delays[attempt])
                    continue
                raise RuntimeError(f'远端音色转换失败（HTTP {code}）{message}') from None
            except OSError as error:
                if attempt < len(delays):
                    time.sleep(delays[attempt])
                    continue
                raise RuntimeError(
                    f'无法连接模型服务器或音色转换超时（{type(error).__name__}: {error}）'
                ) from None

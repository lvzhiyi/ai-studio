"""Call the Studio server for a queued media task, without provider credentials."""
import base64
import json
import os
import time
import urllib.error
import urllib.request

from .artifacts import artifact_path


def enabled(kind):
    return bool(os.environ.get(f'STUDIO_{kind.upper()}_GRANT'))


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


def _generate(kind, out, prompt, image=None, **options):
    payload = {'prompt': prompt, **options}
    if image is not None:
        if image.stat().st_size > 5 * 1024 * 1024:
            raise ValueError('远端模型参考图不能超过 5 MB')
        payload['image'] = base64.b64encode(image.read_bytes()).decode('ascii')
    base = os.environ.get('STUDIO_MEDIA_BASE', 'http://127.0.0.1:3000').rstrip('/')
    req = urllib.request.Request(f'{base}/internal/model-media/{kind}', data=json.dumps(payload).encode(), headers={
        'Content-Type': 'application/json', 'X-Studio-Grant': os.environ[f'STUDIO_{kind.upper()}_GRANT'],
    })
    try:
        with urllib.request.build_opener(_NoRedirect()).open(req, timeout=910 if kind == 'video' else 250) as res:
            with artifact_path(out) as temp, temp.open('wb') as file:
                limit = (96 if kind == 'video' else 25) * 1024 * 1024
                while chunk := res.read(1024 * 1024):
                    limit -= len(chunk)
                    if limit < 0:
                        raise ValueError('远端模型产物过大')
                    file.write(chunk)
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
        return describe('image') or 'GPT Image'

    def ping(self):
        return {}

    def free(self):
        pass

    def generate(self, prompt, out_path, seed=None, retries=1, ref_image=None):
        return _generate('image', out_path, prompt, ref_image)


class RemoteVideo:
    def __init__(self, cfg):
        self.fps = int(cfg.get('fps', 24))

    @property
    def label(self):
        return describe('video') or '已选远端视频模型'

    def check(self):
        return []

    def generate(self, image, prompt, frames, out, seed):
        started = time.monotonic()
        _generate('video', out, prompt, image, duration=(frames - 1) / self.fps, seed=seed)
        return {'sec': round(time.monotonic() - started, 1), 'peak_gb': None}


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

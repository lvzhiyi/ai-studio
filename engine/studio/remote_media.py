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
    profile = 'GPT Image'

    def ping(self):
        return {}

    def free(self):
        pass

    def generate(self, prompt, out_path, seed=None, retries=1, ref_image=None):
        return _generate('image', out_path, prompt, ref_image)


class RemoteVideo:
    def __init__(self, cfg):
        self.fps = int(cfg.get('fps', 24))

    def check(self):
        return []

    def generate(self, image, prompt, frames, out, seed):
        started = time.monotonic()
        _generate('video', out, prompt, image, duration=(frames - 1) / self.fps, seed=seed)
        return {'sec': round(time.monotonic() - started, 1), 'peak_gb': None}

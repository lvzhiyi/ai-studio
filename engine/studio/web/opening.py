"""A story's selected opening image is independent of rendered shot artifacts."""
import json
from pathlib import Path

from ..artifacts import artifact_path
from ..comfy import make_editor, make_image
from . import characters, projects


def folder(file):
    if not projects.AGENT_FILE.fullmatch(file):
        raise ValueError('无效的故事编号')
    return projects.OUTPUT / 'agent' / Path(file).stem / 'opening'


def settings(path):
    source = path / 'settings.json'
    return json.loads(source.read_text()) if source.exists() else {}


def save(path, data):
    path.mkdir(parents=True, exist_ok=True)
    with artifact_path(path / 'settings.json') as temp:
        temp.write_text(json.dumps(data, ensure_ascii=False))


def generate(cfg, file):
    path = folder(file)
    data = settings(path)
    ref = characters.folder(data['scope'], data['role']) / 'portrait.png' if data.get('role') else None
    editor = make_editor(cfg['comfy']) if ref and ref.is_file() else None
    style = data.get('filmingStyle')
    prompt = f"本期拍摄要求（仅参考画面风格，以本镜头为准）：{style}\n本镜头：{data['prompt']}" if style else data['prompt']
    with artifact_path(path / 'selected.png') as temp:
        if editor:
            editor.generate(prompt, temp, ref_image=ref)
        else:
            make_image(cfg['comfy']).generate(prompt, temp)

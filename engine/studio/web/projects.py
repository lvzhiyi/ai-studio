"""把分镜表和 output/<项目>/ 下散落的文件，整理成页面要的数据。

只读，不跑模型：网页打开一个项目时，所有图、片段、配音、质检分数都从这里一次拿到。
文件的 URL 带上修改时间（?v=），重画后浏览器不会显示缓存的旧图。
"""
from __future__ import annotations

import json
import csv
import re
import shlex
import shutil
import time
from pathlib import Path

from .. import storyboard as sbmod
from ..config import ROOT
from ..pipeline import project_dir
from ..artifacts import artifact_path

SB_DIR = ROOT / "storyboards"
SCRIPT_DIR = ROOT / "screenplays"
OUTPUT = ROOT / "output"
_SAFE = re.compile(r"^[\w\-\u4e00-\u9fff.]+$")
AGENT_FILE = re.compile(r"agent-run-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json")


class NotFound(Exception):
    pass


def safe_name(name: str, suffix: str = ".json") -> str:
    """文件名只允许字母数字、中文、- _ .，防止 ../ 之类的路径穿越。"""
    name = name.strip()
    if not name.endswith(suffix):
        name += suffix
    if not _SAFE.match(name) or name.startswith("."):
        raise ValueError(f"文件名不合法：{name}（只能用字母、数字、中文、- _）")
    return name


def sb_path(file: str) -> Path:
    p = SB_DIR / safe_name(file)
    if not p.exists():
        raise NotFound(f"分镜表不存在：{file}")
    return p


def _legacy_dir(path: Path) -> Path:
    try:
        return project_dir(sbmod.load(path), path)
    except (ValueError, KeyError, TypeError):
        raw = _json(path, {})
        title = raw.get('title') if isinstance(raw, dict) else None
        return project_dir({'title': title if isinstance(title, str) else path.stem}, path)


def _check_legacy_directory(path: Path, out: Path) -> None:
    if out.parent != OUTPUT or out.name.casefold() in {'.', '..', 'agent'} or out.name.startswith('_'):
        raise ValueError('该旧项目的目录与系统目录重叠')
    for other in SB_DIR.glob('*.json'):
        if other == path or AGENT_FILE.fullmatch(other.name):
            continue
        other_dir = _legacy_dir(other)
        if other_dir == out or (other_dir.exists() and out.exists() and other_dir.samefile(out)):
            raise ValueError('两个旧项目共用素材目录，请先分离素材')


def delete_project(file: str) -> None:
    """Called under the queue's write lock; an Agent deletion can safely be retried."""
    name = safe_name(file)
    path = SB_DIR / name
    agent = AGENT_FILE.fullmatch(name) is not None
    if not path.exists() and not agent:
        raise NotFound("找不到该项目")
    if path.is_symlink():
        raise ValueError("不能从网页删除链接指向的项目")
    out = OUTPUT / 'agent' / path.stem if agent else _legacy_dir(path)
    if out.is_symlink() or out.parent.is_symlink() or not out.resolve().is_relative_to(OUTPUT.resolve()):
        raise ValueError("无法确认项目素材目录的归属")
    if out.exists() and not out.is_dir():
        raise ValueError("项目素材路径不是目录")
    if not agent:
        _check_legacy_directory(path, out)
    if out == OUTPUT:
        raise ValueError("无法确认项目素材目录的归属")

    history = OUTPUT / 'runs.csv'
    if history.exists():
        with history.open(encoding='utf-8', newline='') as source:
            reader = csv.DictReader(source)
            fields = reader.fieldnames
            rows = [row for row in reader if not _command_mentions(row.get('command', ''), name)]
        if fields:
            with artifact_path(history) as temp, temp.open('w', encoding='utf-8', newline='') as dest:
                writer = csv.DictWriter(dest, fieldnames=fields)
                writer.writeheader()
                writer.writerows(rows)
    if out.exists():
        shutil.rmtree(out)
    if not agent:
        (SCRIPT_DIR / f'{path.stem}.txt').unlink(missing_ok=True)
    (SB_DIR / f'.{name}.tmp').unlink(missing_ok=True)
    path.unlink(missing_ok=True)


def _command_mentions(command: str, file: str) -> bool:
    # The legacy CLI joined argv without quoting; the board may contain spaces in its absolute parent path.
    try:
        if any(arg in (f'storyboards/{file}', str(SB_DIR / file)) for arg in shlex.split(command)):
            return True
    except ValueError:
        pass
    return re.search(r'(?:^|\s)' + re.escape(str(SB_DIR / file)) + r'(?=\s|$)', command) is not None


def file_url(path: Path) -> str | None:
    """output/ 下的文件 → /files/... 的地址；不存在返回 None。"""
    if not path.exists():
        return None
    rel = path.resolve().relative_to(OUTPUT.resolve())
    return f"/files/{rel.as_posix()}?v={int(path.stat().st_mtime)}"


def _json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


# ------------------------------------------------------------------ 列表
def list_storyboards(files: set[str] | None = None) -> list[dict]:
    rows = []
    for p in sorted(SB_DIR.glob("*.json"), key=lambda x: -x.stat().st_mtime):
        if files is not None and p.name not in files:
            continue
        try:
            sb = sbmod.load(p)
            err = None
        except Exception as e:  # 格式有问题的也列出来，方便在页面上修
            sb, err = {"title": p.stem, "shots": [], "characters": {}}, str(e)
        out = project_dir(sb, p)
        names = [sbmod.shot_name(s) for s in sb["shots"]]
        cover = next((out / "images" / f"{n}.png" for n in names if (out / "images" / f"{n}.png").exists()), None)
        rows.append({
            "file": p.name, "title": sb["title"], "error": err,
            "shots": len(names), "characters": len(sb["characters"]),
            "updated": p.stat().st_mtime,
            "done": {
                "images": sum((out / "images" / f"{n}.png").exists() for n in names),
                "audio": sum((out / "audio" / f"{n}.wav").exists() for n in names if _has_line(sb, n)),
                "lines": sum(1 for n in names if _has_line(sb, n)),
                "clips": sum((out / "clips" / f"{n}.mp4").exists() for n in names),
                "preview": (out / "preview.mp4").exists(),
            },
            "cover": file_url(cover) if cover else None,
        })
    return rows


def _has_line(sb: dict, name: str) -> bool:
    return any(sbmod.shot_name(s) == name and s.get("line") for s in sb["shots"])


# ------------------------------------------------------------------ 分镜表读写
def read_storyboard(file: str) -> dict:
    p = sb_path(file)
    raw = json.loads(p.read_text(encoding="utf-8"))
    return {"file": p.name, "data": raw}


def write_storyboard(file: str, data: dict, create: bool = False, invalidate: bool = False) -> dict:
    """先写临时文件，用和命令行一样的 storyboard.load 校验，通过了再替换。"""
    name = safe_name(file)
    p = SB_DIR / name
    if create and p.exists():
        raise ValueError(f"已经有同名分镜表：{name}")
    if not create and not p.exists():
        raise NotFound(f"分镜表不存在：{name}")
    tmp = SB_DIR / f".{name}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        sbmod.load(tmp)
        if invalidate and p.exists() and _json(p, None) != data:
            old = _json(p, {})
            # Confirmed previews and changed library bindings must not reuse stale assets.
            out = _legacy_dir(p)
            if AGENT_FILE.fullmatch(name) or (out / 'preview.mp4').exists() or _uses_library(data) or _uses_library(old):
                if not AGENT_FILE.fullmatch(name):
                    _check_legacy_directory(p, out)
                _archive_generated(out)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    tmp.replace(p)
    return read_storyboard(name)


def replace_vlog_shot(file: str, shot: dict) -> dict:
    from uuid import uuid4

    number = shot.get('id') if isinstance(shot, dict) else None
    if not AGENT_FILE.fullmatch(file) or type(number) is not int or not 1 <= number <= 8:
        raise ValueError('无效的重拍镜头')
    data = read_storyboard(file)['data']
    shots = data['shots']
    if number > len(shots) or shots[number - 1]['id'] != number:
        raise ValueError('找不到该镜头')
    out = OUTPUT / 'agent' / Path(file).stem
    name = sbmod.shot_name(shots[number - 1])
    if not name.isdigit() or sbmod.shot_name(shot) != name:
        raise ValueError('片段素材编号不匹配')
    archive = out / '_history' / f'retake-{uuid4().hex}'
    parts = [Path(folder) / f'{name}.{ext}' for folder, ext in [('images', 'png'), ('audio', 'wav'), ('clips', 'mp4')]]
    parts.extend([Path('clips') / f'{name}.orig.wav', Path('preview.mp4'), Path('cover.png')])
    if out.resolve() != OUTPUT.resolve() / 'agent' / Path(file).stem or any((out / p).resolve() != out.resolve() / p for p in [*parts, Path('_history')]):
        raise ValueError('无法确认片段素材目录')
    moved = []
    try:
        for part in parts:
            if (out / part).is_file():
                (archive / part).parent.mkdir(parents=True, exist_ok=True)
                (out / part).replace(archive / part)
                moved.append(part)
        shots[number - 1] = shot
        return write_storyboard(file, data)
    except Exception:
        for part in reversed(moved):
            (archive / part).replace(out / part)
        raise


def _uses_library(data) -> bool:
    chars = data.get('characters') if isinstance(data, dict) else None
    if isinstance(chars, dict) and any(isinstance(c, dict) and c.get('library_id') for c in chars.values()):
        return True
    shots = data.get('shots') if isinstance(data, dict) else None
    return isinstance(shots, list) and any(isinstance(s, dict) and (s.get('scene_id') or s.get('voice_id')) for s in shots)


def update_vlog_packaging(file: str, pack: dict) -> dict:
    from .. import packaging as packmod

    if not AGENT_FILE.fullmatch(file):
        raise ValueError('无效的 Vlog 分镜')
    data = read_storyboard(file)['data']
    data['packaging'] = packmod.normalize_packaging(pack, fallback_title=str(data.get('title', '')))
    return write_storyboard(file, data)


def save_vlog_variant(file: str, variant: dict) -> dict:
    from .. import packaging as packmod

    if not AGENT_FILE.fullmatch(file) or not isinstance(variant, dict):
        raise ValueError('无效的 Vlog 派生版本配置')
    lang = variant.get('language')
    if lang not in ('zh', 'en'):
        raise ValueError('派生版本语言仅支持 zh 或 en')
    data = read_storyboard(file)['data']
    lines = variant.get('lines')
    if not isinstance(lines, list) or len(lines) != len(data.get('shots') or []):
        raise ValueError('派生版本台词数量与分镜不一致')
    topic = str(variant.get('topic') or data.get('title', '')).strip()[:120]
    clean = {
        'language': lang,
        'topic': topic,
        'lines': [str(item or '').strip()[:300] for item in lines],
        'voice': str(variant.get('voice') or '').strip()[:80],
        'packaging': packmod.normalize_packaging(variant.get('packaging'), fallback_title=topic),
    }
    target = OUTPUT / 'agent' / Path(file).stem / 'variants' / lang / 'variant.json'
    target.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(target) as temp:
        temp.write_text(json.dumps(clean, ensure_ascii=False, indent=2), encoding='utf-8')
    return clean


def _archive_generated(out: Path) -> None:
    from uuid import uuid4

    parts = out.relative_to(OUTPUT).parts
    internal = parts and (parts[0].startswith('_') or (parts[0].casefold() == 'agent' and len(parts) != 2))
    if internal or out.is_symlink() or (out / '_history').is_symlink() or not out.resolve().is_relative_to(OUTPUT.resolve()) or out.resolve() == OUTPUT.resolve():
        raise ValueError('无法确认旧素材目录')
    archive = out / '_history' / f'edit-{uuid4().hex}'
    files = ('images', 'audio', 'clips', 'cast', 'preview.mp4', 'subtitles.srt', 'timeline.json', 'qa.json', 'qa_report.md', 'i2v.json')
    for name in files:
        source = out / name
        if source.exists():
            archive.mkdir(parents=True, exist_ok=True)
            source.replace(archive / name)


def new_storyboard(file: str, title: str) -> dict:
    data = {
        "title": title or Path(file).stem,
        "defaults": {"voice": "Vivian"},
        "characters": {},
        "shots": [{"id": 1, "image": "Cinematic vertical film still of ...", "motion": "", "line": ""}],
    }
    return write_storyboard(file, data, create=True)


# ------------------------------------------------------------------ 项目详情
def project(file: str) -> dict:
    p = sb_path(file)
    sb = sbmod.load(p)
    out = project_dir(sb, p)
    qa = _json(out / "qa.json", {})
    vids = _i2v_results(out)
    timeline = {t["name"]: t for t in _json(out / "timeline.json", [])}

    shots = []
    for s in sb["shots"]:
        n = sbmod.shot_name(s)
        cands = sorted((out / "images" / "_candidates").glob(f"{n}_*.png"))
        q = qa.get(n) or {}
        final = q.get("final")
        attempts = q.get("attempts", [])
        chosen = next((a for a in attempts if Path(a.get("image", "")).name == final), attempts[-1] if attempts else None)
        shots.append({
            "name": n, "id": s["id"],
            "image_prompt": s["image"], "motion": s.get("motion", ""), "line": s.get("line", ""),
            "voice": s.get("voice"), "emotion": s.get("emotion"), "characters": s["characters"],
            "image": file_url(out / "images" / f"{n}.png"),
            "candidates": [{"name": c.name, "url": file_url(c)} for c in cands],
            "clip": file_url(out / "clips" / f"{n}.mp4"),
            "audio": file_url(out / "audio" / f"{n}.wav"),
            "timeline": timeline.get(n),
            "qa": _qa_view(chosen, len(attempts)) if chosen else None,
            "i2v": vids.get(n),
        })

    cast = []
    from ..samples import reference_images
    for cid, c in sb["characters"].items():
        refs = reference_images(sb, out, cid)
        cast.append({"id": cid, "name": c.get("name", cid), "look": c["look"],
                     "images": [{"label": _cast_label(r.stem, cid), "url": file_url(r)} for r in refs]})

    return {
        "file": p.name, "title": sb["title"], "dir": str(out.relative_to(ROOT)),
        "shots": shots, "cast": cast,
        "preview": file_url(out / "preview.mp4"),
        "subtitles": (f"/api/projects/{p.name}/subtitles.vtt" if (out / "subtitles.srt").exists() else None),
        "qa_report": (out / "qa_report.md").read_text(encoding="utf-8") if (out / "qa_report.md").exists() else None,
        "runs": runs(out),
    }


def _i2v_results(out: Path) -> dict:
    """视频片段的质检结果：优先读 clips/i2v.json；旧片段没有这个文件，就从运行记录里找最近一次。"""
    data = _json(out / "clips" / "i2v.json", {})
    for d in sorted((out / "runs").glob("*"), reverse=True):
        for e in (_json(d / "metrics.json", {}) or {}).get("events", []):
            if e.get("kind") == "i2v" and e.get("shot") not in data:
                data[e["shot"]] = {k: v for k, v in e.items() if k not in ("kind", "t", "shot")}
    return data


def _cast_label(stem: str, cid: str) -> str:
    return {"left": "左侧脸", "right": "右侧脸"}.get(stem.removeprefix(cid).lstrip("_"), "正脸")


def _qa_view(a: dict, attempts: int) -> dict:
    v = a.get("vision") or {}
    return {
        "passed": a.get("passed"), "attempts": attempts, "mode": a.get("mode"),
        "face": a.get("face") or {}, "face_ref": a.get("face_ref") or {},
        "match_score": v.get("match_score"), "summary": v.get("summary"),
        "defects": v.get("defects") or [], "extreme_expression": v.get("extreme_expression"),
        "notes": a.get("notes") or [], "gen_sec": a.get("gen_sec"),
    }


def runs(out: Path, limit: int = 30) -> list[dict]:
    rows = []
    for d in sorted((out / "runs").glob("*"), reverse=True)[:limit]:
        m = _json(d / "metrics.json", None)
        if not m:
            continue
        rows.append({"id": d.name, "status": m["meta"].get("status"), "command": m["meta"].get("command"),
                     "started": m["meta"].get("started"), "git": m["meta"].get("git"),
                     "total_sec": m["summary"].get("total_sec"), "stage_sec": m["summary"].get("stage_sec", {})})
    return rows


def run_report(file: str, run_id: str) -> str:
    path = sb_path(file)
    out = project_dir(sbmod.load(path), path)
    if not re.match(r"^[\w\-]+$", run_id):
        raise NotFound(run_id)
    p = out / "runs" / run_id / "report.md"
    if not p.exists():
        raise NotFound(f"没有这次运行的报告：{run_id}")
    return p.read_text(encoding="utf-8")


def subtitles_vtt(file: str) -> str:
    """浏览器的 <track> 只认 WebVTT：SRT 的逗号毫秒改成点，加个文件头。"""
    path = sb_path(file)
    out = project_dir(sbmod.load(path), path)
    srt = (out / "subtitles.srt").read_text(encoding="utf-8")
    body = re.sub(r"(\d\d:\d\d:\d\d),(\d\d\d)", r"\1.\2", srt)
    return "WEBVTT\n\n" + body


# ------------------------------------------------------------------ 重做某个镜头
def archive(file: str, kind: str, shot: str) -> str | None:
    """把要重做的文件挪到 _history/<时间>/，而不是删除：重画不满意还能找回来。"""
    path = sb_path(file)
    sb = sbmod.load(path)
    out = project_dir(sb, path)
    names = {sbmod.shot_name(s) for s in sb["shots"]}
    if shot not in names:
        raise NotFound(f"没有镜头 {shot}")
    src = {"image": out / "images" / f"{shot}.png", "audio": out / "audio" / f"{shot}.wav"}[kind]
    if not src.exists():
        return None
    dst = src.parent / "_history" / time.strftime("%Y%m%d-%H%M%S") / src.name
    dst.parent.mkdir(parents=True, exist_ok=True)
    src.replace(dst)
    return str(dst.relative_to(ROOT))


# ------------------------------------------------------------------ 剧本
def list_scripts() -> list[dict]:
    SCRIPT_DIR.mkdir(exist_ok=True)
    return [{"file": p.name, "chars": len(p.read_text(encoding="utf-8")), "updated": p.stat().st_mtime,
             "storyboard": (SB_DIR / f"{p.stem}.json").exists()}
            for p in sorted(SCRIPT_DIR.glob("*.txt"), key=lambda x: -x.stat().st_mtime)]


def save_script(file: str, text: str) -> Path:
    SCRIPT_DIR.mkdir(exist_ok=True)
    p = SCRIPT_DIR / safe_name(file, ".txt")
    p.write_text(text, encoding="utf-8")
    return p


def read_script(file: str) -> str:
    p = SCRIPT_DIR / safe_name(file, ".txt")
    if not p.exists():
        raise NotFound(file)
    return p.read_text(encoding="utf-8")


# ------------------------------------------------------------------ 标注 / 校准
def label_data(file: str) -> dict:
    from ..label import collect_pairs, load_labels

    path = sb_path(file)
    sb = sbmod.load(path)
    out = project_dir(sb, path)
    pairs = collect_pairs(sb, out)
    labels = load_labels(out)
    stored = load_labels(out, raw=True)
    for p in pairs:
        p["a_url"] = file_url(ROOT / p["a"])
        p["b_url"] = file_url(ROOT / p["b"])
    return {"pairs": pairs, "labels": labels, "stale": len(stored) - len(labels)}


def save_label(file: str, key: str, value: str) -> None:
    from ..label import collect_pairs, save_label as _save

    path = sb_path(file)
    sb = sbmod.load(path)
    out = project_dir(sb, path)
    pair = next((p for p in collect_pairs(sb, out) if p["key"] == key), None)
    if not pair:
        raise NotFound("这对图不存在（可能已经重画）")
    _save(out, pair, value)


def calibrations() -> list[dict]:
    rows = []
    for md in sorted((OUTPUT / "_calibrate").rglob("calibration.md")):
        d = md.parent
        result = _json(d / "calibration.json", {})
        rows.append({
            "profile": d.name if d.name != "_calibrate" else "（旧版）",
            "report": md.read_text(encoding="utf-8"),
            "svg": file_url(d / "distribution.svg"),
            "updated": md.stat().st_mtime,
            "summary": {k: result.get(k) for k in ("verdict", "suggested", "separable", "same", "diff", "compare")},
        })
    return sorted(rows, key=lambda r: -r["updated"])


def history(project_title: str | None = None) -> list[dict]:
    from ..metrics import read_history
    return read_history(project_title)

"""实验室：免建项目的单次原子能力快测（图 / 视频 / 配音 / 质检），产物保存在 output/_quick/。"""
from __future__ import annotations

import base64
import json
import random
import re
import shutil
import time
from pathlib import Path
from uuid import uuid4

from . import i2v, remote_media, tts
from .artifacts import artifact_path
from .config import ROOT
from .web import assets as A
from .web import characters as C
from .web import projects as P

QUICK_DIR = ROOT / "output" / "_quick"
QA_DIR = QUICK_DIR / "qa"
SPEC_ROOT = ROOT / "tmp" / "lab-jobs"

QUICK_IMAGE_RE = re.compile(r"^\d{8}-\d{6}(?:-\d+)?\.png$")
QUICK_VIDEO_RE = re.compile(r"^\d{8}-\d{6}(?:-\d+)?\.mp4$")
QUICK_AUDIO_RE = re.compile(r"^\d{8}-\d{6}(?:-\d+)?\.wav$")
QA_REPORT_RE = re.compile(r"^\d{8}-\d{6}(?:-\d+)?\.json$")
QA_REPORT_ID_RE = re.compile(r"^\d{8}-\d{6}(?:-\d+)?$")
QUICK_MEDIA_RE = re.compile(r"^\d{8}-\d{6}(?:-\d+)?\.(png|mp4|wav)$")
SPEC_TOKEN_RE = re.compile(r"^[a-f0-9]{32}$")

_VALID_LANG_CODES = ("chinese", "english", "japanese", "korean")
_DEFAULT_QA_DESCRIPTION = (
    "General film frame quality inspection: verify overall visual coherence, "
    "natural human anatomy (faces, eyes, hands, fingers), and flag any distortion, "
    "extra limbs, garbled text, or visual artifacts."
)


def _qa_dir() -> Path:
    return QUICK_DIR / "qa"


def next_quick_path(ext: str, subdir: str | None = None) -> Path:
    """生成不撞名的 output/_quick/ 输出路径（同秒并发自动追加序号）。"""
    clean_ext = ext.lstrip(".")
    base = QUICK_DIR / subdir if subdir else QUICK_DIR
    base.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    candidate = base / f"{stamp}.{clean_ext}"
    if not candidate.exists():
        return candidate
    idx = 2
    while True:
        candidate = base / f"{stamp}-{idx}.{clean_ext}"
        if not candidate.exists():
            return candidate
        idx += 1


def _read_sidecar(media_path: Path) -> dict:
    sidecar = media_path.with_name(f"{media_path.name}.json")
    if not sidecar.is_file() or sidecar.is_symlink():
        return {}
    try:
        data = json.loads(sidecar.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_sidecar(media_path: Path, data: dict) -> None:
    sidecar = media_path.with_name(f"{media_path.name}.json")
    with artifact_path(sidecar) as temp:
        temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _file_url_or_none(path: Path) -> str | None:
    output_root = (QUICK_DIR.parent).resolve()
    try:
        rel = path.resolve().relative_to(output_root)
        return f"/files/{rel.as_posix()}"
    except ValueError:
        return None


def list_items() -> dict:
    """列出实验室 output/_quick/ 下的图、视频、配音与质检诊断报告（倒序）。"""
    images: list[str] = []
    videos: list[dict] = []
    audios: list[dict] = []
    qa_reports: list[dict] = []

    if QUICK_DIR.is_dir():
        images = sorted(
            (
                p.name
                for p in QUICK_DIR.glob("*.png")
                if not p.is_symlink() and p.is_file() and QUICK_IMAGE_RE.fullmatch(p.name)
            ),
            reverse=True,
        )
        for p in sorted(QUICK_DIR.glob("*.mp4"), key=lambda x: x.name, reverse=True):
            if p.is_symlink() or not p.is_file() or not QUICK_VIDEO_RE.fullmatch(p.name):
                continue
            meta = _read_sidecar(p)
            videos.append({
                "name": p.name,
                "url": f"/files/_quick/{p.name}",
                "created": meta.get("created") or p.stat().st_mtime,
                "prompt": meta.get("prompt", ""),
                "mode": meta.get("mode", ""),
                "duration": meta.get("duration"),
                "seed": meta.get("seed"),
                "source_label": meta.get("source_label", ""),
                "elapsed_sec": meta.get("elapsed_sec"),
            })
        for p in sorted(QUICK_DIR.glob("*.wav"), key=lambda x: x.name, reverse=True):
            if p.is_symlink() or not p.is_file() or not QUICK_AUDIO_RE.fullmatch(p.name):
                continue
            meta = _read_sidecar(p)
            dur = meta.get("duration")
            if dur is None:
                try:
                    dur = round(tts.duration(p), 2)
                except Exception:
                    dur = None
            audios.append({
                "name": p.name,
                "url": f"/files/_quick/{p.name}",
                "created": meta.get("created") or p.stat().st_mtime,
                "text": meta.get("text", ""),
                "mode": meta.get("mode", ""),
                "voice_label": meta.get("voice_label", ""),
                "instruct": meta.get("instruct", ""),
                "duration": dur,
                "elapsed_sec": meta.get("elapsed_sec"),
            })

    qa_dir = _qa_dir()
    if qa_dir.is_dir():
        for p in sorted(qa_dir.glob("*.json"), key=lambda x: x.name, reverse=True):
            if p.is_symlink() or not p.is_file() or not QA_REPORT_RE.fullmatch(p.name):
                continue
            try:
                report = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(report, dict):
                    qa_reports.append(report)
            except Exception:
                continue

    return {
        "directory": str(QUICK_DIR),
        "images": images,
        "videos": videos,
        "audios": audios,
        "qa_reports": qa_reports,
    }


def resolve_download(name: str) -> tuple[Path, str]:
    """校验实验室下载文件名并返回 (路径, MIME)。"""
    if not isinstance(name, str) or not QUICK_MEDIA_RE.fullmatch(name):
        raise P.NotFound("实验文件不存在")
    path = QUICK_DIR / name
    if path.is_symlink() or not path.is_file():
        raise P.NotFound("实验文件不存在")
    ext = path.suffix.lstrip(".").lower()
    mime = {"png": "image/png", "mp4": "video/mp4", "wav": "audio/wav"}[ext]
    return path, mime


def delete_item(kind: str, name: str) -> dict:
    """删除实验室产物（图片 / 视频 / 配音 / 质检报告）及其伴生文件。"""
    if kind not in ("image", "video", "audio", "qa"):
        raise ValueError("不支持的实验资源类型")

    if kind == "qa":
        valid = isinstance(name, str) and bool(QA_REPORT_ID_RE.fullmatch(name))
        qa_dir = _qa_dir()
        base_dir = qa_dir.resolve()
        target = qa_dir / f"{name}.json" if valid else qa_dir / "_invalid"
        sidecars = (
            [qa_dir / f"{name}-candidate.png", qa_dir / f"{name}-ref.png"]
            if valid
            else []
        )
        missing_msg = "诊断报告不存在"
    else:
        pattern = {
            "image": QUICK_IMAGE_RE,
            "video": QUICK_VIDEO_RE,
            "audio": QUICK_AUDIO_RE,
        }[kind]
        valid = isinstance(name, str) and bool(pattern.fullmatch(name))
        base_dir = QUICK_DIR.resolve()
        target = QUICK_DIR / name if valid else QUICK_DIR / "_invalid"
        sidecars = [QUICK_DIR / f"{name}.json"] if valid else []
        missing_msg = "实验文件不存在"

    if not valid or target.is_symlink() or not target.is_file() or target.resolve().parent != base_dir:
        raise P.NotFound(missing_msg)

    target.unlink()
    for extra in sidecars:
        if not extra.is_symlink() and extra.is_file() and extra.resolve().parent == base_dir:
            extra.unlink(missing_ok=True)

    return {"deleted": True, "kind": kind, "name": name}


def _decode_data_url(source: object) -> tuple[bytes, str]:
    if not isinstance(source, str) or len(source) > 4 * ((C.MAX_REFERENCE_BYTES + 2) // 3) + 32:
        raise ValueError("参考图不能超过 5 MB")
    header, _, encoded = source.partition(",")
    mime = next((m for m in C.REFERENCE_TYPES if header == f"data:{m};base64"), None)
    if not mime or not encoded:
        raise ValueError("请上传 PNG、JPEG 或 WebP 图片")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except Exception:
        raise ValueError("请上传 PNG、JPEG 或 WebP 图片") from None
    return raw, mime


def _resolve_quick_image(name: object) -> Path:
    if not isinstance(name, str) or not QUICK_IMAGE_RE.fullmatch(name):
        raise ValueError("无效的实验室图片文件名")
    path = QUICK_DIR / name
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"找不到实验室图片：{name}")
    return path


def _validate_text(value: object, *, label: str, max_len: int, required: bool = True) -> str:
    if value is None:
        if required:
            raise ValueError(f"请填写{label}")
        return ""
    if not isinstance(value, str) or "\0" in value:
        raise ValueError(f"{label}格式不正确")
    clean = value.strip()
    if required and not clean:
        raise ValueError(f"请填写{label}")
    if len(clean) > max_len:
        raise ValueError(f"{label}不能超过 {max_len} 字")
    return clean


def _validate_seed(value: object) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > 2_147_483_647:
        raise ValueError("seed 须为 0–2147483647 之间的整数")
    return value


def extract_spec_token(argv: list[str]) -> str | None:
    if "--lab-spec" not in argv:
        return None
    idx = argv.index("--lab-spec")
    token = argv[idx + 1] if idx + 1 < len(argv) else ""
    return token if SPEC_TOKEN_RE.fullmatch(token) else None


def cleanup_spec(token: str | None) -> None:
    if not token or not SPEC_TOKEN_RE.fullmatch(token):
        return
    shutil.rmtree(SPEC_ROOT / token, ignore_errors=True)


def _read_spec(token: str) -> dict:
    if not SPEC_TOKEN_RE.fullmatch(token):
        raise ValueError("无效的实验参数凭据")
    spec_file = SPEC_ROOT / token / "spec.json"
    if not spec_file.is_file():
        raise FileNotFoundError("实验任务参数已失效，请重新提交")
    return json.loads(spec_file.read_text(encoding="utf-8"))


def prepare_job(kind: str, options: dict) -> tuple[str, list[str], str, bool]:
    """校验 Web 端提交的实验室任务参数并落盘暂存，返回 (token, argv, title, has_inline_upload)。"""
    o = options if isinstance(options, dict) else {}
    token = uuid4().hex
    spec_dir = SPEC_ROOT / token
    has_inline_upload = False
    try:
        if kind == "video":
            prompt = _validate_text(o.get("prompt"), label="视频描述", max_len=4000, required=True)
            raw_dur = o.get("duration", 5)
            if isinstance(raw_dur, bool) or not isinstance(raw_dur, (int, float)) or not 2 <= float(raw_dur) <= 15:
                raise ValueError("视频时长需在 2–15 秒之间")
            duration = round(float(raw_dur), 2)
            seed = _validate_seed(o.get("seed"))
            character_reference = bool(o.get("character_reference", False))

            sources = [k for k in ("quick_image", "character_id", "reference") if o.get(k)]
            if len(sources) > 1:
                raise ValueError("只能选择一种画面来源")

            image_path: str | None = None
            source_label = ""
            if o.get("quick_image"):
                src = _resolve_quick_image(o["quick_image"])
                image_path = str(src)
                source_label = f"实验室图片：{src.name}"
            elif o.get("character_id"):
                cid = o["character_id"]
                role = C.profile("local", cid)
                view = o.get("portrait_view") or "half"
                if not isinstance(view, str) or view not in C.PORTRAIT_VIEWS:
                    raise ValueError("无效的定妆照角度")
                view_label, fname, _ = C.PORTRAIT_VIEWS[view]
                src = C.folder("local", cid) / fname
                if src.is_symlink() or not src.is_file():
                    raise ValueError(f"角色「{role['name']}」还没有{view_label}定妆照")
                image_path = str(src)
                source_label = f"角色：{role['name']}（{view_label}）"
            elif o.get("reference"):
                raw, mime = _decode_data_url(o["reference"])
                ref_path = spec_dir / "ref.png"
                C.save_reference(ref_path, raw, mime)
                has_inline_upload = True
                image_path = str(ref_path)
                source_label = "本地上传参考图"

            if character_reference and not image_path:
                raise ValueError("角色参考生视频需要先选择或上传一张人物参考图")

            spec = {
                "kind": "video",
                "prompt": prompt,
                "duration": duration,
                "seed": seed,
                "character_reference": character_reference,
                "image_path": image_path,
                "source_label": source_label,
            }
            spec_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
            (spec_dir / "spec.json").write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")
            if not image_path:
                title = "实验室 · 试一段视频（文生视频）"
            elif character_reference:
                title = "实验室 · 试一段视频（角色参考）"
            else:
                title = "实验室 · 试一段视频（图生视频）"
            return token, ["video", "--lab-spec", token], title, has_inline_upload

        if kind == "tts":
            text = _validate_text(o.get("text"), label="配音台词", max_len=1000, required=True)
            mode = o.get("mode") or "builtin"
            if mode not in ("builtin", "asset", "design"):
                raise ValueError("无效的配音模式")
            lang_code = o.get("lang_code") or "chinese"
            if lang_code not in _VALID_LANG_CODES:
                raise ValueError("不支持的配音语种")
            instruct = _validate_text(o.get("instruct"), label="语气提示词", max_len=300, required=False)

            spec: dict = {
                "kind": "tts",
                "text": text,
                "mode": mode,
                "lang_code": lang_code,
                "instruct": instruct,
            }
            if mode == "builtin":
                voice = o.get("voice") or "Vivian"
                if not isinstance(voice, str) or voice not in tts.BUILTIN_VOICE_IDS:
                    raise ValueError("无效的内置音色")
                item = next(v for v in tts.BUILTIN_VOICES if v["id"] == voice)
                spec["voice"] = voice
                spec["voice_label"] = f"内置 · {voice}（{item['label']}）"
            elif mode == "asset":
                vid = o.get("voice_asset_id")
                asset = A.profile("local", "voices", vid)
                if (A.folder("local", "voices", vid) / ".removed").exists():
                    raise ValueError("该音色资产已从资产库移除")
                A.voice_snapshot("local", vid)  # 提前校验 clone 参考音频与参考文本是否完备
                spec["voice_asset_id"] = vid
                spec["voice_label"] = f"资产库 · {asset['name']}"
            else:
                design_prompt = _validate_text(o.get("design_prompt"), label="音色描述", max_len=600, required=True)
                spec["design_prompt"] = design_prompt
                spec["voice_label"] = "文本捏音色"

            spec_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
            (spec_dir / "spec.json").write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")
            return token, ["tts", "--lab-spec", token], "实验室 · 试一段配音", False

        if kind == "qa-check":
            has_cq = bool(o.get("candidate_quick"))
            has_cu = bool(o.get("candidate_upload"))
            if has_cq == has_cu:
                raise ValueError("请选择或上传一张待测图片")

            spec: dict = {"kind": "qa-check"}
            if has_cq:
                src = _resolve_quick_image(o["candidate_quick"])
                spec["candidate_path"] = str(src)
                spec["candidate_label"] = f"实验室图片：{src.name}"
                spec["candidate_is_upload"] = False
            else:
                raw, mime = _decode_data_url(o["candidate_upload"])
                c_path = spec_dir / "candidate.png"
                C.save_reference(c_path, raw, mime)
                has_inline_upload = True
                spec["candidate_path"] = str(c_path)
                spec["candidate_label"] = "本地上传待测图"
                spec["candidate_is_upload"] = True

            ref_sources = [k for k in ("character_id", "reference_quick", "reference_upload") if o.get(k)]
            if len(ref_sources) > 1:
                raise ValueError("只能选择一种人脸基准来源")
            if o.get("character_id"):
                cid = o["character_id"]
                role = C.profile("local", cid)
                role_dir = C.folder("local", cid)
                portraits = [
                    (label, str(role_dir / fname))
                    for _, (label, fname, _) in C.PORTRAIT_VIEWS.items()
                    if (role_dir / fname).is_file() and not (role_dir / fname).is_symlink()
                ]
                if not portraits:
                    raise ValueError("所选角色还没有定妆照，请先在资产库生成或上传")
                spec["ref_type"] = "character"
                spec["character_id"] = cid
                spec["character_name"] = role["name"]
                spec["subject_type"] = role.get("subject_type", "human")
                spec["character_portraits"] = portraits
            elif o.get("reference_quick"):
                src = _resolve_quick_image(o["reference_quick"])
                spec["ref_type"] = "image"
                spec["ref_path"] = str(src)
                spec["ref_label"] = f"实验室图片：{src.name}"
                spec["ref_is_upload"] = False
            elif o.get("reference_upload"):
                raw, mime = _decode_data_url(o["reference_upload"])
                r_path = spec_dir / "reference.png"
                C.save_reference(r_path, raw, mime)
                has_inline_upload = True
                spec["ref_type"] = "image"
                spec["ref_path"] = str(r_path)
                spec["ref_label"] = "本地上传基准图"
                spec["ref_is_upload"] = True
            else:
                spec["ref_type"] = "none"

            with_vision = bool(o.get("with_vision", False))
            description = _validate_text(o.get("description"), label="期望画面描述", max_len=4000, required=False)
            spec["with_vision"] = with_vision
            spec["description"] = description

            spec_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
            (spec_dir / "spec.json").write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")
            argv = ["qa-check", "--lab-spec", token, *(["--with-vision"] if with_vision else [])]
            title = "实验室 · 质检诊断（人脸 + 看图）" if with_vision else "实验室 · 质检诊断（人脸检测）"
            return token, argv, title, has_inline_upload

        raise ValueError(f"未知实验任务类型：{kind}")
    except Exception:
        cleanup_spec(token)
        raise


def run_video(
    cfg: dict,
    *,
    prompt: str,
    image: Path | None = None,
    duration: float = 5.0,
    seed: int | None = None,
    character_reference: bool = False,
    source_label: str = "",
) -> Path:
    """生成一条快测视频到 output/_quick/ 并写入同名 .json 元数据。"""
    icfg = cfg.get("i2v", {})
    engine = i2v.make_engine(icfg)
    problems = engine.check()
    if problems:
        raise i2v.I2VError("；".join(problems))

    if character_reference:
        if not image:
            raise ValueError("角色参考生视频需要提供参考图")
        if not isinstance(engine, remote_media.RemoteVideo) or not remote_media.supports_reference("video"):
            raise ValueError("当前视频模型不支持角色参考生视频（仅远端 MiniMax H3 系列支持），请改用首帧图生视频或纯文生视频")
        if "@Image1" not in prompt:
            prompt = f"@Image1 为出镜人物定妆照参考，严格保持面部特征、发型与外貌一致。\n{prompt}"

    is_remote = isinstance(engine, remote_media.RemoteVideo)
    fps = int(icfg.get("fps", 24))
    req_frames = max(2, int(round(duration * fps)) + 1)
    frames = req_frames if is_remote else i2v.frames_for(duration, fps, max(int(icfg.get("max_frames", 121)), req_frames))
    actual_seed = seed if seed is not None else (None if is_remote else random.randint(1, 2_147_483_647))

    out = next_quick_path("mp4")
    t0 = time.time()
    with artifact_path(out) as temp:
        if is_remote:
            res = engine.generate(image, prompt, frames, temp, seed=actual_seed, character_reference=character_reference)
        else:
            res = engine.generate(image, prompt, frames, temp, seed=actual_seed)

    elapsed = round(float(res.get("sec") if isinstance(res, dict) and res.get("sec") is not None else (time.time() - t0)), 1)
    mode = "ref" if character_reference else ("i2v" if image else "t2v")
    _write_sidecar(out, {
        "name": out.name,
        "prompt": prompt,
        "mode": mode,
        "duration": duration,
        "seed": actual_seed,
        "source_label": source_label,
        "elapsed_sec": elapsed,
        "created": time.time(),
    })
    print(f"✅ {out}（用时 {elapsed:.0f}s）", flush=True)
    return out


def run_tts(
    cfg: dict,
    *,
    text: str,
    mode: str = "builtin",
    voice: str = "Vivian",
    instruct: str = "",
    lang_code: str = "chinese",
    voice_asset_id: str | None = None,
    design_prompt: str = "",
    voice_label: str = "",
) -> Path:
    """合成一条快测配音 WAV 到 output/_quick/ 并写入时长与元数据。"""
    engine = tts.Voice(cfg.get("tts", {}))
    out = next_quick_path("wav")
    t0 = time.time()

    with artifact_path(out) as temp:
        if mode == "asset":
            if not voice_asset_id:
                raise ValueError("请选择资产库音色")
            snap = A.voice_snapshot("local", voice_asset_id)
            if snap["mode"] == "clone":
                engine.say(text, temp, lang_code=lang_code, ref_audio=snap["ref_path"], ref_text=snap["ref_text"])
            else:
                engine.say(
                    text,
                    temp,
                    voice=snap["voice"],
                    instruct=(instruct or snap["emotion"] or None),
                    lang_code=lang_code,
                )
            resolved_label = voice_label or f"资产库 · {snap['voice']}"
        elif mode == "design":
            engine.design(text, temp, instruct=design_prompt, lang_code=lang_code)
            resolved_label = voice_label or "文本捏音色"
        else:
            engine.say(text, temp, voice=voice, instruct=(instruct or None), lang_code=lang_code)
            resolved_label = voice_label or f"内置 · {voice}"

    elapsed = round(time.time() - t0, 1)
    dur = round(tts.duration(out), 2)
    _write_sidecar(out, {
        "name": out.name,
        "text": text,
        "mode": mode,
        "voice_label": resolved_label,
        "instruct": instruct if mode != "design" else design_prompt,
        "lang_code": lang_code,
        "duration": dur,
        "elapsed_sec": elapsed,
        "created": time.time(),
    })
    print(f"✅ {out}（时长 {dur:.2f}s，用时 {elapsed:.1f}s）", flush=True)
    return out


def _persist_qa_snapshot(src: Path, dest: Path) -> str:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with artifact_path(dest) as temp:
        shutil.copyfile(src, temp)
    return _file_url_or_none(dest) or ""


def run_qa_check(
    cfg: dict,
    *,
    candidate: Path,
    candidate_label: str = "",
    candidate_is_upload: bool = False,
    ref_type: str = "none",
    character_id: str | None = None,
    character_name: str = "",
    subject_type: str = "human",
    character_portraits: list[tuple[str, str]] | None = None,
    ref_image: Path | None = None,
    ref_label: str = "",
    ref_is_upload: bool = False,
    with_vision: bool = False,
    description: str = "",
) -> Path:
    """执行单图人脸一致性检测 + 可选看图模型质检，并将报告存入 output/_quick/qa/。"""
    from .face import FaceMatcher

    out_json = next_quick_path("json", subdir="qa")
    stamp = out_json.stem
    qa_dir = out_json.parent
    thr = float(cfg.get("qa", {}).get("face_threshold", 0.40))

    candidate_url = None if candidate_is_upload else _file_url_or_none(candidate)
    if not candidate_url:
        candidate_url = _persist_qa_snapshot(candidate, qa_dir / f"{stamp}-candidate.png")

    final_ref_label = ref_label
    ref_url: str | None = None
    ref_feats: list[tuple[str, object]] = []
    non_human_refs: list[tuple[str, Path]] = []
    reference_error: str | None = None

    matcher = FaceMatcher()
    found = matcher.features(candidate)

    if ref_type == "character":
        portraits = [(lbl, Path(p)) for lbl, p in (character_portraits or []) if Path(p).is_file()]
        final_ref_label = f"角色：{character_name or character_id}"
        if portraits:
            ref_url = _file_url_or_none(portraits[0][1]) or _persist_qa_snapshot(portraits[0][1], qa_dir / f"{stamp}-ref.png")
        if subject_type == "human":
            for lbl, p in portraits:
                feats = matcher.features(p)
                if feats:
                    ref_feats.append((lbl, feats[0]["feature"]))
            if not ref_feats:
                reference_error = "所选角色的定妆照中未检测到人脸"
        else:
            if portraits:
                non_human_refs.append((character_name or "subject", portraits[0][1]))
            reference_error = "非人物角色跳过 SFace 人脸比对，已转由看图模型检查主体一致性" if with_vision else "非人物角色不支持人脸相似度比对（可开启看图模型质检）"
    elif ref_type == "image" and ref_image is not None:
        ref_url = None if ref_is_upload else _file_url_or_none(ref_image)
        if not ref_url:
            ref_url = _persist_qa_snapshot(ref_image, qa_dir / f"{stamp}-ref.png")
        feats = matcher.features(ref_image)
        if feats:
            ref_feats.append((final_ref_label or "基准图", feats[0]["feature"]))
        else:
            reference_error = "基准图中未检测到人脸"

    faces_out: list[dict] = []
    best_similarity: float | None = None
    best_ref_label: str | None = None
    for idx, f in enumerate(found, 1):
        sim: float | None = None
        matched_lbl: str | None = None
        for r_lbl, r_feat in ref_feats:
            score = matcher.similarity(r_feat, f["feature"])
            if sim is None or score > sim:
                sim = score
                matched_lbl = r_lbl
        rounded_sim = round(sim, 3) if sim is not None else None
        if rounded_sim is not None and (best_similarity is None or rounded_sim > best_similarity):
            best_similarity = rounded_sim
            best_ref_label = matched_lbl
        faces_out.append({
            "index": idx,
            "box": f["box"],
            "det_score": round(f["det_score"], 3),
            "face_h": f["face_h"],
            "yaw": f["yaw"],
            "similarity": rounded_sim,
            "best_ref_label": matched_lbl,
        })

    vision_result: dict | None = None
    vision_error: str | None = None
    if with_vision:
        from . import llm, vision
        llm_cfg = cfg["lmstudio"]
        if not llm.available(llm_cfg, vision=True):
            vision_error = "当前文字/看图模型不支持图片输入或未配置，已跳过看图质检"
        else:
            try:
                vision_result = vision.review(
                    candidate,
                    description or _DEFAULT_QA_DESCRIPTION,
                    llm_cfg,
                    model=cfg.get("qa", {}).get("vision_model"),
                    ref_images=non_human_refs or None,
                )
            except Exception as e:
                vision_error = f"看图质检失败：{e}"

    report = {
        "id": stamp,
        "created": time.time(),
        "candidate_label": candidate_label or candidate.name,
        "candidate_url": candidate_url,
        "ref_type": ref_type,
        "ref_label": final_ref_label,
        "ref_url": ref_url,
        "reference_error": reference_error,
        "threshold": thr,
        "faces_found": len(faces_out),
        "faces": faces_out,
        "best_similarity": best_similarity,
        "best_ref_label": best_ref_label,
        "vision": vision_result,
        "vision_error": vision_error,
        "description": description,
    }
    with artifact_path(out_json) as temp:
        temp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    sim_summary = f"最高相似度 {best_similarity:.2f}（阈值 {thr}）" if best_similarity is not None else "未比对相似度"
    vis_summary = f" · 看图 {vision_result['match_score']}/5" if vision_result else ""
    print(f"质检诊断：检出 {len(faces_out)} 张人脸 · {sim_summary}{vis_summary}", flush=True)
    print(f"✅ {out_json}", flush=True)
    return out_json


def run_video_from_spec(cfg: dict, token: str) -> Path:
    spec = _read_spec(token)
    img = Path(spec["image_path"]) if spec.get("image_path") else None
    return run_video(
        cfg,
        prompt=spec["prompt"],
        image=img,
        duration=float(spec.get("duration", 5.0)),
        seed=spec.get("seed"),
        character_reference=bool(spec.get("character_reference", False)),
        source_label=spec.get("source_label", ""),
    )


def run_tts_from_spec(cfg: dict, token: str) -> Path:
    spec = _read_spec(token)
    return run_tts(
        cfg,
        text=spec["text"],
        mode=spec.get("mode", "builtin"),
        voice=spec.get("voice", "Vivian"),
        instruct=spec.get("instruct", ""),
        lang_code=spec.get("lang_code", "chinese"),
        voice_asset_id=spec.get("voice_asset_id"),
        design_prompt=spec.get("design_prompt", ""),
        voice_label=spec.get("voice_label", ""),
    )


def run_qa_check_from_spec(cfg: dict, token: str) -> Path:
    spec = _read_spec(token)
    ref_img = Path(spec["ref_path"]) if spec.get("ref_path") else None
    return run_qa_check(
        cfg,
        candidate=Path(spec["candidate_path"]),
        candidate_label=spec.get("candidate_label", ""),
        candidate_is_upload=bool(spec.get("candidate_is_upload", False)),
        ref_type=spec.get("ref_type", "none"),
        character_id=spec.get("character_id"),
        character_name=spec.get("character_name", ""),
        subject_type=spec.get("subject_type", "human"),
        character_portraits=spec.get("character_portraits"),
        ref_image=ref_img,
        ref_label=spec.get("ref_label", ""),
        ref_is_upload=bool(spec.get("ref_is_upload", False)),
        with_vision=bool(spec.get("with_vision", False)),
        description=spec.get("description", ""),
    )

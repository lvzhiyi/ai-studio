"""流水线：分镜表 → 出图 → 配音 →（图生视频）→ 字幕 → 预览视频。

每一步的产物都会落盘，再次运行时已有的文件会跳过（加 --force 重做）。
所以想重画某个镜头，删掉 output/<项目>/images/03.png 再运行一次即可。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path
from urllib.parse import urlsplit

from . import dialogue_check, packaging, remote_media, storyboard as sbmod
from . import subtitle, vc, video
from .artifacts import artifact_path
from .comfy import make_image
from .config import ROOT

STAGES = ("images", "audio", "i2v", "subtitle", "video")


def _slug(name: str) -> str:
    return re.sub(r"[\\/:*?\"<>|\s]+", "_", name).strip("_") or "project"


def _log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def project_dir(sb: dict, sb_path: Path) -> Path:
    # Agent 分镜按运行文件隔离产物；改显示标题不会改变目录。旧分镜仍按标题查找。
    if re.fullmatch(r"agent-run-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", sb_path.stem):
        return ROOT / "output" / "agent" / sb_path.stem
    return ROOT / "output" / _slug(sb["title"])


def run(sb_path: Path, cfg: dict, only: str | None = None, force: bool = False, command: str = "",
        shots: set[str] | None = None, vlog_shot: int | None = None, vlog_export: bool = False,
        vlog_variant: str | None = None) -> Path:
    from .metrics import Metrics

    sb = sbmod.load(sb_path)
    out = project_dir(sb, sb_path)
    (out / "images").mkdir(parents=True, exist_ok=True)
    (out / "audio").mkdir(parents=True, exist_ok=True)
    shutil.copy(sb_path, out / "storyboard.json")
    _log(f"项目「{sb['title']}」，共 {len(sb['shots'])} 个镜头 → {out}")
    m = Metrics(sb["title"], out, cfg, command=command)
    status, error = "ok", None
    try:
        if vlog_variant is not None:
            _vlog_variant(sb, out, cfg, m, vlog_variant)
        elif vlog_shot is not None or vlog_export:
            _vlog(sb, out, cfg, m, vlog_shot, force)
        else:
            _run(sb, out, cfg, only, force, m, shots)
    except BaseException as e:
        status, error = "failed", f"{type(e).__name__}: {e}"
        raise
    finally:
        run_dir = m.finish(status, error)
        _log(f"运行报告：{(run_dir / 'report.md').relative_to(ROOT)}（总耗时 {m.summary()['total_sec']:.0f}s）")
    _log(f"全部完成 ✅  打开文件夹：open \"{out}\"")
    return out


def _vlog(sb: dict, out: Path, cfg: dict, m, shot_id: int | None, redo: bool) -> None:
    """Render one beat with native audio, or assemble verified motion clips in storyboard order."""
    vcfg = {**cfg['video'], 'width': 720, 'height': 1280}
    icfg = cfg.get('i2v', {})
    fps = int(icfg.get('fps', 24))
    if shot_id is not None:
        shot_idx, shot = next(((idx, row) for idx, row in enumerate(sb['shots']) if row['id'] == shot_id), (None, None))
        if shot is None or shot_idx is None:
            raise ValueError('找不到该节拍')
        seconds = shot['duration']
        if not 1 <= seconds <= 60:
            raise ValueError('Vlog 片段时长应在 1–60 秒之间')
        # Only this explicit Vlog shot opts into a longer render, in LTX's 8k+1 frame units.
        import math
        icfg = {**icfg, 'max_frames': 8 * math.ceil((seconds * fps - 1) / 8) + 1}
        cfg = {**cfg, 'i2v': icfg}
        single = {**sb, 'shots': [shot], 'characters': {cid: sb['characters'][cid] for cid in shot['characters']}}
        cfg = {**cfg, 'qa': {**cfg.get('qa', {}), 'cast_angles': False}}
        opening = out / 'opening' / 'selected.png'
        explicit_no_image = (opening.parent / 'no-image').exists() and not opening.is_file()
        has_opening = (shot_idx == 0 and opening.is_file())
        prev_clip = out / 'clips' / f"{sbmod.shot_name(sb['shots'][shot_idx - 1])}.mp4" if shot_idx > 0 else None
        is_continue = (shot_idx > 0 and shot.get('transition') == 'continue' and prev_clip is not None and prev_clip.is_file())
        no_image = (
            not has_opening
            and not is_continue
            and (explicit_no_image or bool(shot.get('scene_asset_id')) or remote_media.supports_reference('video'))
        )
        if not no_image:
            with m.stage('images'):
                name = sbmod.shot_name(shot)
                target = out / 'images' / f'{name}.png'
                if has_opening:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with artifact_path(target) as temp:
                        shutil.copyfile(opening, temp)
                elif shot_idx > 0 and shot.get('transition') == 'continue':
                    prev_name = sbmod.shot_name(sb['shots'][shot_idx - 1])
                    if prev_clip is not None and prev_clip.is_file():
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with artifact_path(target) as temp:
                            video.extract_last_frame(prev_clip, temp)
                        _log(f'镜头 {name}：已提取第 {prev_name} 段尾帧作为首帧')
                    else:
                        _log(f'镜头 {name}：未找到第 {prev_name} 段视频，回退为常规出图')
                        _images(single, out, cfg, False, m, free_after=True)
                else:
                    _images(single, out, cfg, False, m, free_after=True)
        timeline = _timeline(single['shots'], out, vcfg)
        with m.stage('i2v'):
            if redo:
                from random import randint
                cfg = {**cfg, 'i2v': {**icfg, 'seed': randint(1, 2**31 - 1)}}
            _i2v(single, out, cfg, timeline, redo, m, None, strict=True, no_image=no_image)
        return

    timeline = _timeline(sb['shots'], out, vcfg)
    clips = [out / 'clips' / f"{row['name']}.mp4" for row in timeline]
    if not all(clip.is_file() for clip in clips):
        raise ValueError('所有节拍都生成后才能合成')
    import tempfile
    with m.stage("video"):
        _log('预览视频：合成 Vlog')
        i2v_meta_path = out / 'clips' / 'i2v.json'
        i2v_meta = json.loads(i2v_meta_path.read_text(encoding='utf-8')) if i2v_meta_path.is_file() else {}
        vc_ready = vc.make_engine(cfg) is not None
        i2v_dirty = False
        with tempfile.TemporaryDirectory(dir=out) as folder:
            temp = Path(folder)
            tracks = []
            multi = len(timeline) > 1
            for idx, (shot, row, clip) in enumerate(zip(sb['shots'], timeline, clips)):
                if (row.get('line') or '').strip() and vc_ready:
                    cur_vc = i2v_meta.get(row['name'], {}).get('voice_convert')
                    if not (isinstance(cur_vc, dict) and cur_vc.get('status') == 'ok'):
                        try:
                            vc_info = vc.unify_clip_voice(clip, shot, sb, cfg)
                        except Exception as e:
                            vc_info = {'status': 'failed', 'error': f'{type(e).__name__}: {str(e)[:120]}'}
                            _log(f"  ⚠ 镜头 {row['name']} 音色补转失败（已保留原声）：{vc_info['error']}")
                        else:
                            if vc_info.get('status') == 'ok':
                                _log(f"镜头 {row['name']}：已补完音色统一（{vc_info['voice']} · {vc_info['engine']}，{vc_info['sec']:.1f}s）")
                        i2v_meta.setdefault(row['name'], {})['voice_convert'] = vc_info
                        i2v_dirty = True
                tracks.append(video.make_clip_from_video(
                    clip, None, row['duration'], temp / clip.name, vcfg,
                    strict=True,
                    fade_in=0.08 if (multi and idx > 0) else 0.0,
                    fade_out=0.08 if (multi and idx < len(timeline) - 1) else 0.0,
                ))
                row['speech'] = row['duration'] if (row.get('line') or '').strip() else 0.0
            if i2v_dirty:
                with artifact_path(i2v_meta_path) as target_meta:
                    target_meta.write_text(json.dumps(i2v_meta, ensure_ascii=False, indent=2), encoding='utf-8')
            _subtitle(timeline, temp, cfg, language=sb.get('defaults', {}).get('language', 'zh'))
            lang = sb.get('defaults', {}).get('language', 'zh')
            srt = temp / 'subtitles.srt'
            if srt.exists():
                with artifact_path(out / 'subtitles.srt') as target_srt:
                    shutil.copyfile(srt, target_srt)
            base = temp / 'base.mp4'
            video.concat(tracks, None, base, language=lang)
            cues = subtitle.build_cues(
                [(t["start"], t["start"] + t["speech"], t["line"]) for t in timeline if t["line"] and t["speech"]],
                language=lang,
            )
            pack = packaging.normalize_packaging(sb.get('packaging'), fallback_title=sb.get('title', ''))
            final = temp / 'preview.mp4'
            total_duration = round(sum(row['duration'] for row in timeline), 3)
            packaging.apply_video_packaging(
                base,
                cues,
                final,
                pack,
                width=vcfg['width'],
                height=vcfg['height'],
                duration=total_duration,
                language=lang,
                srt=srt if srt.stat().st_size else None,
            )
            final.replace(out / 'preview.mp4')
            if pack['generate_cover']:
                packaging.generate_cover(out, sb, out / 'cover.png', pack, language=lang)
            else:
                (out / 'cover.png').unlink(missing_ok=True)


def _vlog_variant(sb: dict, out: Path, cfg: dict, m, variant_lang: str) -> None:
    """复用主版本视频片段，派生另一语种配音、硬字幕、BGM 与封面。"""
    from .tts import Voice, duration

    if variant_lang not in ('zh', 'en'):
        raise ValueError('仅支持派生 zh 或 en 版本')
    vdir = out / 'variants' / variant_lang
    vfile = vdir / 'variant.json'
    if not vfile.is_file():
        raise ValueError('缺少派生版本配置文件')
    variant = json.loads(vfile.read_text(encoding='utf-8'))
    lines = variant.get('lines')
    if not isinstance(lines, list) or len(lines) != len(sb['shots']):
        raise ValueError('派生版本台词数量与分镜不一致')

    vcfg = {**cfg['video'], 'width': 720, 'height': 1280}
    timeline = _timeline(sb['shots'], out, vcfg)
    clips = [out / 'clips' / f"{row['name']}.mp4" for row in timeline]
    if not all(clip.is_file() for clip in clips):
        raise ValueError('所有主片段都生成后才能派生多语版本')

    audio_dir = vdir / 'audio'
    audio_dir.mkdir(parents=True, exist_ok=True)
    voice = Voice(cfg['tts'])
    lang_code = 'english' if variant_lang == 'en' else 'chinese'
    default_voice = sb.get('defaults', {}).get('voice')
    variant_voice = variant.get('voice')
    voice_name = variant_voice or default_voice
    use_default_ref = not variant_voice or variant_voice == default_voice

    with m.stage('audio'):
        for shot, row, raw_line in zip(sb['shots'], timeline, lines):
            line = str(raw_line or '').strip()
            row['line'] = line
            wav = audio_dir / f"{row['name']}.wav"
            if line:
                ref_path, ref_text = (None, '')
                if shot.get('voice_ref') or use_default_ref:
                    ref_path, ref_text = _resolve_voice_ref(shot, sb)
                with artifact_path(wav) as temp_wav:
                    if ref_path is not None:
                        voice.say(line, temp_wav, ref_audio=ref_path, ref_text=ref_text, lang_code=lang_code)
                    else:
                        voice.say(line, temp_wav, voice=voice_name or shot.get('voice'),
                                  instruct=shot.get('emotion'), lang_code=lang_code)
            else:
                wav.unlink(missing_ok=True)

    import tempfile
    with m.stage("video"):
        _log(f'预览视频：派生 {variant_lang} 版本')
        with tempfile.TemporaryDirectory(dir=vdir) as folder:
            temp = Path(folder)
            tracks = []
            multi = len(timeline) > 1
            for idx, (row, clip) in enumerate(zip(timeline, clips)):
                wav = audio_dir / f"{row['name']}.wav"
                aud = wav if row['line'] and wav.is_file() else None
                speech = duration(aud) if aud else 0.0
                tracks.append(video.make_clip_from_video(
                    clip, aud, row['duration'], temp / clip.name, vcfg,
                    strict=True, speech=speech,
                    fade_in=0.08 if (multi and idx > 0) else 0.0,
                    fade_out=0.08 if (multi and idx < len(timeline) - 1) else 0.0,
                ))
                row['speech'] = min(speech, row['duration'])
            _subtitle(timeline, temp, cfg, language=variant_lang)
            srt = temp / 'subtitles.srt'
            if srt.exists():
                with artifact_path(vdir / 'subtitles.srt') as target_srt:
                    shutil.copyfile(srt, target_srt)
            base = temp / 'base.mp4'
            video.concat(tracks, None, base, language=variant_lang)
            cues = subtitle.build_cues(
                [(t['start'], t['start'] + t['speech'], t['line']) for t in timeline if t['line'] and t['speech']],
                language=variant_lang,
            )
            topic = str(variant.get('topic') or sb.get('title', ''))
            pack = packaging.normalize_packaging(variant.get('packaging') or sb.get('packaging'), fallback_title=topic)
            final = temp / 'preview.mp4'
            total_duration = round(sum(row['duration'] for row in timeline), 3)
            packaging.apply_video_packaging(
                base,
                cues,
                final,
                pack,
                width=vcfg['width'],
                height=vcfg['height'],
                duration=total_duration,
                language=variant_lang,
                srt=srt if srt.stat().st_size else None,
            )
            final.replace(vdir / 'preview.mp4')
            if pack['generate_cover']:
                packaging.generate_cover(out, {**sb, 'title': topic}, vdir / 'cover.png', pack, language=variant_lang)
            else:
                (vdir / 'cover.png').unlink(missing_ok=True)


def _run(sb: dict, out: Path, cfg: dict, only: str | None, force: bool, m, shots: set[str] | None = None) -> None:
    stages = [only] if only else list(STAGES)
    if not only and not cfg.get("i2v", {}).get("enabled", False):
        stages.remove("i2v")  # 图生视频较慢，默认不跑；--i2v 或 studio i2v 开启
    if "images" in stages:
        with m.stage("images"):
            _images(sb, out, cfg, force, m, free_after=len(stages) > 1)
    if "audio" in stages:
        with m.stage("audio"):
            _audio(sb, out, cfg, force, m)
    timeline = _timeline(sb["shots"], out, cfg["video"])  # 字幕和视频都要用
    (out / "timeline.json").write_text(json.dumps(timeline, ensure_ascii=False, indent=2), encoding="utf-8")
    if "i2v" in stages:
        with m.stage("i2v"):
            _i2v(sb, out, cfg, timeline, force, m, shots)
    if "subtitle" in stages:
        with m.stage("subtitle"):
            _subtitle(timeline, out, cfg)
    if "video" in stages:
        with m.stage("video"):
            _video(timeline, out, cfg)


def _images(sb: dict, out: Path, cfg: dict, force: bool, m, free_after: bool) -> None:
    """出图（带 AI 质检：不合格自动重画）。"""
    from .comfy import make_editor
    from .qa import produce_images

    if not force and all((out / "images" / f"{sbmod.shot_name(s)}.png").exists() for s in sb["shots"]):
        _log("出图：复用已完成的镜头")
        return

    comfy = make_image(cfg["comfy"])
    source = "本地" if urlsplit(comfy.url).hostname in {"localhost", "127.0.0.1", "::1"} else "远程"
    engine_label = comfy.profile if isinstance(comfy, remote_media.RemoteImage) else f'ComfyUI｜文生图工作流 {comfy.profile}'
    _log(f"出图引擎：{source} {engine_label}")
    comfy.ping()
    editor = make_editor(cfg["comfy"])
    _log("有角色的镜头：" + ("参考图编辑（照着定妆照画）" if editor else "文生图"))
    produce_images(sb, out, cfg, comfy, force=force, editor=editor, metrics=m)
    if free_after:
        _log("释放 ComfyUI 内存，给配音模型腾地方")
        comfy.free()


def _resolve_voice_ref(shot: dict, sb: dict) -> tuple[Path | None, str]:
    rel = (shot.get("voice_ref") or sb.get("defaults", {}).get("voice_ref") or "").strip()
    if not rel:
        return None, ""
    output_root = (ROOT / "output").resolve()
    ref_path = (ROOT / rel).resolve()
    if not ref_path.is_relative_to(output_root) or not ref_path.is_file():
        raise ValueError(f"找不到音色参考音频：{rel}")
    ref_text = (shot.get("voice_ref_text") or sb.get("defaults", {}).get("voice_ref_text") or "").strip()
    return ref_path, ref_text


def _audio(sb: dict, out: Path, cfg: dict, force: bool, m) -> None:
    from .tts import Voice

    voice = Voice(cfg["tts"])
    lang = sb.get("defaults", {}).get("language")
    lang_code = "english" if lang == "en" else ("chinese" if lang == "zh" else None)
    todo = [s for s in sb["shots"] if s.get("line") and
            (force or not (out / "audio" / f"{sbmod.shot_name(s)}.wav").exists())]
    _log(f"配音：{len(todo)} 句待生成")
    for i, s in enumerate(todo, 1):
        t0 = time.time()
        path = out / "audio" / f"{sbmod.shot_name(s)}.wav"
        ref_path, ref_text = _resolve_voice_ref(s, sb)
        with artifact_path(path) as temp:
            if ref_path is not None:
                voice.say(s["line"], temp, ref_audio=ref_path, ref_text=ref_text, lang_code=lang_code)
            elif lang_code:
                voice.say(s["line"], temp, voice=s.get("voice"), instruct=s.get("emotion"), lang_code=lang_code)
            else:
                voice.say(s["line"], temp, voice=s.get("voice"), instruct=s.get("emotion"))
        sec = time.time() - t0
        m.event("tts", shot=sbmod.shot_name(s), voice=s.get("voice") or "默认", chars=len(s["line"]),
                sec=round(sec, 2), audio_sec=round(_duration(path), 2))
        _log(f"  [{i}/{len(todo)}] 镜头 {sbmod.shot_name(s)}（{s.get('voice') or '默认'}）完成，用时 {sec:.0f}s")


def _release_memory(cfg: dict) -> None:
    """图生视频峰值要 13GB 左右：先让 ComfyUI、LM Studio 卸载模型，再清掉本进程的 MLX 缓存（配音模型）。"""
    import gc

    from .comfy import ComfyClient
    from .llm import unload_all

    for fn in (lambda: ComfyClient(cfg["comfy"]).free(), unload_all):
        try:
            fn()
        except Exception:
            pass
    gc.collect()
    try:
        import mlx.core as mx
        mx.clear_cache()
    except Exception:
        pass


_AMBIENT_SPLIT = re.compile(r"(?:^|[.\s])Ambient sound:\s*", re.IGNORECASE)
_CONTINUITY_SPLIT = re.compile(r"\.\s*Continuity:\s*.*$", re.DOTALL)
_NEG_CLAUSE = re.compile(r"(?:字幕|配乐|baked-in\s+text|baked-in\s+subtitles)", re.IGNORECASE)


def _clean_vlog_motion(raw_motion: str) -> tuple[str, str]:
    """拆分 motion 中的动作与环境音，并剥离元指令、记忆延续和易触发假字幕的否定句。"""
    text = _CONTINUITY_SPLIT.sub("", raw_motion or "").strip()
    ambient = ""
    match = _AMBIENT_SPLIT.search(text)
    if match:
        ambient = text[match.end():].strip().strip(" .。").strip()
        text = text[:match.start()].strip()

    text = text.replace("本期拍摄要求（以本段具体要求为准）：", "")
    kept_clauses: list[str] = []
    for part in re.split(r"(?<=[。！？!?\.])\s*|\n+", text):
        clause = part.strip()
        if not clause or _NEG_CLAUSE.search(clause):
            continue
        kept_clauses.append(clause)
    motion_text = re.sub(r"\s+", " ", " ".join(kept_clauses)).strip()
    motion_text = re.sub(r"([。！？!?])\s*\.+", r"\1", motion_text)
    motion_text = re.sub(r"\.{2,}", ".", motion_text).strip()
    return motion_text, ambient


def _estimate_speech_sec(line: str, lang: str) -> float:
    if lang == "en":
        return len(re.findall(r"[A-Za-z0-9']+", line)) / 2.4
    return len(re.findall(r"[\u4e00-\u9fffA-Za-z0-9]", line)) / 3.8


def _build_vlog_av_prompt(
    shot: dict,
    sb: dict,
    *,
    no_image: bool = False,
    duration: float | None = None,
) -> str:
    """为 Vlog 音画一体生成构造干净的动作、口型同步与留白提示词。"""
    # Studio submits the same final text used for copying and script exports.
    # Older standalone CLI storyboards have no submitted prompt.
    if prompt := os.environ.get('STUDIO_VLOG_SHOT_PROMPT'):
        return prompt
    from . import i2v

    lang = sb.get("defaults", {}).get("language", "zh")
    line = (shot.get("line") or "").strip()
    emotion = (shot.get("emotion") or "").strip()
    characters = sb.get("characters", {})
    char_ids = shot.get("characters") or []
    on_camera_human = any(
        characters.get(cid, {}).get("subject_type", "human") == "human"
        for cid in char_ids
    )

    motion_src = str(shot.get("motion") or "")
    for cid, char in characters.items():
        if isinstance(char, dict) and char.get("name"):
            motion_src = motion_src.replace(f"{{{cid}}}", str(char["name"]))
    motion_text, ambient = _clean_vlog_motion(motion_src)

    if no_image:
        base_scene = i2v.build_prompt({**shot, "motion": motion_text}, characters).strip()
        visual_line = base_scene
    elif lang == "en":
        visual_line = f"Continue naturally from the opening frame. {motion_text or 'Subtle natural movement with gentle handheld camera drift.'}"
    else:
        visual_line = f"基于首帧画面自然延续。{motion_text or '人物自然微动，轻微手持晃动。'}"

    speech_sec = _estimate_speech_sec(line, lang) if line else 0.0
    has_long_pause = bool(line and duration is not None and duration >= 6.0 and duration >= speech_sec + 2.5)

    if lang == "en":
        if line:
            tone = f" in a {emotion} tone" if emotion else ""
            if on_camera_human:
                if has_long_pause:
                    speech_line = (
                        f"The person in the frame performs the action quietly first, then looks toward the camera "
                        f"and speaks clearly with natural, synced lip movement{tone}, saying only this line in "
                        f'conversational English: "{line}". Before and after speaking, they keep their mouth closed '
                        f"with a natural expression and quiet pause."
                    )
                else:
                    speech_line = (
                        f"The person in the frame speaks clearly with natural, synced lip movement{tone}, "
                        f'saying only this line in conversational English: "{line}". '
                        f"After finishing the line, they pause naturally with mouth closed."
                    )
            elif has_long_pause:
                speech_line = (
                    f"The subject moves naturally with mouth closed. A first-person voiceover speaks at the right "
                    f'moment{tone} in conversational English, saying only: "{line}", leaving quiet ambient pauses '
                    f"before and after."
                )
            else:
                speech_line = (
                    f"The subject moves naturally with mouth closed. A first-person voiceover speaks{tone} in "
                    f'conversational English, saying only: "{line}".'
                )
            sound_line = f"Ambient sound: {ambient}." if ambient else "Clean natural voice and subtle room ambience."
        else:
            speech_line = "Quiet shot with no spoken words; keep mouth closed throughout."
            sound_line = f"Ambient sound: {ambient}." if ambient else "Natural ambient sound only."
        return "\n".join([visual_line, speech_line, sound_line])

    if line:
        tone = f"语气{emotion}，" if emotion else ""
        if on_camera_human:
            if has_long_pause:
                speech_line = (
                    f"画面中的人物先安静完成动作，在合适时机看向镜头，自然张嘴清晰说话，口型与发音精准同步，"
                    f'{tone}用自然口语中文只说这一句：“{line}”，开口前后均保持闭嘴与自然表情留白，不再继续说话。'
                )
            else:
                speech_line = (
                    f"画面中的人物自然张嘴清晰说话，口型与发音精准同步，{tone}用自然口语中文只说这一句：“{line}”，"
                    f"说完后保持自然表情停顿，不再继续说话。"
                )
        elif has_long_pause:
            speech_line = (
                f"画面主体自然完成动作，保持闭嘴。第一人称旁白在合适时机{tone}用自然口语中文只说这一句：“{line}”，"
                f"其余时间保持安静留白。"
            )
        else:
            speech_line = f"画面主体自然完成动作，保持闭嘴。第一人称旁白{tone}用自然口语中文只说这一句：“{line}”。"
        sound_line = f"现场环境音：{ambient}。" if ambient else "声音为干净自然的人声与现场室内底噪。"
    else:
        speech_line = "全程保持安静，人物闭嘴，无任何说话声。"
        sound_line = f"现场环境音：{ambient}。" if ambient else "仅保留自然现场环境音。"
    return "\n".join([visual_line, speech_line, sound_line])


def _i2v(sb: dict, out: Path, cfg: dict, timeline: list[dict], force: bool, m, shots: set[str] | None,
         *, strict: bool = False, no_image: bool = False) -> None:
    """每个镜头：图 + 动作描述 → 视频片段 clips/NN.mp4，长度按时间线（台词时长）定。"""
    from . import i2v
    from .samples import reference_images

    icfg = cfg.get("i2v", {})
    engine = i2v.make_engine(icfg)
    problems = engine.check()
    if problems:
        raise i2v.I2VError("；".join(problems))
    clips = out / "clips"
    clips.mkdir(parents=True, exist_ok=True)
    dur = {t["name"]: t["duration"] for t in timeline}
    fps, max_frames = int(icfg.get("fps", 24)), int(icfg.get("max_frames", 121))

    todo = []
    for s in sb["shots"]:
        name = sbmod.shot_name(s)
        if shots and name not in shots and str(s["id"]) not in shots:
            continue
        if not no_image and not (out / "images" / f"{name}.png").exists():
            if strict:
                raise ValueError(f'镜头 {name} 没有首帧图')
            _log(f"  镜头 {name} 还没有图片，跳过")
            continue
        clip = clips / f"{name}.mp4"
        if not force and clip.exists():
            if not strict:
                continue
            try:
                video.require_video_duration(clip, dur[name])
                continue
            except ValueError:
                _log(f'  镜头 {name} 的已有片段不可用，重新生成')
        todo.append(s)
    if remote_media.enabled("video"):
        mode = '文生视频' if no_image else '图生视频'
        _log(f"{mode}：{len(todo)} 个镜头待生成（远端 · {remote_media.describe('video') or '已选远端视频模型'}）")
    else:
        _log(f"图生视频：{len(todo)} 个镜头待生成（本地 · {icfg.get('model')}，{icfg.get('width', 448)}×{icfg.get('height', 768)}）")
    if not todo:
        return
    no_motion = [sbmod.shot_name(s) for s in todo if not s.get("motion")]
    if no_motion:
        _log(f"  提示：镜头 {'、'.join(no_motion)} 没写 motion（动作），只会轻微晃动")
    _release_memory(cfg)

    faces = None
    has_human = any(
        sb["characters"].get(cid, {}).get("subject_type", "human") == "human"
        for s in todo for cid in s["characters"]
    )
    if not no_image and icfg.get("face_check", True) and has_human:
        from .face import FaceMatcher
        faces = FaceMatcher()
    thr = float(cfg.get("qa", {}).get("face_threshold", 0.40))

    for i, s in enumerate(todo, 1):
        name = sbmod.shot_name(s)
        img, clip = out / "images" / f"{name}.png", clips / f"{name}.mp4"
        frames = i2v.frames_for(dur.get(name, 2.0), fps, max_frames)
        seed = int(icfg.get("seed") or s.get("seed") or 42)  # --seed 覆盖 > 镜头自己的 seed > 42
        if strict:
            prompt = dialogue_check.sanitize_video_prompt(
                _build_vlog_av_prompt(s, sb, no_image=no_image, duration=dur.get(name))
            )
        else:
            prompt = i2v.build_prompt(s, sb['characters'])
        role_ref = None
        scene_ref = None
        if strict and s.get('scene_asset_id'):
            from .web.assets import folder
            owner = remote_media.grant_meta('video').get('owner')
            if not isinstance(engine, remote_media.RemoteVideo) or not owner:
                raise ValueError('当前模型未接入场景参考图，请选 H3 或解除本段场景绑定。')
            scene_ref = folder(owner, 'scenes', s['scene_asset_id']) / 'image.png'
            if not scene_ref.is_file():
                raise ValueError('绑定的场景没有图片，请先在资产库上传或生成场景图。')
        if strict and (no_image or scene_ref) and s['characters']:
            cid = s['characters'][0]
            ref = sb['characters'][cid].get('ref')
            if not ref:
                raise ValueError('出镜角色没有绑定定妆照，请补充角色定妆照或设置开场画面。')
            owner = remote_media.grant_meta('video').get('owner')
            if not isinstance(engine, remote_media.RemoteVideo):
                raise ValueError('当前本地模型不能单独参考定妆照。请在开场画面中点击「生成首帧」，再生成视频。')
            match = re.fullmatch(r'output/_characters/(local|[a-f0-9]{64})/[a-f0-9]{32}/portrait\.png', ref)
            if not match or match[1] != owner or not (ROOT / ref).is_file():
                raise ValueError('没有找到本角色库的定妆照，请检查角色或生成开场首帧。')
            role_ref = ROOT / ref
        if strict and (scene_ref or role_ref) and '@Image1' not in prompt:
            lang = sb.get('defaults', {}).get('language', 'zh')
            if scene_ref and role_ref:
                ref_prefix = (
                    '@Image1 is the character portrait reference; strictly preserve facial features, hairstyle, and appearance. '
                    '@Image2 is the scene reference; preserve spatial layout, furnishings, materials, and lighting.'
                    if lang == 'en'
                    else '@Image1 为出镜人物定妆照参考，严格保持面部特征、发型与外貌一致；@Image2 为场景参考图，保持空间布局、陈设、材质与光线一致。'
                )
            elif scene_ref:
                ref_prefix = (
                    '@Image1 is the scene reference; preserve spatial layout, furnishings, materials, and lighting.'
                    if lang == 'en'
                    else '@Image1 为场景参考图，保持空间布局、陈设、材质与光线一致。'
                )
            else:
                ref_prefix = (
                    '@Image1 is the character portrait reference; strictly preserve facial features, hairstyle, and appearance.'
                    if lang == 'en'
                    else '@Image1 为出镜人物定妆照参考，严格保持面部特征、发型与外貌一致。'
                )
            prompt = f'{ref_prefix}\n{prompt}'
        # H3 target_audio_url replaces the soundtrack; it does not promise lip sync.
        with artifact_path(clip) as temp:
            if scene_ref:
                _log(f'镜头 {name}：使用绑定的场景参考图' + ('与角色定妆照' if role_ref else ''))
                r = engine.generate_scene(None if no_image else img, role_ref, scene_ref, prompt, frames, temp, seed)
            elif role_ref:
                _log(f'镜头 {name}：使用角色定妆照作为人物参考，不指定首帧')
                r = engine.generate(role_ref, prompt, frames, temp, seed=seed, character_reference=True)
            else:
                r = engine.generate(None if no_image else img, prompt, frames, temp, seed=seed)
            if strict:
                video.require_video_duration(temp, dur[name])
        ev = {"shot": name, "sec": r["sec"], "frames": frames, "video_sec": round(frames / fps, 2), "seed": seed,
              "peak_gb": r["peak_gb"], "motion": bool(s.get("motion"))}
        if strict:
            try:
                sc_info = dialogue_check.check_media_dialogue(
                    clip, s.get("line") or "", lang=sb.get("defaults", {}).get("language", "zh")
                )
            except Exception as e:
                sc_info = {"status": "error", "error": f"{type(e).__name__}: {str(e)[:120]}"}
            ev["speech_check"] = sc_info
            if sc_info.get("status") == "warn":
                _log(f"  ⚠ 镜头 {name} 台词检测异常（{sc_info.get('reason')}，预计 {sc_info.get('expected_sec')}s / 实测 {sc_info.get('active_sec')}s）")
        vc_msg = ""
        if strict:
            try:
                vc_info = vc.unify_clip_voice(clip, s, sb, cfg, overwrite_backup=True)
            except Exception as e:
                vc_info = {"status": "failed", "error": f"{type(e).__name__}: {str(e)[:120]}"}
                _log(f"  ⚠ 镜头 {name} 音色统一失败（已保留原声）：{vc_info['error']}")
            if vc_info is not None:
                ev["voice_convert"] = vc_info
                if vc_info.get("status") == "ok":
                    vc_msg = f"，音色已统一（{vc_info['voice']} · {vc_info['engine']}，{vc_info['sec']:.1f}s）"
        msg = ""
        if faces:
            human_cids = [cid for cid in s["characters"]
                          if sb["characters"].get(cid, {}).get("subject_type", "human") == "human"]
            refs = [p for cid in human_cids for p in reference_images(sb, out, cid)]
            try:
                fc = i2v.face_check(clip, img, refs, faces, icfg)
            except Exception as e:  # 质检出错不影响片段本身
                fc = None
                msg = f"，人脸质检出错（{type(e).__name__}: {str(e)[:80]}）"
            if fc is not None:
                ev["face"] = fc
                if not fc["frames"]:
                    ev["review"] = True
                    msg = "，没有可比对的正脸帧 👀"
                else:
                    ev["review"] = fc["identity_min"] < thr
                    msg = (f"，人脸 {fc['identity_min']:.2f}~{fc['identity_median']:.2f}"
                           f"（比了 {fc['frames']} 帧，跳过 {fc['skipped']} 帧侧脸/背影）" + (" 👀" if ev["review"] else ""))
        m.event("i2v", **ev)
        _save_i2v_result(clips, name, ev, prompt)
        _log(f"  [{i}/{len(todo)}] 镜头 {name}：{frames} 帧，用时 {r['sec']:.0f}s{vc_msg}{msg}")


def _save_i2v_result(clips: Path, name: str, ev: dict, prompt: str) -> None:
    """每段的耗时、人脸质检结果存到 clips/i2v.json（网页控制台的镜头墙要读）。"""
    p = clips / "i2v.json"
    data = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
    data[name] = {**{k: v for k, v in ev.items() if k != "shot"}, "prompt": prompt,
                  "time": time.strftime("%Y-%m-%d %H:%M:%S")}
    p.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _subtitle(timeline: list[dict], out: Path, cfg: dict, language: str = "zh") -> None:
    lines = [(t["start"], t["start"] + t["speech"], t["line"]) for t in timeline if t["line"] and t["speech"]]
    max_chars = cfg["subtitle"].get("max_chars", 16)
    if language == "en" and max_chars == 16:
        max_chars = 36
    srt = subtitle.build_srt(lines, max_chars, language=language)
    with artifact_path(out / "subtitles.srt") as temp:
        temp.write_text(srt, encoding="utf-8")
    _log("字幕：subtitles.srt 已生成")


def _video(timeline: list[dict], out: Path, cfg: dict) -> None:
    if not video.has_ffmpeg():
        if out.parent.name == "agent":
            raise RuntimeError("缺少 ffmpeg，无法生成预览视频")
        _log("没找到 ffmpeg，跳过预览视频（brew install ffmpeg）")
        return
    clips_dir = out / "_clips"
    clips_dir.mkdir(exist_ok=True)
    clips = []
    moving = 0
    for t in timeline:
        img = out / "images" / f"{t['name']}.png"
        motion = out / "clips" / f"{t['name']}.mp4"  # 有图生视频片段就用片段，没有就用静态图
        aud = out / "audio" / f"{t['name']}.wav"
        aud = aud if aud.exists() else None
        dst = clips_dir / f"{t['name']}.mp4"
        if motion.exists():
            clips.append(video.make_clip_from_video(motion, aud, t["duration"], dst, cfg["video"]))
            moving += 1
        elif img.exists():
            clips.append(video.make_clip(img, aud, t["duration"], dst, cfg["video"]))
        else:
            _log(f"  镜头 {t['name']} 没有图片，跳过")
    if clips:
        with artifact_path(out / "preview.mp4") as temp:
            video.concat(clips, out / "subtitles.srt", temp)
        _log(f"预览视频：preview.mp4 已生成（{moving}/{len(clips)} 个镜头是动态的；字幕是软字幕，播放器里可开关）")
    elif out.parent.name == "agent":
        raise RuntimeError("没有可用镜头，无法生成预览视频")
    shutil.rmtree(clips_dir, ignore_errors=True)


def _duration(path: Path) -> float:
    from .tts import duration
    try:
        return duration(path)
    except Exception:
        return 0.0


def _timeline(shots: list[dict], out: Path, vcfg: dict) -> list[dict]:
    from .tts import duration

    pad = float(vcfg.get("pad_sec", 0.4))
    silent = float(vcfg.get("silent_shot_sec", 2.0))
    t, rows = 0.0, []
    for s in shots:
        name = sbmod.shot_name(s)
        aud = out / "audio" / f"{name}.wav"
        speech = duration(aud) if aud.exists() else 0.0
        dur = float(s.get("duration") or (speech + pad if speech else silent))
        rows.append({"name": name, "start": round(t, 3), "duration": round(dur, 3),
                     "speech": round(speech, 3), "line": s.get("line", "")})
        t += dur
    return rows

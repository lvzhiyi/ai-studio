"""网页控制台的后端（Starlette）：uv run studio web → http://127.0.0.1:8780

接口一览（都在 /api 下）：
  GET  /overview                     环境检查 + 当前任务 + 最近运行
  GET  /checks                       环境检查（重新检测）
  GET  /storyboards                  分镜表列表（含每个项目的完成度）
  POST /storyboards                  新建空白分镜表 {file, title}
  GET  /storyboards/{file}           读分镜表原文
  PUT  /storyboards/{file}           保存（先按命令行同一套规则校验）
  GET  /projects/{file}              项目详情：每个镜头的图、片段、配音、质检分数，定妆照，运行记录
  GET  /projects/{file}/runs/{id}    某次运行的报告（Markdown）
  GET  /projects/{file}/subtitles.vtt
  POST /projects/{file}/redo         重做一个镜头的图 / 配音 / 视频片段 {kind, shot}
  GET  /projects/{file}/label        标注用的图片对     POST 同路径：记一条标注 {key, value}
  GET  /scripts  POST /scripts  GET /scripts/{file}    剧本
  GET  /calibrations                 校准报告
  GET  /history                      所有运行的历史（runs.csv）
  GET  /config                       当前配置（只读，无效密钥环境变量名隐藏）
  GET  /jobs  POST /jobs  GET /jobs/{id}  POST /jobs/{id}/cancel
  GET  /jobs/{id}/events             SSE：任务日志和状态，实时推送
静态文件：/files/... → output/ 下的图、视频、音频；/ → 前端页面（studio/web/static）
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import copy
import re
import json
import os
import random
import threading
import time
import webbrowser
from pathlib import Path

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from .. import checks as checks_mod
from ..config import ROOT, load_config
from ..tts import BUILTIN_VOICES
from . import projects as P
from . import characters as C
from . import assets as A
from .jobs import JobManager, ProjectBusy

STATIC = Path(__file__).parent / "static"
jobs: JobManager | None = None
_checks_cache: dict = {"at": 0.0, "items": []}


def manager() -> JobManager:
    global jobs
    if jobs is None:
        jobs = JobManager()
    return jobs


# ------------------------------------------------------------------ 通用
def ok(data, status: int = 200) -> JSONResponse:
    return JSONResponse(data, status_code=status)


def handle(fn):
    """统一错误格式：{"error": "..."}，页面直接把这句话显示给用户。"""
    async def wrapper(request: Request):
        try:
            return await fn(request)
        except P.NotFound as e:
            return ok({"error": str(e)}, 404)
        except ProjectBusy as e:
            return ok({"error": str(e)}, 409)
        except (ValueError, KeyError, json.JSONDecodeError) as e:
            return ok({"error": str(e)}, 400)
        except Exception as e:  # noqa: BLE001
            return ok({"error": f"{type(e).__name__}: {e}"}, 500)
    return wrapper


def _checks(refresh: bool = False) -> list[dict]:
    if refresh or time.time() - _checks_cache["at"] > 30:  # ComfyUI / LM Studio 探测要几秒，缓存 30 秒
        _checks_cache.update(at=time.time(), items=checks_mod.run(load_config()))
    return _checks_cache["items"]


# ------------------------------------------------------------------ 总览 / 配置
@handle
async def overview(request: Request):
    items = await asyncio.to_thread(_checks)
    hist = P.history()[-10:][::-1]
    return ok({"checks": items, "jobs": manager().active(), "recent_jobs": manager().list(8),
               "history": hist, "storyboards": len(list(P.SB_DIR.glob("*.json")))})


@handle
async def get_checks(request: Request):
    return ok(await asyncio.to_thread(_checks, True))


@handle
async def get_config(request: Request):
    cfg = copy.deepcopy(load_config())
    cloud = cfg.get("lmstudio", {}).get("cloud", {})
    key_env = cloud.get("api_key_env", "")
    if not isinstance(key_env, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key_env):
        cloud["api_key_env"] = "（无效环境变量名，已隐藏）"
    cfg["builtin_voices"] = list(BUILTIN_VOICES)
    return ok(cfg)


@handle
async def get_history(request: Request):
    return ok(P.history(request.query_params.get("project")))


# ------------------------------------------------------------------ 分镜表
@handle
async def storyboards(request: Request):
    if request.method == "POST":
        body = await request.json()
        return ok(P.new_storyboard(body["file"], body.get("title", "")), 201)
    files = request.query_params.getlist("file")
    return ok(P.list_storyboards(set(files) if files else None))


@handle
async def storyboard(request: Request):
    file = request.path_params["file"]
    if request.method == "PUT":
        body = await request.json()
        if manager().busy(P.safe_name(file)):
            raise ProjectBusy("请等待项目任务结束，再保存分镜")
        if 'replacement_shot' in body:
            return ok(P.replace_vlog_shot(file, body['replacement_shot']))
        if 'vlog_packaging' in body:
            return ok(P.update_vlog_packaging(file, body['vlog_packaging']))
        if 'vlog_variant' in body:
            return ok(P.save_vlog_variant(file, body['vlog_variant']))
        if 'vlog_order' in body:
            if not P.AGENT_FILE.fullmatch(file):
                raise ValueError('无效的 Vlog 分镜')
            return ok(P.write_storyboard(file, body['vlog_order']))
        data = body["data"]
        scope = request.query_params.get('library', 'local')
        C.resolve_bindings(scope, data)
        A.resolve_bindings(scope, data)
        return ok(P.write_storyboard(file, data, invalidate=True))
    return ok(P.read_storyboard(file))


# ------------------------------------------------------------------ 项目
@handle
async def project(request: Request):
    file = request.path_params["file"]
    if request.method == 'DELETE':
        name = P.safe_name(file)
        manager().delete_project(name, lambda: P.delete_project(name))
        return ok({'deleted': True})
    return ok(await asyncio.to_thread(P.project, file))


@handle
async def characters(request: Request):
    scope = request.path_params['scope']
    if request.method == 'POST':
        return ok(C.save(scope, await request.json()), 201)
    return ok(C.list_profiles(scope))


@handle
async def character(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    project = C.job_project(scope, ident)
    if manager().busy(project):
        raise ProjectBusy('请先等待该角色的生成任务结束')
    if request.method == 'DELETE':
        C.profile(scope, ident)
        # Existing film references can still read their portrait files.
        path = C.folder(scope, ident) / 'profile.json'
        path.rename(path.with_suffix('.removed'))
        return ok({'deleted': True})
    data = await request.json()
    return ok(C.save(scope, data, ident))


async def uploaded_image(request: Request):
    content_type = request.headers.get('content-type', '')
    if content_type not in C.REFERENCE_TYPES:
        raise ValueError('仅支持 PNG、JPEG 或 WebP 图片')
    image = bytearray()
    async for chunk in request.stream():
        if len(image) + len(chunk) > C.MAX_REFERENCE_BYTES:
            return None, content_type
        image.extend(chunk)
    return image, content_type


async def uploaded_audio(request: Request):
    content_type = request.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    if content_type not in A.VOICE_REF_TYPES:
        raise ValueError('仅支持 WAV、MP3、M4A、FLAC 或 OGG 音频')
    audio = bytearray()
    async for chunk in request.stream():
        if len(audio) + len(chunk) > A.MAX_VOICE_REF_BYTES:
            return None, content_type
        audio.extend(chunk)
    return bytes(audio), content_type


@handle
async def portrait_upload(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    view = request.query_params.get('view', 'half')
    if view not in C.PORTRAIT_VIEWS:
        raise ValueError('无效的定妆照角度')
    image, content_type = await uploaded_image(request)
    if image is None:
        return ok({'error': '图片不能超过 5 MB'}, 413)
    C.profile(scope, ident)
    if manager().busy(C.job_project(scope, ident)):
        raise ProjectBusy('请先等待该角色的生成任务结束')
    C.save_reference(C.folder(scope, ident) / C.PORTRAIT_VIEWS[view][1], image, content_type)
    return ok(C.profile(scope, ident))


@handle
async def story_opening(request: Request):
    from . import opening
    file = request.path_params['file']
    path = opening.folder(file)
    data = opening.settings(path)
    picture = path / 'selected.png'
    if request.method != 'GET':
        if manager().busy(file):
            raise ProjectBusy('本期有任务正在执行，请稍后再改首帧')
        if request.method == 'DELETE':
            path.mkdir(parents=True, exist_ok=True)
            (path / 'no-image').touch()
            picture.unlink(missing_ok=True)
            data.pop('job', None)
        elif request.method == 'PUT':
            image, kind = await uploaded_image(request)
            if image is None:
                return ok({'error': '图片不能超过 5 MB'}, 413)
            C.save_reference(picture, image, kind)
            data.pop('job', None)
        else:
            body = await request.json()
            prompt = body.get('prompt')
            if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 4000:
                raise ValueError('请输入 1–4000 字的首帧提示词')
            C.folder(body['scope'], body.get('role'))
            data = dict(prompt=prompt.strip(), scope=body['scope'], role=body.get('role'))
            data['filmingStyle'] = body.get('filmingStyle', '')
            opening.save(path, data)
            if body.get('generate') is True:
                job = manager().submit('vlog-opening', ['vlog-opening', file], '故事首帧', file,
                                       media_env=media_environment(request, 'image'))
                data['job'] = job.id
        opening.save(path, data)
    status = None
    if data.get('job'):
        try:
            status = manager().get(data['job']).status
        except KeyError:
            pass
    return ok({'prompt': data.get('prompt'), 'version': str(picture.stat().st_mtime_ns) if picture.exists() else None,
               'noImage': (path / 'no-image').exists() and not picture.exists(), 'status': status})


@handle
async def scene_image(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    image, content_type = await uploaded_image(request)
    if image is None:
        return ok({'error': '图片不能超过 5 MB'}, 413)
    A.profile(scope, 'scenes', ident)
    if manager().busy(A.scene_job_project(scope, ident)):
        raise ProjectBusy('请先等待场景图生成结束')
    C.save_reference(A.folder(scope, 'scenes', ident) / 'image.png', image, content_type)
    return ok(A.profile(scope, 'scenes', ident))


@handle
async def scene_image_generate(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    scene = A.profile(scope, 'scenes', ident)
    owner = A.scene_job_project(scope, ident)
    if manager().busy(owner):
        raise ProjectBusy('请先等待场景图生成结束')
    job = manager().submit('scene-image', ['scene-image', scope, ident], f"{scene['name']} · 场景图", owner,
                           media_env=media_environment(request, 'image'))
    return ok({'id': job.id, 'status': job.status}, 201)


@handle
async def scene_image_status(request: Request):
    scope, ident, job_id = (request.path_params[k] for k in ('scope', 'ident', 'job_id'))
    return asset_job_status(job_id, A.scene_job_project(scope, ident))


@handle
async def character_job(request: Request):
    scope, ident, action = (request.path_params[k] for k in ('scope', 'ident', 'action'))
    if action not in ('portrait', 'portrait-reference', 'sample'):
        raise P.NotFound('找不到该操作')
    view = request.query_params.get('view', 'half')
    if view not in (*C.PORTRAIT_VIEWS, 'missing') or (action == 'sample' and view != 'half'):
        raise ValueError('无效的定妆照角度')
    project = C.job_project(scope, ident)
    if action == 'sample':
        data = await request.json()
    if action == 'portrait-reference':
        reference, content_type = await uploaded_image(request)
        if reference is None:
            return ok({'error': '参考图不能超过 5 MB'}, 413)
    if manager().busy(project):
        raise ProjectBusy('请先等待该角色的生成任务结束')
    character = C.profile(scope, ident)
    if view == 'missing' and all(character['portraits'][key] for key in C.STANDARD_PORTRAIT_VIEWS):
        raise ValueError('定妆照已齐全，可单独重画')
    if action == 'sample':
        C.prepare_sample(scope, ident, data.get('line'))
    needs_editor = action == 'portrait-reference' or (action == 'portrait' and (
        (view == 'missing') or (view != 'half' and character['portrait'])
    ))
    media_env = media_environment(request, 'image') if action != 'sample' else {}
    if needs_editor and not media_env:
        edit = load_config().get('comfy', {}).get('edit')
        if not edit or not edit.get('enabled', True):
            return ok({'error': '出图服务未启用参考图工作流'}, 422)
    if action == 'portrait-reference':
        C.save_reference(C.pending_reference(scope, ident), reference, content_type)
    label = '旁白测试' if action == 'sample' else ('补齐定妆照' if view == 'missing' else C.PORTRAIT_VIEWS[view][0])
    job = manager().submit('character', ['character', scope, ident, action, '--view', view],
                           f"{character['name']} · {label}", project, media_env=media_env)
    return ok({'id': job.id, 'status': job.status}, 201)


@handle
async def character_job_status(request: Request):
    scope, ident, job_id = (request.path_params[k] for k in ('scope', 'ident', 'job_id'))
    return asset_job_status(job_id, C.job_project(scope, ident))


def asset_job_status(job_id, owner):
    try:
        job = manager().get(job_id)
    except KeyError:
        raise P.NotFound('找不到该资产任务') from None
    if job.project != owner:
        raise P.NotFound('找不到该资产任务')
    return ok({'id': job.id, 'status': job.status})


@handle
async def asset_library(request: Request):
    scope, kind = (request.path_params[k] for k in ('scope', 'kind'))
    if request.method == 'POST':
        return ok(A.save(scope, kind, await request.json()), 201)
    return ok(A.list_profiles(scope, kind))


@handle
async def save_asset(request: Request):
    scope, kind, ident = (request.path_params[k] for k in ('scope', 'kind', 'ident'))
    if kind == 'voices' and manager().busy(A.voice_job_project(scope, ident)):
        raise ProjectBusy('请先等待试听任务结束')
    if kind == 'scenes' and manager().busy(A.scene_job_project(scope, ident)):
        raise ProjectBusy('请先等待场景图生成结束')
    if request.method == 'DELETE':
        A.remove(scope, kind, ident)
        return ok({'deleted': True})
    return ok(A.save(scope, kind, await request.json(), ident))


@handle
async def voice_sample(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    data = await request.json()
    owner = A.voice_job_project(scope, ident)
    if manager().busy(owner):
        raise ProjectBusy('请先等待试听任务结束')
    A.prepare_sample(scope, ident, data.get('line') if isinstance(data, dict) else None)
    job = manager().submit('voice-sample', ['voice-sample', scope, ident], '音色试听', owner)
    return ok({'id': job.id, 'status': job.status}, 201)


@handle
async def voice_sample_status(request: Request):
    scope, ident, job_id = (request.path_params[k] for k in ('scope', 'ident', 'job_id'))
    return asset_job_status(job_id, A.voice_job_project(scope, ident))


@handle
async def voice_reference(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    audio, content_type = await uploaded_audio(request)
    if audio is None:
        return ok({'error': '参考音频不能超过 10 MB'}, 413)
    A.profile(scope, 'voices', ident)
    if (A.folder(scope, 'voices', ident) / '.removed').exists():
        raise P.NotFound('该资产已从资产库移除')
    if manager().busy(A.voice_job_project(scope, ident)):
        raise ProjectBusy('请先等待音色任务结束')
    A.save_voice_reference(A.folder(scope, 'voices', ident) / 'ref.wav', audio, content_type)
    return ok(A.profile(scope, 'voices', ident))


@handle
async def voice_design(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    data = await request.json()
    owner = A.voice_job_project(scope, ident)
    if manager().busy(owner):
        raise ProjectBusy('请先等待音色任务结束')
    voice = A.profile(scope, 'voices', ident)
    A.prepare_design(scope, ident, data if isinstance(data, dict) else {})
    job = manager().submit('voice-design', ['voice-design', scope, ident], f"{voice['name']} · 生成参考音色", owner)
    return ok({'id': job.id, 'status': job.status}, 201)


@handle
async def run_report(request: Request):
    return PlainTextResponse(P.run_report(request.path_params["file"], request.path_params["run"]))


@handle
async def subtitles(request: Request):
    return Response(P.subtitles_vtt(request.path_params["file"]), media_type="text/vtt; charset=utf-8")


@handle
async def redo(request: Request):
    """重做一个镜头：旧文件挪进 _history，再排一个只补缺的任务。"""
    file = request.path_params["file"]
    body = await request.json()
    kind, shot = body["kind"], str(body["shot"])
    sb = f"storyboards/{P.sb_path(file).name}"
    if kind == "image":
        moved = P.archive(file, "image", shot)
        job = manager().submit("run", ["run", sb, "--only", "images"], f"{_title(file)} · 重画镜头 {shot}", file,
                               media_env=media_environment(request, 'image', 'text'))
    elif kind == "audio":
        moved = P.archive(file, "audio", shot)
        job = manager().submit("run", ["run", sb, "--only", "audio"], f"{_title(file)} · 重新配音镜头 {shot}", file)
    elif kind == "clip":
        moved, seed = None, random.randint(1, 2**31 - 1)  # 同一张图、同一段描述，只有换种子才会出不同的动作
        job = manager().submit("i2v", ["i2v", sb, "--shots", shot, "--force", "--seed", str(seed)],
                               f"{_title(file)} · 重做视频片段 {shot}（seed {seed}）", file,
                               media_env=media_environment(request, 'video'))
    else:
        raise ValueError(f"不支持的重做类型：{kind}")
    return ok({"job": job.public(), "archived": moved}, 201)


def _title(file: str) -> str:
    try:
        return P.read_storyboard(file)["data"].get("title") or file
    except Exception:
        return file


@handle
async def label(request: Request):
    file = request.path_params["file"]
    if request.method == "POST":
        body = await request.json()
        P.save_label(file, body["key"], body["value"])
        return ok({"saved": True})
    return ok(await asyncio.to_thread(P.label_data, file))


# ------------------------------------------------------------------ 剧本 / 校准
@handle
async def scripts(request: Request):
    if request.method == "POST":
        body = await request.json()
        p = P.save_script(body["file"], body["text"])
        return ok({"file": p.name}, 201)
    return ok(P.list_scripts())


@handle
async def script(request: Request):
    return PlainTextResponse(P.read_script(request.path_params["file"]))


@handle
async def calibrations(request: Request):
    return ok(P.calibrations())


# ------------------------------------------------------------------ 任务
def media_environment(request: Request, *kinds: str) -> dict[str, str]:
    values = {}
    for kind in kinds:
        grant = request.headers.get(f'x-studio-{kind}-grant')
        if grant is not None:
            if not re.fullmatch(r'[\w-]{1,512}\.[\w-]{43}', grant, re.ASCII):
                raise ValueError('远端模型任务授权无效')
            values[f'STUDIO_{kind.upper()}_GRANT'] = grant
    if values:
        values['STUDIO_MEDIA_BASE'] = os.environ.get('STUDIO_MODEL_SERVER_URL', 'http://127.0.0.1:3000')
    return values


def build_job(body: dict) -> tuple[str, list[str], str, str | None]:
    """页面传来的是"做什么 + 选项"，命令行参数在这里按白名单拼，不接受任意参数。"""
    kind = body["kind"]
    o = body.get("options") or {}
    file = body.get("file")
    sb = f"storyboards/{P.sb_path(file).name}" if file else None
    title = _title(file) if file else ""
    names = {"images": "出图", "audio": "配音", "i2v": "图生视频", "subtitle": "字幕", "video": "预览视频"}
    if kind == "run":
        argv = ["run", sb]
        if o.get("only"):
            if o["only"] not in names:
                raise ValueError(f"未知步骤：{o['only']}")
            argv += ["--only", o["only"]]
        argv += [f for k, f in (("force", "--force"), ("no_qa", "--no-qa"), ("no_edit", "--no-edit"),
                                ("i2v", "--i2v")) if o.get(k)]
        what = names.get(o.get("only"), "全流程" + ("（含图生视频）" if o.get("i2v") else ""))
        return kind, argv, f"{title} · {what}", file
    if kind == "i2v":
        argv = ["i2v", sb]
        if o.get("shots"):
            argv += ["--shots", ",".join(str(x) for x in o["shots"])]
        if o.get("force"):
            argv.append("--force")
        if o.get("seed"):
            argv += ["--seed", str(int(o["seed"]))]
        shots = f"（镜头 {','.join(map(str, o['shots']))}）" if o.get("shots") else ""
        return kind, argv, f"{title} · 图生视频{shots}", file
    if kind in ('vlog-shot', 'vlog-export', 'vlog-variant'):
        if not file or not P.AGENT_FILE.fullmatch(file):
            raise ValueError('Vlog 必须使用独立分镜文件')
        if kind == 'vlog-export':
            return kind, ['run', sb, '--vlog-export'], f'{title} · 合成成片', file
        if kind == 'vlog-variant':
            lang = o.get('language')
            if lang not in ('zh', 'en'):
                raise ValueError('无效的派生语言')
            return kind, ['run', sb, '--vlog-variant', lang], f'{title} · 派生 {lang.upper()} 版本', file
        shot = o.get('shot')
        if type(shot) is not int or not 1 <= shot <= 8:
            raise ValueError('无效的 Vlog 节拍')
        argv = ['run', sb, '--vlog-shot', str(shot)]
        if o.get('redo') is True:
            argv.append('--force')
        return kind, argv, f'{title} · 第 {shot} 段', file
    if kind == "cast":
        return kind, ["cast", sb] + (["--force"] if o.get("force") else []), f"{title} · 定妆照", file
    if kind == "qa":
        return kind, ["qa", sb] + (["--no-vision"] if o.get("no_vision") else []), f"{title} · 质检", file
    if kind == "calibrate":
        return kind, ["calibrate", sb, "--people", str(int(o.get("people", 6)))], f"{title} · 阈值校准", file
    if kind == "plan":
        script_file = P.safe_name(o["script"], ".txt")
        if not (P.SCRIPT_DIR / script_file).exists():
            raise P.NotFound(f"剧本不存在：{script_file}")
        return kind, ["plan", f"screenplays/{script_file}", "--max-shots", str(int(o.get("max_shots", 12)))], \
            f"拆分镜 · {script_file}", f'{Path(script_file).stem}.json'
    if kind == "image":
        argv = ["image", str(o["prompt"])] + (["--seed", str(int(o["seed"]))] if o.get("seed") else [])
        return kind, argv, "试一张图", None
    raise ValueError(f"未知任务类型：{kind}")


@handle
async def jobs_root(request: Request):
    if request.method == "POST":
        from uuid import UUID
        body = await request.json()
        request_id = body.get("request_id")
        if request_id is not None:
            if not isinstance(request_id, str) or UUID(request_id).version != 4:
                raise ValueError("无效的任务提交凭据")
            request_id = str(UUID(request_id))
        kind, argv, title, file = build_job(body)
        return ok(manager().submit(kind, argv, title, file, request_id,
                                   media_env=media_environment(request, 'image', 'video', 'text')).public(), 201)
    projects = request.query_params.getlist("project")
    return ok(manager().list(int(request.query_params.get("limit", 50)), set(projects) if projects else None))


@handle
async def job_detail(request: Request):
    try:
        job = manager().get(request.path_params["id"])
    except KeyError:
        raise P.NotFound("任务不存在")
    with_lines = request.query_params.get("lines") != "0"
    if with_lines:
        manager().load_lines(job)
    return ok(job.public(with_lines=with_lines))


@handle
async def job_cancel(request: Request):
    try:
        return ok(manager().cancel(request.path_params["id"]).public())
    except KeyError:
        raise P.NotFound("任务不存在")


async def job_events(request: Request):
    """SSE：先补发已有的日志，然后每 0.3 秒推新行；任务结束发 done 事件后关闭。

    用轮询而不是回调：日志在 worker 线程里写，这里只按下标读，不需要跨线程通知，
    断线重连时带上 ?from=N 就能从第 N 行接着收。
    """
    try:
        job = manager().get(request.path_params["id"])
    except KeyError:
        return ok({"error": "任务不存在"}, 404)
    manager().load_lines(job)
    start = int(request.query_params.get("from", 0))

    async def stream():
        sent = start
        last_state = None
        while True:
            if await request.is_disconnected():
                break
            lines = job.lines
            if sent < len(lines):
                for line in lines[sent:]:
                    yield f"event: line\ndata: {json.dumps(line, ensure_ascii=False)}\n\n"
                sent = len(lines)
            state = (job.status, tuple(job.progress or ()), job.stage, len(lines))
            if state != last_state:
                last_state = state
                yield f"event: status\ndata: {json.dumps(job.public(), ensure_ascii=False)}\n\n"
            if job.status in ("succeeded", "failed", "cancelled") and sent >= len(job.lines):
                yield f"event: done\ndata: {json.dumps(job.public(), ensure_ascii=False)}\n\n"
                break
            await asyncio.sleep(0.3)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ------------------------------------------------------------------ 页面
async def index(request: Request):
    page = STATIC / "index.html"
    if not page.exists():
        return PlainTextResponse("前端还没构建：cd web && npm install && npm run build", status_code=500)
    return FileResponse(page, headers={"Cache-Control": "no-cache"})


def create_app() -> Starlette:
    (ROOT / "output").mkdir(exist_ok=True)
    api = [
        Route("/overview", overview), Route("/checks", get_checks), Route("/config", get_config),
        Route("/history", get_history),
        Route("/storyboards", storyboards, methods=["GET", "POST"]),
        Route("/storyboards/{file}", storyboard, methods=["GET", "PUT"]),
        Route('/vlog-opening/{file}', story_opening, methods=['GET', 'POST', 'PUT', 'DELETE']),
        Route("/projects/{file}", project, methods=['GET', 'DELETE']),
        Route("/projects/{file}/runs/{run}", run_report),
        Route("/projects/{file}/subtitles.vtt", subtitles),
        Route("/projects/{file}/redo", redo, methods=["POST"]),
        Route("/projects/{file}/label", label, methods=["GET", "POST"]),
        Route("/scripts", scripts, methods=["GET", "POST"]), Route("/scripts/{file}", script),
        Route('/characters/{scope}', characters, methods=['GET', 'POST']),
        Route('/characters/{scope}/{ident}', character, methods=['PUT', 'DELETE']),
        Route('/characters/{scope}/{ident}/jobs/{job_id}', character_job_status),
        Route('/characters/{scope}/{ident}/portrait-upload', portrait_upload, methods=['PUT']),
        Route('/characters/{scope}/{ident}/{action}', character_job, methods=['POST']),
        Route('/assets/{scope}/{kind}', asset_library, methods=['GET', 'POST']),
        Route('/assets/{scope}/{kind}/{ident}', save_asset, methods=['PUT', 'DELETE']),
        Route('/assets/{scope}/scenes/{ident}/image', scene_image, methods=['PUT']),
        Route('/assets/{scope}/scenes/{ident}/image/generate', scene_image_generate, methods=['POST']),
        Route('/assets/{scope}/scenes/{ident}/jobs/{job_id}', scene_image_status),
        Route('/assets/{scope}/voices/{ident}/sample', voice_sample, methods=['POST']),
        Route('/assets/{scope}/voices/{ident}/reference', voice_reference, methods=['PUT']),
        Route('/assets/{scope}/voices/{ident}/design', voice_design, methods=['POST']),
        Route('/assets/{scope}/voices/{ident}/jobs/{job_id}', voice_sample_status),
        Route("/calibrations", calibrations),
        Route("/jobs", jobs_root, methods=["GET", "POST"]),
        Route("/jobs/{id}", job_detail), Route("/jobs/{id}/cancel", job_cancel, methods=["POST"]),
        Route("/jobs/{id}/events", job_events),
    ]
    routes = [
        Mount("/api", routes=api),
        Mount("/files", app=StaticFiles(directory=ROOT / "output"), name="files"),
        Route("/", index),
    ]
    if STATIC.exists():
        routes.append(Mount("/static", app=StaticFiles(directory=STATIC), name="static"))
    @asynccontextmanager
    async def lifespan(_app):
        manager()  # 恢复排队任务不依赖用户重新打开网页
        yield

    return Starlette(routes=routes, lifespan=lifespan)


def serve(host: str = "127.0.0.1", port: int = 8780, open_browser: bool = True) -> None:
    import uvicorn

    url = f"http://{'127.0.0.1' if host in ('0.0.0.0', '::') else host}:{port}/"
    print(f"网页控制台：{url}（Ctrl+C 结束；正在跑的任务会一起停止）")
    if open_browser:
        threading.Timer(1.0, webbrowser.open, args=(url,)).start()
    uvicorn.run(create_app(), host=host, port=port, log_level="warning")

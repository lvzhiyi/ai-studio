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
import base64
from contextlib import asynccontextmanager
import copy
import re
import json
import os
import random
import tempfile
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
from .. import character_refs as CR
from .. import dance_clone as D
from .. import dance_outfits as DO
from .. import dance_pool as DP
from .. import explainer as EX
from .. import live_film as LF
from .. import lab as LAB
from .. import packaging as PKG
from .jobs import JobManager, ProjectBusy
from .. import prompt_trace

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


async def uploaded_video(request: Request):
    content_type = request.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    if content_type not in D.VIDEO_EXT_BY_MIME:
        raise ValueError('仅支持 MP4、MOV 或 WebM 视频')
    video = bytearray()
    async for chunk in request.stream():
        if len(video) + len(chunk) > D.MAX_REFERENCE_VIDEO_BYTES:
            return None, content_type
        video.extend(chunk)
    return bytes(video), content_type


@handle
async def dance_reference(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    D.folder(scope, ident)
    if manager().busy_prefix(f'dance:{scope}:{ident}:'):
        raise ProjectBusy('请等待当前动作复刻任务结束后再替换参考视频')
    data, content_type = await uploaded_video(request)
    if data is None:
        return ok({'error': '参考视频不能超过 30 MB'}, 413)
    return ok(await asyncio.to_thread(D.save_and_analyze_reference, scope, ident, data, content_type))


@handle
async def dance_frame_upload(request: Request):
    scope, ident, track = (request.path_params[k] for k in ('scope', 'ident', 'track'))
    if track not in D.TRACKS:
        raise ValueError('当前仅支持单轨复刻（轨道 a）')
    work = D.folder(scope, ident)
    if manager().busy(f'dance:{scope}:{ident}:frame:{track}') or manager().busy(f'dance:{scope}:{ident}:motion:{track}'):
        raise ProjectBusy('请先等待当前轨道任务结束')
    image, content_type = await uploaded_image(request)
    if image is None:
        return ok({'error': '图片不能超过 5 MB'}, 413)
    C.save_reference(work / f'frame_{track}.png', image, content_type)
    return ok({'saved': True, 'track': track})


@handle
async def dance_frame_brief(request: Request):
    scope, ident, track = (request.path_params[k] for k in ('scope', 'ident', 'track'))
    body = await request.json()
    return ok(D.build_frame_brief(scope, ident, track, body if isinstance(body, dict) else {}))


@handle
async def dance_frame_generate(request: Request):
    scope, ident, track = (request.path_params[k] for k in ('scope', 'ident', 'track'))
    if track not in D.TRACKS:
        raise ValueError('当前仅支持单轨复刻（轨道 a）')
    D.folder(scope, ident)
    owner = f'dance:{scope}:{ident}:frame:{track}'
    if manager().busy(owner):
        raise ProjectBusy('首帧生成任务正在执行')
    body = await request.json()
    D.prepare_frame_request(scope, ident, track, body)
    job = manager().submit('dance-frame', ['dance-frame', scope, ident, track], '动作复刻 · 生成角色首帧', owner,
                           media_env=media_environment(request, 'image'))
    return ok({'id': job.id, 'status': job.status, 'stage': job.stage, 'progress': job.progress}, 201)


@handle
async def dance_motion(request: Request):
    scope, ident, track = (request.path_params[k] for k in ('scope', 'ident', 'track'))
    if track not in D.TRACKS:
        raise ValueError('当前仅支持单轨复刻（轨道 a）')
    D.folder(scope, ident)
    owner = f'dance:{scope}:{ident}:motion:{track}'
    if manager().busy(owner):
        raise ProjectBusy(f'{track.upper()} 轨动作驱动任务正在执行')
    body = await request.json()
    D.prepare_motion_request(scope, ident, track, body)
    env = media_environment(request, 'video')
    if 'STUDIO_VIDEO_GRANT' not in env:
        raise ValueError('缺少 fal 视频模型授权，请在「模型管理」添加 fal 视频模型')
    job = manager().submit('dance-motion', ['dance-motion', scope, ident, track], '动作复刻 · 动作驱动', owner,
                           media_env=env)
    return ok({'id': job.id, 'status': job.status, 'stage': job.stage, 'progress': job.progress}, 201)


@handle
async def dance_compose(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    D.folder(scope, ident)
    owner = f'dance:{scope}:{ident}:compose'
    if manager().busy(owner) or manager().busy_prefix(f'dance:{scope}:{ident}:motion:'):
        raise ProjectBusy('请等待动作驱动或合成任务结束后再合成')
    body = await request.json()
    D.prepare_compose_request(scope, ident, body)
    job = manager().submit('dance-compose', ['dance-compose', scope, ident], '动作复刻 · 合成成片', owner)
    return ok({'id': job.id, 'status': job.status, 'stage': job.stage, 'progress': job.progress}, 201)


DANCE_MEDIA_ASSETS = {
    'reference.mp4': 'video/mp4',
    D.REFERENCE_AUDIO_FILENAME: 'audio/mp4',
    'reference_first.png': 'image/png',
    'frame_a.png': 'image/png',
    'track_a.mp4': 'video/mp4',
    'final.mp4': 'video/mp4',
    'cover.png': 'image/png',
}


@handle
async def dance_media(request: Request):
    scope, ident, asset = (request.path_params[k] for k in ('scope', 'ident', 'asset'))
    media_type = DANCE_MEDIA_ASSETS.get(asset)
    if not media_type:
        raise P.NotFound('找不到请求的动作复刻文件')
    path = D.folder(scope, ident) / asset
    if path.is_symlink() or not path.is_file():
        raise P.NotFound('动作复刻文件尚未生成')
    return FileResponse(path, media_type=media_type)


@handle
async def dance_outfits_list(request: Request):
    qp = request.query_params
    category = qp.get('category', '')
    q = qp.get('q', '')
    try:
        offset = int(qp.get('offset', '0'))
    except ValueError:
        offset = 0
    try:
        limit = int(qp.get('limit', '36'))
    except ValueError:
        limit = 36
    return ok(await asyncio.to_thread(DO.list_outfits, category, q, offset, limit))


@handle
async def dance_outfits_image(request: Request):
    qp = request.query_params
    outfit_id = qp.get('id', '')
    use_thumb = qp.get('thumb', '') in ('1', 'true', 'yes')
    if use_thumb:
        path = await asyncio.to_thread(DO.outfit_thumbnail, outfit_id)
        return FileResponse(path, media_type='image/jpeg', headers={'Cache-Control': 'private, max-age=86400'})
    path = await asyncio.to_thread(DO.resolve_outfit, outfit_id)
    ext = path.suffix.lower()
    media_type = 'image/jpeg' if ext in ('.jpg', '.jpeg') else 'image/webp' if ext == '.webp' else 'image/png'
    return FileResponse(path, media_type=media_type, headers={'Cache-Control': 'private, max-age=86400'})


@handle
async def dance_delete(request: Request):
    import shutil

    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    work = D.folder(scope, ident)
    if manager().busy_prefix(f'dance:{scope}:{ident}:'):
        raise ProjectBusy('请等待当前动作复刻任务结束后再删除')
    if work.exists():
        shutil.rmtree(work)
    return ok({'deleted': True})


@handle
async def dance_pool_upload(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    DP.pool_folder(scope, ident)
    data, content_type = await uploaded_video(request)
    if data is None:
        return ok({'error': '参考视频不能超过 30 MB'}, 413)
    title = request.query_params.get('title', '')
    return ok(await asyncio.to_thread(DP.save_and_analyze_upload, scope, ident, data, content_type, title))


@handle
async def dance_pool_import_urls(request: Request):
    scope = request.path_params['scope']
    body = await request.json()
    batch_id = str(body.get('batchId') or '')
    items = body.get('items')
    DP.batch_folder(scope, batch_id)
    DP.prepare_url_import_batch(scope, batch_id, items)
    owner = f'dance-pool:{scope}:{batch_id}'
    if manager().busy(owner):
        raise ProjectBusy('该批量导入任务已在执行中')
    job = manager().submit('dance-pool-import', ['dance-pool-import', scope, batch_id], '动作选材 · 批量拉取筛选', owner)
    return ok({'id': job.id, 'status': job.status, 'stage': job.stage, 'progress': job.progress}, 201)


@handle
async def dance_pool_batch_status(request: Request):
    scope, batch_id = (request.path_params[k] for k in ('scope', 'batch_id'))
    try:
        return ok(DP.read_url_import_batch(scope, batch_id))
    except FileNotFoundError as exc:
        raise P.NotFound(str(exc)) from exc


@handle
async def dance_pool_promote(request: Request):
    scope, ident, project_id = (request.path_params[k] for k in ('scope', 'ident', 'project_id'))
    if manager().busy_prefix(f'dance:{scope}:{project_id}:'):
        raise ProjectBusy('目标动作复刻项目正在执行任务')
    try:
        return ok(await asyncio.to_thread(DP.copy_to_dance_project, scope, ident, project_id))
    except FileNotFoundError as exc:
        raise P.NotFound(str(exc)) from exc


@handle
async def dance_pool_media(request: Request):
    scope, ident, asset = (request.path_params[k] for k in ('scope', 'ident', 'asset'))
    media_type = DP.POOL_MEDIA_ASSETS.get(asset)
    if not media_type:
        raise P.NotFound('找不到请求的选材媒体文件')
    path = DP.pool_folder(scope, ident) / asset
    if path.is_symlink() or not path.is_file():
        raise P.NotFound('选材媒体文件尚未生成')
    return FileResponse(path, media_type=media_type)


@handle
async def dance_pool_delete(request: Request):
    import shutil

    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    work = DP.pool_folder(scope, ident)
    if work.exists():
        shutil.rmtree(work)
    return ok({'deleted': True})


@handle
async def delete_portrait(request: Request):
    scope, ident, view = (request.path_params[k] for k in ('scope', 'ident', 'view'))
    if view not in C.PORTRAIT_VIEWS:
        raise ValueError('无效的定妆照角度')
    C.profile(scope, ident)
    if manager().busy(C.job_project(scope, ident)):
        raise ProjectBusy('请先等待该角色的生成任务结束')
    (C.folder(scope, ident) / C.PORTRAIT_VIEWS[view][1]).unlink(missing_ok=True)
    return ok(C.profile(scope, ident))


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
async def character_refs_list(request: Request):
    qp = request.query_params
    category = qp.get('category', '')
    q = qp.get('q', '')
    try:
        offset = int(qp.get('offset', '0'))
    except ValueError:
        offset = 0
    try:
        limit = int(qp.get('limit', '36'))
    except ValueError:
        limit = 36
    return ok(await asyncio.to_thread(CR.list_refs, category, q, offset, limit))


@handle
async def character_refs_image(request: Request):
    qp = request.query_params
    ref_id = qp.get('id', '')
    use_thumb = qp.get('thumb', '') in ('1', 'true', 'yes')
    if use_thumb:
        path = await asyncio.to_thread(CR.ref_thumbnail, ref_id)
        return FileResponse(path, media_type='image/jpeg', headers={'Cache-Control': 'private, max-age=86400'})
    path = await asyncio.to_thread(CR.resolve_ref, ref_id)
    ext = path.suffix.lower()
    media_type = 'image/jpeg' if ext in ('.jpg', '.jpeg') else 'image/webp' if ext == '.webp' else 'image/png'
    return FileResponse(path, media_type=media_type, headers={'Cache-Control': 'private, max-age=86400'})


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
    ref_id: str | None = None
    reference: bytes | None = None
    content_type = ''
    if action == 'portrait-reference':
        req_mime = (request.headers.get('content-type') or '').split(';', 1)[0].strip().lower()
        if req_mime == 'application/json':
            payload = await request.json()
            ref_id = str(payload.get('refId') or '').strip() if isinstance(payload, dict) else ''
            CR.resolve_ref(ref_id)
        else:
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
        if ref_id is not None:
            await asyncio.to_thread(CR.save_library_reference, ref_id, C.pending_reference(scope, ident))
        else:
            assert reference is not None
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
        argv = ["image", str(o["prompt"])] + (["--seed", str(int(o["seed"]))] if o.get("seed") is not None else [])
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
        env = media_environment(request, 'image', 'video', 'text')
        if body.get("kind") in ("video", "tts", "qa-check"):
            if request_id:
                raise ValueError("实验室任务不支持重复提交凭据")
            token, argv, title, _ = LAB.prepare_job(body["kind"], body.get("options") or {})
            try:
                return ok(manager().submit(body["kind"], argv, title, None, None, media_env=env).public(), 201)
            except Exception:
                LAB.cleanup_spec(token)
                raise
        kind, argv, title, file = build_job(body)
        if kind == 'image' and 'reference' in body.get('options', {}):
            source = body['options']['reference']
            if not isinstance(source, str) or len(source) > 4 * ((C.MAX_REFERENCE_BYTES + 2) // 3) + 32:
                raise ValueError('参考图不能超过 5 MB')
            header, _, encoded = source.partition(',')
            mime = next((mime for mime in C.REFERENCE_TYPES if header == f'data:{mime};base64'), None)
            if not mime or not encoded:
                raise ValueError('请上传 PNG、JPEG 或 WebP 参考图')
            reference = base64.b64decode(encoded, validate=True)
            if request_id:
                raise ValueError('参考图试拍不支持重复提交凭据')
            return ok(manager().submit(kind, argv, '试一张图 · 参考图生成', media_env=env,
                                       reference_image=(reference, mime)).public(), 201)
        if kind == 'vlog-shot' and 'prompt' in body['options']:
            prompt = body['options']['prompt']
            if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 24000 or '\0' in prompt:
                raise ValueError('无效的片段视频提示词')
            env['STUDIO_VLOG_SHOT_PROMPT'] = prompt
        return ok(manager().submit(kind, argv, title, file, request_id,
                                   media_env=env).public(), 201)
    projects = request.query_params.getlist("project")
    return ok(manager().list(int(request.query_params.get("limit", 50)), set(projects) if projects else None))


@handle
async def job_external_start(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError("请求体格式不正确")
    kind = body.get("kind")
    if kind not in ("explainer-voice", "explainer-avatar", "explainer-live", "explainer-export"):
        raise ValueError("不支持的外部任务类型")
    title = body.get("title")
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 160:
        raise ValueError("任务标题不能为空且不超过 160 字")
    raw_argv = body.get("argv")
    if not isinstance(raw_argv, list) or not all(isinstance(x, str) for x in raw_argv):
        raise ValueError("任务参数格式不正确")
    project = body.get("project")
    if project is not None and not isinstance(project, str):
        raise ValueError("项目标识格式不正确")
    queue_name = body.get("queue") if body.get("queue") in ("local", "remote") else "remote"
    raw_total = body.get("total")
    total = int(raw_total) if isinstance(raw_total, int) and raw_total > 0 else None
    raw_lines = body.get("lines")
    lines = [str(x)[:500] for x in raw_lines[:50]] if isinstance(raw_lines, list) else None
    job = manager().start_external(
        kind,
        title.strip(),
        raw_argv[:20],
        project,
        queue_name=queue_name,
        total=total,
        lines=lines,
    )
    return ok(job.public(), 201)


@handle
async def job_external_update(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError("请求体格式不正确")
    status = body.get("status")
    if status is not None and status not in ("succeeded", "failed", "cancelled"):
        raise ValueError("无效的外部任务状态")
    raw_lines = body.get("lines")
    lines = [str(x)[:500] for x in raw_lines[:50]] if isinstance(raw_lines, list) else None
    raw_prog = body.get("progress")
    progress = (
        [int(raw_prog[0]), int(raw_prog[1])]
        if isinstance(raw_prog, list) and len(raw_prog) == 2 and all(isinstance(n, int) for n in raw_prog)
        else None
    )
    stage = body.get("stage") if isinstance(body.get("stage"), str) else None
    try:
        job = manager().update_external(
            request.path_params["id"],
            lines=lines,
            progress=progress,
            stage=stage,
            status=status,
        )
    except KeyError:
        raise P.NotFound("任务不存在")
    return ok(job.public())


@handle
async def job_detail(request: Request):
    try:
        job = manager().get(request.path_params["id"])
    except KeyError:
        raise P.NotFound("任务不存在")
    with_lines = request.query_params.get("lines") != "0"
    if with_lines:
        manager().load_lines(job)
    detail = job.public(with_lines=with_lines)
    if with_lines:
        detail['prompts'] = prompt_trace.entries(job.id)
    return ok(detail)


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


@handle
async def quick_images(request: Request):
    items = LAB.list_items()
    return ok({'directory': items['directory'], 'filenames': items['images']})


@handle
async def download_quick_image(request: Request):
    name = request.path_params['name']
    if not LAB.QUICK_IMAGE_RE.fullmatch(name):
        raise P.NotFound('试图原图不存在')
    path, mime = LAB.resolve_download(name)
    return FileResponse(path, filename=name, media_type=mime)


@handle
async def lab_items(request: Request):
    return ok(await asyncio.to_thread(LAB.list_items))


@handle
async def download_lab_file(request: Request):
    path, mime = LAB.resolve_download(request.path_params['name'])
    return FileResponse(path, filename=path.name, media_type=mime)


@handle
async def delete_lab_item(request: Request):
    kind = request.path_params['kind']
    name = request.path_params['name']
    return ok(await asyncio.to_thread(LAB.delete_item, kind, name))


MAX_MASTER_VIDEO_BYTES = 1024 ** 3


@handle
async def media_master_video(request: Request):
    """仅处理单个发布包的指定成片，禁止调用方传入路径。"""
    from uuid import UUID

    pack, video = request.path_params["pack_id"], request.path_params["video_id"]
    if any(str(UUID(key)) != key for key in (pack, video)):
        raise ValueError("发布包或成片标识无效")
    rel = f"_publish/{pack}/{video}.mp4"
    target = PKG.resolve_output_rel(rel, allow_prefixes=("_publish/",), output_root=P.OUTPUT)
    if target != P.OUTPUT.resolve() / rel:
        raise ValueError("成片路径无效")
    if request.method == "DELETE":
        if target.exists() and not target.is_file():
            raise ValueError("成片路径无效")
        try:
            target.unlink(missing_ok=True)
        except OSError:
            return ok({"error": "无法清理成片文件"}, 500)
        return Response(status_code=204)

    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "video/mp4":
        return ok({"error": "仅支持 MP4 成片"}, 415)
    length = request.headers.get("content-length")
    if length is not None and int(length) > MAX_MASTER_VIDEO_BYTES:
        return ok({"error": "成片不能超过 1 GiB"}, 413)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=target.parent, suffix=".mp4") as temp:
            size = 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_MASTER_VIDEO_BYTES:
                    return ok({"error": "成片不能超过 1 GiB"}, 413)
                await asyncio.to_thread(temp.write, chunk)
            if not size or (length is not None and int(length) != size):
                raise ValueError("成片为空或上传不完整")
            temp.flush()
            info = await asyncio.to_thread(PKG.probe_publish_mp4, Path(temp.name))
            # 即使并发请求使用相同 ID 也不能覆盖已保存的成片。
            os.link(temp.name, target)
    except FileExistsError:
        return ok({"error": "成片标识已存在，请重试"}, 409)
    except OSError:
        return ok({"error": "无法保存成片，请检查磁盘空间和 FFmpeg 环境"}, 500)
    return ok({**info, "relPath": rel}, 201)


@handle
async def media_probe(request: Request):
    body = await request.json()
    rel = body.get('sourceRelPath') if isinstance(body, dict) else None
    src = PKG.resolve_output_rel(rel, output_root=P.OUTPUT)
    try:
        info = await asyncio.to_thread(PKG.probe_media, src)
    except FileNotFoundError as exc:
        raise P.NotFound(str(exc)) from exc
    return ok({**info, 'relPath': src.relative_to(P.OUTPUT.resolve()).as_posix()})


@handle
async def media_check_spec(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError('请求体格式不正确')
    src = PKG.resolve_output_rel(body.get('sourceRelPath'), output_root=P.OUTPUT)
    try:
        result = await asyncio.to_thread(PKG.check_video_spec, src, body.get('spec'))
    except FileNotFoundError as exc:
        raise P.NotFound(str(exc)) from exc
    return ok(result)


@handle
async def media_adapt_cover(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError('请求体格式不正确')
    src = PKG.resolve_output_rel(body.get('sourceRelPath'), output_root=P.OUTPUT)
    out = PKG.resolve_output_rel(body.get('outputRelPath'), allow_prefixes=('_publish/',), output_root=P.OUTPUT)
    try:
        info = await asyncio.to_thread(
            PKG.adapt_cover,
            src,
            out,
            ratio=str(body.get('ratio') or '9:16'),
            width=body.get('width'),
            height=body.get('height'),
            cover_title=str(body.get('coverTitle') or ''),
            cover_subtitle=str(body.get('coverSubtitle') or ''),
            language=str(body.get('language') or 'zh'),
            fit=str(body.get('fit') or 'cover'),
        )
    except FileNotFoundError as exc:
        raise P.NotFound(str(exc)) from exc
    rel_out = out.relative_to(P.OUTPUT.resolve()).as_posix()
    return ok({**info, 'relPath': rel_out, 'url': f'/files/{rel_out}'})


@handle
async def media_transcode_spec(request: Request):
    import uuid as _uuid

    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError('请求体格式不正确')
    src = PKG.resolve_output_rel(body.get('sourceRelPath'), output_root=P.OUTPUT)
    if not src.is_file():
        raise P.NotFound('源视频文件不存在')
    out = PKG.resolve_output_rel(body.get('outputRelPath'), allow_prefixes=('_publish/',), output_root=P.OUTPUT)
    spec = body.get('spec') if isinstance(body.get('spec'), dict) else {}
    request_id = body.get('request_id')
    if request_id is not None:
        if not isinstance(request_id, str) or _uuid.UUID(request_id).version != 4:
            raise ValueError('无效的任务提交凭据')
        request_id = str(_uuid.UUID(request_id))

    token = _uuid.uuid4().hex
    spec_rel = f'_publish/_jobs/{token}.json'
    spec_path = PKG.resolve_output_rel(spec_rel, allow_prefixes=('_publish/',), output_root=P.OUTPUT)
    spec_path.parent.mkdir(parents=True, exist_ok=True)
    spec_payload = {
        'sourceRelPath': src.relative_to(P.OUTPUT.resolve()).as_posix(),
        'outputRelPath': out.relative_to(P.OUTPUT.resolve()).as_posix(),
        'spec': spec,
    }
    spec_path.write_text(json.dumps(spec_payload, ensure_ascii=False), encoding='utf-8')
    job = manager().submit(
        'media-transcode',
        ['transcode-spec', spec_rel],
        f'发布适配 · 规格转码 {out.name}',
        f'media:{out.relative_to(P.OUTPUT.resolve()).as_posix()}',
        request_id,
    )
    return ok({
        'id': job.id,
        'status': job.status,
        'stage': job.stage,
        'progress': job.progress,
        'outputRelPath': spec_payload['outputRelPath'],
    }, 201)


async def _read_body_limited(request: Request, max_bytes: int) -> bytes | None:
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > max_bytes:
            return None
        buf.extend(chunk)
    return bytes(buf)


@handle
async def explainer_live(request: Request):
    work = EX.folder(request.path_params['scope'], request.path_params['ident'])
    action = request.path_params.get('action', 'source')
    if request.method == 'PUT':
        data = await _read_body_limited(request, LF.LIMIT)
        if data is None:
            return ok({'error': '一次录制最多 256 MB'}, 413)
        operation, args = LF.save_source, (data, request.headers.get('content-type', ''))
    else:
        if action not in ('process', 'render'):
            raise P.NotFound('无效的后期处理步骤')
        raw = await _read_body_limited(request, 4 * 1024 * 1024)
        if raw is None:
            return ok({'error': '录制时间轴过长，请分段处理'}, 413)
        body = json.loads(raw)
        if not isinstance(body, dict):
            raise ValueError('录制参数格式不正确')
        if body.get('studio') is True and request.path_params['scope'] != 'local':
            raise ValueError('个人演播室仅限本机单用户项目')
        operation, args = (LF.process if action == 'process' else LF.render), (body,)
    try:
        return ok(await asyncio.to_thread(LF.run, work, operation, *args))
    except ValueError:
        raise
    except RuntimeError as exc:
        if str(exc).startswith('本机'):
            raise ValueError(str(exc)) from exc
        raise ValueError('录制处理失败，请检查原片和可用磁盘空间') from exc
    except (KeyError, TypeError, OverflowError) as exc:
        raise ValueError('录制时间轴格式无效') from exc
    except Exception:
        return ok({'error': '本机后期处理未完成，请检查原片、模型和可用磁盘空间'}, 500)


@handle
async def explainer_segment_recording(request: Request):
    scope, ident, seg_id = (request.path_params[k] for k in ('scope', 'ident', 'seg_id'))
    EX.folder(scope, ident)
    EX.validate_seg_id(seg_id)
    data = await _read_body_limited(request, EX.MAX_RECORDING_BYTES)
    if data is None:
        return ok({'error': '录制文件不能超过 40 MB'}, 413)
    content_type = request.headers.get('content-type', '')
    return ok(await asyncio.to_thread(EX.save_segment_recording, scope, ident, seg_id, data, content_type))


@handle
async def explainer_segment_broll(request: Request):
    scope, ident, seg_id = (request.path_params[k] for k in ('scope', 'ident', 'seg_id'))
    EX.folder(scope, ident)
    EX.validate_seg_id(seg_id)
    data = await _read_body_limited(request, EX.MAX_BROLL_BYTES)
    if data is None:
        return ok({'error': '演示素材不能超过 30 MB'}, 413)
    content_type = request.headers.get('content-type', '')
    return ok(await asyncio.to_thread(EX.save_segment_broll, scope, ident, seg_id, data, content_type))


@handle
async def explainer_segment_tts(request: Request):
    scope, ident, seg_id = (request.path_params[k] for k in ('scope', 'ident', 'seg_id'))
    EX.folder(scope, ident)
    EX.validate_seg_id(seg_id)
    body = await request.json()
    return ok(await asyncio.to_thread(EX.synthesize_segment_local_tts, load_config(), scope, ident, seg_id, body))


@handle
async def explainer_segment_flow_shot_put(request: Request):
    scope, ident, seg_id, shot_id = (
        request.path_params[k] for k in ('scope', 'ident', 'seg_id', 'shot_id')
    )
    EX.folder(scope, ident)
    EX.validate_seg_id(seg_id)
    EX.flow_studio.validate_shot_id(shot_id)
    timing_raw = request.query_params.get('timing', '')
    parsed_timing = EX.flow_studio.parse_flow_timing(timing_raw)
    data = await _read_body_limited(request, EX.MAX_FLOW_SHOT_BYTES)
    if data is None:
        return ok({'error': '短镜头视频不能超过 64 MB'}, 413)
    content_type = request.headers.get('content-type', '')
    return ok(await asyncio.to_thread(
        EX.save_segment_flow_shot, scope, ident, seg_id, shot_id, data, content_type, parsed_timing,
    ))


@handle
async def explainer_segment_flow_shot_delete(request: Request):
    scope, ident, seg_id, shot_id = (
        request.path_params[k] for k in ('scope', 'ident', 'seg_id', 'shot_id')
    )
    EX.folder(scope, ident)
    EX.validate_seg_id(seg_id)
    EX.flow_studio.validate_shot_id(shot_id)
    return ok(await asyncio.to_thread(EX.delete_segment_flow_shot, scope, ident, seg_id, shot_id))


@handle
async def explainer_segment_media_delete(request: Request):
    scope, ident, seg_id, slot = (request.path_params[k] for k in ('scope', 'ident', 'seg_id', 'slot'))
    return ok(await asyncio.to_thread(EX.delete_segment_media, scope, ident, seg_id, slot))


@handle
async def explainer_avatar_portrait_put(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    data = await _read_body_limited(request, EX.MAX_AVATAR_IMAGE_BYTES)
    if data is None:
        return ok({'error': '分身人像照不能超过 10 MB'}, 413)
    content_type = request.headers.get('content-type', '')
    return ok(await asyncio.to_thread(EX.save_avatar_portrait, scope, ident, data, content_type))


@handle
async def explainer_avatar_portrait_character(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    data = await request.json()
    char_id = data.get('characterId') if isinstance(data, dict) else ''
    return ok(await asyncio.to_thread(EX.save_avatar_from_character, scope, ident, char_id))


@handle
async def explainer_avatar_local_status(request: Request):
    scope = request.path_params['scope']
    return ok(await asyncio.to_thread(EX.local_avatar_status, scope))


@handle
async def explainer_avatar_portrait_delete(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    return ok(await asyncio.to_thread(EX.delete_avatar_portrait, scope, ident))


@handle
async def explainer_avatar_base_video_put(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    data = await _read_body_limited(request, EX.MAX_AVATAR_BASE_VIDEO_BYTES)
    if data is None:
        return ok({'error': EX.AVATAR_BASE_TOO_LARGE}, 413)
    content_type = request.headers.get('content-type', 'video/mp4')
    save_default = request.query_params.get('saveDefault') in ('1', 'true', 'yes')
    return ok(await asyncio.to_thread(EX.save_avatar_base_video, scope, ident, data, content_type, save_default=save_default))


@handle
async def explainer_avatar_base_video_delete(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    return ok(await asyncio.to_thread(EX.delete_avatar_base_video, scope, ident))


@handle
async def explainer_avatar_save_default(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    return ok(await asyncio.to_thread(EX.save_default_avatar, scope, ident))


@handle
async def explainer_avatar_apply_default(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    return ok(await asyncio.to_thread(EX.apply_default_avatar, scope, ident))


async def _local_avatar_post(request: Request, *, use_latentsync: bool):
    scope, ident, seg_id = (request.path_params[k] for k in ('scope', 'ident', 'seg_id'))
    EX.folder(scope, ident)
    EX.validate_seg_id(seg_id)
    raw = await _read_body_limited(request, 4096)
    if raw is None:
        raise ValueError('本地数字分身设置过大')
    body = json.loads(raw) if raw else {}
    if not isinstance(body, dict):
        raise ValueError('本地数字分身请求格式不正确')
    return ok(await asyncio.to_thread(
        EX.generate_segment_local_avatar, scope, ident, seg_id, body.get('localAvatarOptions'),
        use_latentsync=use_latentsync,
    ))


@handle
async def explainer_segment_local_avatar_post(request: Request):
    return await _local_avatar_post(request, use_latentsync=False)


@handle
async def explainer_segment_local_latentsync_post(request: Request):
    return await _local_avatar_post(request, use_latentsync=True)


@handle
async def explainer_segment_avatar_video_put(request: Request):
    scope, ident, seg_id = (request.path_params[k] for k in ('scope', 'ident', 'seg_id'))
    EX.folder(scope, ident)
    EX.validate_seg_id(seg_id)
    data = await _read_body_limited(request, EX.MAX_AVATAR_VIDEO_BYTES)
    if data is None:
        return ok({'error': '数字分身视频不能超过 96 MB'}, 413)
    content_type = request.headers.get('content-type', 'video/mp4')
    return ok(await asyncio.to_thread(
        EX.save_segment_avatar_video, scope, ident, seg_id, data, content_type,
        preserve_voice=request.query_params.get('preserveVoice') == '1',
    ))


@handle
async def explainer_cover_source_put(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    data = await _read_body_limited(request, EX.MAX_AVATAR_IMAGE_BYTES)
    if data is None:
        return ok({'error': '封面底图不能超过 10 MB'}, 413)
    return ok(await asyncio.to_thread(EX.save_cover_source, scope, ident, data, request.headers.get('content-type', '')))


async def explainer_cover_avatars_list(request: Request):
    from .. import config
    from ..cover.brand import list_avatar_presets
    brand_dir = config.ROOT / 'output' / '_brand'
    return ok({'items': list_avatar_presets(brand_dir)})


async def explainer_cover_avatar_preset_get(request: Request):
    from .. import config
    from ..cover.brand import resolve_avatar_preset
    preset_id = request.path_params['preset_id']
    path = resolve_avatar_preset(config.ROOT / 'output' / '_brand', preset_id)
    if path is None:
        return ok({'error': '未找到对应的虚拟人头像预设'}, 404)
    return FileResponse(path, media_type='image/png', headers={'Cache-Control': 'private, max-age=3600'})


async def explainer_cover_avatar_put(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    data = await _read_body_limited(request, EX.MAX_AVATAR_IMAGE_BYTES)
    if data is None:
        return ok({'error': '封面头像不能超过 10 MB'}, 413)
    return ok(await asyncio.to_thread(EX.save_cover_avatar, scope, ident, data, request.headers.get('content-type', '')))


@handle
async def explainer_covers(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    return ok(await asyncio.to_thread(EX.generate_covers, scope, ident, await request.json()))


@handle
async def explainer_export_pack(request: Request):
    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    EX.folder(scope, ident)
    body = await request.json()
    return ok(await asyncio.to_thread(EX.export_chatcut_pack, scope, ident, body))


@handle
async def explainer_media(request: Request):
    scope, ident, asset = (request.path_params[k] for k in ('scope', 'ident', 'asset'))
    try:
        path, media_type = EX.media_file_path(scope, ident, asset)
    except FileNotFoundError as exc:
        raise P.NotFound(str(exc)) from exc
    if path.is_symlink() or not path.is_file():
        raise P.NotFound('口播媒体文件尚未生成')
    return FileResponse(path, media_type=media_type)


@handle
async def explainer_delete(request: Request):
    import shutil

    scope, ident = (request.path_params[k] for k in ('scope', 'ident'))
    work = EX.folder(scope, ident)
    if LF.busy(work) or manager().busy_prefix(f'explainer:{scope}:{ident}:'):
        raise ProjectBusy('请等待当前口播任务结束后再删除')
    if work.exists():
        shutil.rmtree(work)
    return ok({'deleted': True})


@handle
async def media_bundle(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError('请求体格式不正确')
    bundle_dir = PKG.resolve_output_rel(
        body.get('bundleRelDir'),
        allow_prefixes=('_publish/',),
        output_root=P.OUTPUT,
    )
    try:
        result = await asyncio.to_thread(PKG.build_publish_bundle_dir, bundle_dir, body, output_root=P.OUTPUT)
    except FileNotFoundError as exc:
        raise P.NotFound(str(exc)) from exc
    return ok(result)


def create_app() -> Starlette:
    (ROOT / "output").mkdir(exist_ok=True)
    api = [
        Route("/overview", overview), Route("/checks", get_checks), Route("/config", get_config),
        Route("/history", get_history),
        Route('/quick-images', quick_images),
        Route('/quick-images/{name}/download', download_quick_image),
        Route('/lab/items', lab_items),
        Route('/lab/download/{name}', download_lab_file),
        Route('/lab/items/{kind}/{name}', delete_lab_item, methods=['DELETE']),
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
        Route('/characters/{scope}/{ident}/portraits/{view}', delete_portrait, methods=['DELETE']),
        Route('/characters/{scope}/{ident}/{action}', character_job, methods=['POST']),
        Route('/character-refs', character_refs_list),
        Route('/character-refs/image', character_refs_image),
        Route('/assets/{scope}/{kind}', asset_library, methods=['GET', 'POST']),
        Route('/assets/{scope}/{kind}/{ident}', save_asset, methods=['PUT', 'DELETE']),
        Route('/assets/{scope}/scenes/{ident}/image', scene_image, methods=['PUT']),
        Route('/assets/{scope}/scenes/{ident}/image/generate', scene_image_generate, methods=['POST']),
        Route('/assets/{scope}/scenes/{ident}/jobs/{job_id}', scene_image_status),
        Route('/assets/{scope}/voices/{ident}/sample', voice_sample, methods=['POST']),
        Route('/assets/{scope}/voices/{ident}/reference', voice_reference, methods=['PUT']),
        Route('/assets/{scope}/voices/{ident}/design', voice_design, methods=['POST']),
        Route('/assets/{scope}/voices/{ident}/jobs/{job_id}', voice_sample_status),
        Route('/dance/{scope}/{ident}/reference', dance_reference, methods=['PUT']),
        Route('/dance/{scope}/{ident}/frame/{track}', dance_frame_upload, methods=['PUT']),
        Route('/dance/{scope}/{ident}/frame/{track}/brief', dance_frame_brief, methods=['POST']),
        Route('/dance/{scope}/{ident}/frame/{track}/generate', dance_frame_generate, methods=['POST']),
        Route('/dance/{scope}/{ident}/motion/{track}', dance_motion, methods=['POST']),
        Route('/dance/{scope}/{ident}/compose', dance_compose, methods=['POST']),
        Route('/dance/{scope}/{ident}/media/{asset}', dance_media),
        Route('/dance/{scope}/{ident}', dance_delete, methods=['DELETE']),
        Route('/dance-outfits', dance_outfits_list),
        Route('/dance-outfits/image', dance_outfits_image),
        Route('/dance-pool/{scope}/import-urls', dance_pool_import_urls, methods=['POST']),
        Route('/dance-pool/{scope}/import-batch/{batch_id}', dance_pool_batch_status),
        Route('/dance-pool/{scope}/{ident}/upload', dance_pool_upload, methods=['PUT']),
        Route('/dance-pool/{scope}/{ident}/promote/{project_id}', dance_pool_promote, methods=['POST']),
        Route('/dance-pool/{scope}/{ident}/media/{asset}', dance_pool_media),
        Route('/dance-pool/{scope}/{ident}', dance_pool_delete, methods=['DELETE']),
        Route("/calibrations", calibrations),
        Route('/media/master-video/{pack_id}/{video_id}', media_master_video, methods=['PUT', 'DELETE']),
        Route('/media/probe', media_probe, methods=['POST']),
        Route('/media/check-spec', media_check_spec, methods=['POST']),
        Route('/media/adapt-cover', media_adapt_cover, methods=['POST']),
        Route('/media/transcode-spec', media_transcode_spec, methods=['POST']),
        Route('/media/bundle', media_bundle, methods=['POST']),
        Route('/explainer/{scope}/avatar/local-status', explainer_avatar_local_status, methods=['GET']),
        Route('/explainer/{scope}/{ident}/avatar-portrait', explainer_avatar_portrait_put, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/avatar-portrait/character', explainer_avatar_portrait_character, methods=['POST']),
        Route('/explainer/{scope}/{ident}/avatar-portrait', explainer_avatar_portrait_delete, methods=['DELETE']),
        Route('/explainer/{scope}/{ident}/avatar-base-video', explainer_avatar_base_video_put, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/avatar-base-video', explainer_avatar_base_video_delete, methods=['DELETE']),
        Route('/explainer/{scope}/{ident}/avatar/save-default', explainer_avatar_save_default, methods=['POST']),
        Route('/explainer/{scope}/{ident}/avatar/apply-default', explainer_avatar_apply_default, methods=['POST']),
        Route('/explainer/{scope}/{ident}/live/source', explainer_live, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/live/{action}', explainer_live, methods=['POST']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/recording', explainer_segment_recording, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/avatar-video', explainer_segment_avatar_video_put, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/local-avatar', explainer_segment_local_avatar_post, methods=['POST']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/local-latentsync', explainer_segment_local_latentsync_post, methods=['POST']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/broll', explainer_segment_broll, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/tts', explainer_segment_tts, methods=['POST']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/flow-shots/{shot_id}', explainer_segment_flow_shot_put, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/flow-shots/{shot_id}', explainer_segment_flow_shot_delete, methods=['DELETE']),
        Route('/explainer/{scope}/{ident}/segments/{seg_id}/{slot}', explainer_segment_media_delete, methods=['DELETE']),
        Route('/explainer/cover-avatars', explainer_cover_avatars_list),
        Route('/explainer/cover-avatars/{preset_id}', explainer_cover_avatar_preset_get),
        Route('/explainer/{scope}/{ident}/cover-source', explainer_cover_source_put, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/cover-avatar', explainer_cover_avatar_put, methods=['PUT']),
        Route('/explainer/{scope}/{ident}/covers', explainer_covers, methods=['POST']),
        Route('/explainer/{scope}/{ident}/export-pack', explainer_export_pack, methods=['POST']),
        Route('/explainer/{scope}/{ident}/media/{asset}', explainer_media),
        Route('/explainer/{scope}/{ident}', explainer_delete, methods=['DELETE']),
        Route("/jobs", jobs_root, methods=["GET", "POST"]),
        Route("/jobs/external", job_external_start, methods=["POST"]),
        Route("/jobs/{id}/external", job_external_update, methods=["POST"]),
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

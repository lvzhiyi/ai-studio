"""任务队列：网页上点的每个操作，都变成一条 studio 命令，在子进程里排队执行。

为什么用子进程跑 CLI，而不是在 Web 服务里直接调函数：
- 复用：命令行和网页走同一条代码路径，命令行能跑的网页就能跑，报告、历史记录完全一样；
- 隔离：配音、出图这些步骤会把模型加载进进程内存，子进程结束就全部释放，Web 服务一直很轻；
- 可取消：发 SIGINT 给整个进程组，CLI 按 Ctrl+C 的逻辑收尾（已生成的文件保留、运行报告照常写）。

双轨队列：
- 本地 GPU 串行队列（self.q）：24GB 统一内存放不下两个本地大模型同时工作，保留 `.worker.lock` 串行保护；
- 远端云 API 有界并发队列（self.remote_q）：仅调用云端模型的任务不占用本地大模型显存，由信号量控制有界并发（默认 3，可通过 config.toml `[queue].remote_concurrency` 或环境变量 `STUDIO_REMOTE_CONCURRENCY` 调整）。

日志：子进程的输出逐行收进内存，并写到 output/_web/jobs/<id>.log；网页用 SSE 订阅。
"""
from __future__ import annotations

import json
import fcntl
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path

from ..config import ROOT, load_config
from .. import prompt_trace

JOBS_DIR = ROOT / "output" / "_web" / "jobs"
MAX_LINES = 5000
DEFAULT_REMOTE_CONCURRENCY = 3
DEFAULT_MAX_RETAINED_JOBS = 200
DEFAULT_RETENTION_DAYS = 14
_PROGRESS = re.compile(r"\[(\d+)/(\d+)\]")
_STAGE_HINTS = [  # 流水线日志（"[时:分:秒] 出图：……"）以这些字开头时，更新"当前在做什么"
    ("定妆照", "定妆照"), ("出图", "出图 + 质检"), ("第 ", "出图 + 质检"), ("质检", "出图 + 质检"),
    ("配音", "配音"), ("图生视频", "图生视频"), ("字幕", "字幕"), ("预览视频", "预览视频"),
    ("动作驱动", "动作驱动"), ("首帧", "生成首帧"), ("成片合成", "合成成片"),
    ("对照组", "校准"), ("正样本", "校准"),
]
_TIMESTAMP = re.compile(r"^\[\d\d:\d\d:\d\d\]\s*")
_RATE_LIMIT_RE = re.compile(r"HTTP(?:\s+Error)?\s+429\b|\b429\b.*(?:too many|rate|limit|quota)|Too Many Requests|请求受限（429）", re.IGNORECASE)
_UPSTREAM_5XX_RE = re.compile(r"HTTP(?:\s+Error)?\s+5\d\d\b|\b50[0234]\b.*(?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error)", re.IGNORECASE)
_TIMEOUT_RE = re.compile(r"\bTimeoutError\b|\btimed out\b|请求失败或超时|\bReadTimeout\b|\bConnectTimeout\b|\bConnectionResetError\b|\bRemoteDisconnected\b", re.IGNORECASE)


def _resolve_queue_int(override: int | None, env_name: str, cfg_key: str, default: int, minimum: int) -> int:
    if override is not None:
        return max(minimum, int(override))
    env_raw = os.environ.get(env_name)
    if env_raw is not None and env_raw.strip():
        try:
            val = int(env_raw.strip())
            if val >= minimum:
                return val
        except ValueError:
            pass
    try:
        cfg_val = (load_config().get("queue") or {}).get(cfg_key)
        if cfg_val is not None and not isinstance(cfg_val, bool):
            val = int(cfg_val)
            if val >= minimum:
                return val
    except Exception:
        pass
    return default


def resolve_remote_concurrency(override: int | None = None) -> int:
    """解析远端云 API 并发上限：显式参数 > 环境变量 STUDIO_REMOTE_CONCURRENCY > config.toml [queue].remote_concurrency > 默认 3。"""
    return _resolve_queue_int(override, "STUDIO_REMOTE_CONCURRENCY", "remote_concurrency", DEFAULT_REMOTE_CONCURRENCY, 1)


def resolve_max_retained_jobs(override: int | None = None) -> int:
    """解析历史任务最大保留条数：显式参数 > 环境变量 STUDIO_JOB_MAX_RETAINED > config.toml [queue].max_retained_jobs > 默认 200。"""
    return _resolve_queue_int(override, "STUDIO_JOB_MAX_RETAINED", "max_retained_jobs", DEFAULT_MAX_RETAINED_JOBS, 1)


def resolve_retention_days(override: int | None = None) -> int:
    """解析历史任务保留天数（0 表示关闭按天数清理）：显式参数 > 环境变量 STUDIO_JOB_RETENTION_DAYS > config.toml [queue].retention_days > 默认 14。"""
    return _resolve_queue_int(override, "STUDIO_JOB_RETENTION_DAYS", "retention_days", DEFAULT_RETENTION_DAYS, 0)


def classify_job_queue(kind: str, argv: list[str], media_env: dict[str, str] | None) -> str:
    """判断任务归属队列：'remote'（远端云 API 有界并发）或 'local'（本地 GPU 串行）。"""
    env = media_env or {}
    has_image = bool(env.get("STUDIO_IMAGE_GRANT"))
    has_video = bool(env.get("STUDIO_VIDEO_GRANT"))
    has_text = bool(env.get("STUDIO_TEXT_GRANT"))

    if kind in ("image", "scene-image", "vlog-opening", "dance-frame"):
        return "remote" if has_image else "local"
    if kind == "character":
        if "sample" in argv:
            return "local"
        return "remote" if has_image else "local"
    if kind in ("dance-motion", "i2v", "vlog-shot", "vlog-export", "video"):
        return "remote" if has_video else "local"
    if kind in ("tts", "vlog-variant", "calibrate", "voice-sample", "voice-design", "dance-compose", "dance-pool-import", "media-transcode"):
        return "local"
    if kind == "qa-check":
        return ("remote" if has_text else "local") if "--with-vision" in argv else "remote"
    if kind in ("qa", "plan"):
        return "remote" if has_text else "local"
    if kind == "run":
        if "--only" in argv:
            idx = argv.index("--only")
            step = argv[idx + 1] if idx + 1 < len(argv) else ""
            if step == "images":
                return "remote" if has_image else "local"
            if step == "i2v":
                return "remote" if has_video else "local"
            return "local"
        return "local"
    return "remote" if (has_image or has_video or has_text) else "local"


def classify_failure(lines: list[str]) -> tuple[str | None, bool]:
    """根据子进程末尾日志识别瞬态错误（限流 429 / 5xx / 超时），用于上层重试决策。"""
    tail = "\n".join(lines[-30:]) if lines else ""
    if not tail:
        return None, False
    if _RATE_LIMIT_RE.search(tail):
        return "rate_limit", True
    if _UPSTREAM_5XX_RE.search(tail):
        return "upstream_5xx", True
    if _TIMEOUT_RE.search(tail):
        return "timeout", True
    return None, False


@dataclass
class Job:
    id: str
    kind: str                 # run / i2v / cast / qa / plan / calibrate / image
    title: str                # 给人看的标题，比如「示例-雨夜 · 图生视频（镜头 2）」
    argv: list[str]
    project: str | None = None   # 分镜表文件名（storyboards/ 下），没有就是 None
    status: str = "queued"    # queued / running / succeeded / failed / cancelled
    created: float = field(default_factory=time.time)
    started: float | None = None
    finished: float | None = None
    returncode: int | None = None
    progress: list[int] | None = None   # [当前, 总数]
    stage: str | None = None
    lines: list[str] = field(default_factory=list, repr=False)
    cancel_requested: bool = False
    request_id: str | None = None
    remote_media: bool = False
    queue: str = "local"      # local / remote
    retryable: bool = False
    error_kind: str | None = None
    media_env: dict[str, str] = field(default_factory=dict, repr=False)

    def public(self, with_lines: bool = False) -> dict:
        d = {key: value for key, value in asdict(self).items() if key not in ('media_env', 'remote_media')}
        d.pop("lines")
        d.pop("cancel_requested")
        d.pop("request_id")
        d["command"] = "studio " + " ".join(self.argv)
        d["line_count"] = len(self.lines)
        if with_lines:
            d["lines"] = self.lines[-MAX_LINES:]
        return d


class JobManager:
    def __init__(
        self,
        python: str | None = None,
        remote_concurrency: int | None = None,
        max_retained_jobs: int | None = None,
        retention_days: int | None = None,
    ):
        self.python = python or sys.executable
        self.jobs: dict[str, Job] = {}
        self.order: list[str] = []
        self.requests: dict[str, Job] = {}
        self.q: "queue.Queue[str]" = queue.Queue()
        self.remote_q: "queue.Queue[str]" = queue.Queue()
        self.remote_concurrency = resolve_remote_concurrency(remote_concurrency)
        self.remote_semaphore = threading.Semaphore(self.remote_concurrency)
        self.max_retained_jobs = resolve_max_retained_jobs(max_retained_jobs)
        self.retention_days = resolve_retention_days(retention_days)
        self.lock = threading.RLock()
        self.proc: subprocess.Popen | None = None
        self.current: str | None = None
        self.procs: dict[str, subprocess.Popen] = {}
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        self._load_history()
        threading.Thread(target=self._worker, daemon=True, name="job-worker").start()
        threading.Thread(target=self._remote_worker, daemon=True, name="remote-job-worker").start()

    # ---------------------------------------------------------------- 提交 / 取消
    def submit(self, kind: str, argv: list[str], title: str, project: str | None = None,
               request_id: str | None = None, *, media_env: dict[str, str] | None = None,
               reference_image: tuple[bytes, str] | None = None) -> Job:
        argv = ["--llm-mode", "local", *argv]
        track = classify_job_queue(kind, argv, media_env)
        with self.lock:
            existing = self.requests.get(request_id)
            if existing:
                if (existing.kind, existing.argv[2:], existing.project) != (kind, argv[2:], project):
                    raise ValueError("任务提交凭据已用于其它操作")
                return existing
            job = Job(id=time.strftime("%m%d-%H%M%S-") + uuid.uuid4().hex, kind=kind, title=title,
                      argv=argv, project=project, request_id=request_id,
                      remote_media=bool(media_env), queue=track, media_env=media_env or {})
            if reference_image is not None:
                from .characters import save_reference
                save_reference(self._quick_reference(job), *reference_image)
                job.argv.append('--with-reference')
            try:
                self._persist(job)
            except Exception:
                self._clear_reference(job)
                raise
            self.jobs[job.id] = job
            self.order.append(job.id)
            if request_id:
                self.requests[request_id] = job
            if track == "remote":
                self.remote_q.put(job.id)
            else:
                self.q.put(job.id)
        return job

    def start_external(
        self,
        kind: str,
        title: str,
        argv: list[str],
        project: str | None = None,
        *,
        queue_name: str = "remote",
        total: int | None = None,
        lines: list[str] | None = None,
    ) -> Job:
        """登记由 Server 等外部模块直接执行的任务，使其出现在任务列表并支持日志与状态追踪。"""
        now = time.time()
        job = Job(
            id=time.strftime("%m%d-%H%M%S-") + uuid.uuid4().hex,
            kind=kind,
            title=title,
            argv=list(argv),
            project=project,
            status="running",
            created=now,
            started=now,
            progress=[0, int(total)] if total and total > 0 else None,
            queue=queue_name if queue_name in ("local", "remote") else "remote",
        )
        with self.lock:
            self.jobs[job.id] = job
            self.order.append(job.id)
            for line in lines or []:
                self._append(job, str(line)[:500])
            if total and total > 0 and job.progress is None:
                job.progress = [0, int(total)]
            self._persist(job)
        return job

    def update_external(
        self,
        job_id: str,
        *,
        lines: list[str] | None = None,
        progress: list[int] | None = None,
        stage: str | None = None,
        status: str | None = None,
    ) -> Job:
        """追加外部任务日志并更新进度或终态。"""
        with self.lock:
            job = self.jobs[job_id]
            if stage is not None:
                job.stage = str(stage)[:60] or None
            for line in lines or []:
                self._append(job, str(line)[:500])
            if progress is not None and len(progress) == 2:
                job.progress = [int(progress[0]), int(progress[1])]
            terminal = status in ("succeeded", "failed", "cancelled")
            if terminal:
                job.status = status
                job.finished = time.time()
                job.returncode = 0 if status == "succeeded" else 1
                if status == "failed":
                    job.error_kind, job.retryable = classify_failure(job.lines)
                else:
                    job.error_kind, job.retryable = None, False
            self._persist(job)
            if terminal:
                self._prune_history()
            return job

    @staticmethod
    def _quick_reference(job: Job) -> Path:
        return ROOT / 'tmp' / 'quick-references' / f'{job.id}.png'

    def _clear_reference(self, job: Job) -> None:
        if job.kind == 'image' and '--with-reference' in job.argv:
            self._quick_reference(job).unlink(missing_ok=True)
        from .. import lab
        token = lab.extract_spec_token(job.argv)
        if token:
            lab.cleanup_spec(token)

    def cancel(self, job_id: str) -> Job:
        with self.lock:
            job = self.jobs[job_id]
            if job.status == "queued":
                job.status, job.finished = "cancelled", time.time()
                job.media_env.clear()
                self._clear_reference(job)
                self._append(job, "（排队中被取消）")
                self._persist(job)
                self._prune_history()
            elif job.status == "running":
                proc = self.procs.get(job_id) or (self.proc if self.current == job_id else None)
                if proc is not None:
                    job.cancel_requested = True
                    self._append(job, "⏹ 正在取消：已生成的文件会保留……")
                    self._signal_proc(proc, signal.SIGINT)
                    threading.Timer(15, self._force_kill, args=(job_id,)).start()
        return job

    def busy(self, project: str) -> bool:
        with self.lock:
            return any(self._belongs(j, project) and j.status in ('queued', 'running') for j in self.jobs.values())

    def busy_prefix(self, prefix: str) -> bool:
        with self.lock:
            return any(isinstance(j.project, str) and j.project.startswith(prefix) and j.status in ('queued', 'running')
                       for j in self.jobs.values())

    @staticmethod
    def _belongs(job: Job, project: str) -> bool:
        if job.project == project:
            return True
        script = Path(project).with_suffix('.txt').name
        return job.kind == 'plan' and f'screenplays/{script}' in job.argv

    def delete_project(self, project: str, remove_files) -> None:
        # An old worker may still hold the lock after the web process restarts.
        with (JOBS_DIR / '.worker.lock').open('a') as gate:
            try:
                fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ProjectBusy('请等待当前执行中的任务结束，再删除项目') from None
            with self.lock:
                if self.busy(project):
                    raise ProjectBusy('请先取消或完成该项目的排队任务')
                remove_files()
                for job in list(self.jobs.values()):
                    if self._belongs(job, project):
                        self._remove_job_locked(job)

    def _remove_job_locked(self, job: Job) -> None:
        """在 self.lock 保护下彻底移除单个任务及其磁盘日志/提示快照/去重索引。"""
        (prompt_trace.DIRECTORY / f"{job.id}.jsonl").unlink(missing_ok=True)
        for suffix in ("log", "json", "tmp"):
            (JOBS_DIR / f"{job.id}.{suffix}").unlink(missing_ok=True)
        self.jobs.pop(job.id, None)
        try:
            self.order.remove(job.id)
        except ValueError:
            pass
        if job.request_id and self.requests.get(job.request_id) is job:
            self.requests.pop(job.request_id, None)

    def _prune_history(self, now: float | None = None) -> int:
        """在 self.lock 保护下按过期天数与最大保留条数清理已结束任务，永不清理 queued / running。"""
        now_ts = time.time() if now is None else now
        terminal_statuses = ("succeeded", "failed", "cancelled")
        pruned = 0
        if self.retention_days > 0:
            cutoff = now_ts - self.retention_days * 86400
            for jid in list(self.order):
                job = self.jobs.get(jid)
                if not job or job.status not in terminal_statuses:
                    continue
                ts = job.finished if job.finished is not None else job.created
                if ts < cutoff:
                    self._remove_job_locked(job)
                    pruned += 1
        terminal = [
            self.jobs[jid]
            for jid in list(self.order)
            if jid in self.jobs and self.jobs[jid].status in terminal_statuses
        ]
        excess = len(terminal) - self.max_retained_jobs
        if excess > 0:
            for job in terminal[:excess]:
                self._remove_job_locked(job)
                pruned += 1
        return pruned

    def _force_kill(self, job_id: str) -> None:
        with self.lock:
            proc = self.procs.get(job_id) or (self.proc if self.current == job_id else None)
            job = self.jobs.get(job_id)
        if job and proc and proc.poll() is None:
            self._append(job, "⏹ 15 秒没退出，强制结束")
            self._signal_proc(proc, signal.SIGKILL)

    def _signal_proc(self, proc: subprocess.Popen | None, sig: int) -> None:
        if proc is None:
            return
        try:  # 整个进程组：图生视频引擎是 studio 的子进程，也要一起停
            os.killpg(os.getpgid(proc.pid), sig)
        except (ProcessLookupError, AttributeError):
            pass

    def _signal(self, sig: int) -> None:
        self._signal_proc(self.proc, sig)

    # ---------------------------------------------------------------- 查询
    def list(self, limit: int = 50, projects: set[str] | None = None) -> list[dict]:
        with self.lock:
            jobs = (self.jobs[i] for i in reversed(self.order))
            if projects is not None:
                jobs = (job for job in jobs if job.project in projects)
            from itertools import islice
            return [job.public() for job in islice(jobs, max(0, min(limit, 500)))]

    def get(self, job_id: str) -> Job:
        with self.lock:
            return self.jobs[job_id]

    def active(self) -> dict | None:
        """正在跑的任务 + 排队数，给页面顶部的状态条用。"""
        with self.lock:
            cur = self.jobs.get(self.current) if self.current else None
            if cur is None:
                cur = next((self.jobs[jid] for jid in self.procs if jid in self.jobs), None)
            if cur is None:
                cur = next(
                    (self.jobs[jid] for jid in reversed(self.order)
                     if jid in self.jobs and self.jobs[jid].status == "running"),
                    None,
                )
            queued = sum(1 for j in self.jobs.values() if j.status == "queued")
            running_count = sum(1 for j in self.jobs.values() if j.status == "running")
            local_queued = sum(1 for j in self.jobs.values() if j.status == "queued" and j.queue == "local")
            remote_queued = sum(1 for j in self.jobs.values() if j.status == "queued" and j.queue == "remote")
            remote_running = sum(1 for j in self.jobs.values() if j.status == "running" and j.queue == "remote")
            return {
                "current": cur.public() if cur else None,
                "queued": queued,
                "running": running_count,
                "local_queued": local_queued,
                "remote_queued": remote_queued,
                "remote_running": remote_running,
                "remote_concurrency": self.remote_concurrency,
            }

    # ---------------------------------------------------------------- 执行
    def _worker(self) -> None:
        while True:
            job_id = self.q.get()
            try:
                job = self.jobs.get(job_id)
                # 子进程也持有这把锁。引擎进程被杀时，重启后的队列会等旧子进程退出。
                with (JOBS_DIR / ".worker.lock").open("a") as gate:
                    fcntl.flock(gate, fcntl.LOCK_EX)
                    if job:
                        self._execute(job, gate.fileno())
            finally:
                self.q.task_done()

    def _remote_worker(self) -> None:
        while True:
            job_id = self.remote_q.get()
            job = self.jobs.get(job_id)
            if not job:
                self.remote_q.task_done()
                continue
            self.remote_semaphore.acquire()
            try:
                t = threading.Thread(
                    target=self._run_remote_job,
                    args=(job,),
                    daemon=True,
                    name=f"remote-job-{job.id[:8]}",
                )
                t.start()
            except Exception:
                self.remote_semaphore.release()
                self.remote_q.task_done()

    def _run_remote_job(self, job: Job) -> None:
        try:
            self._execute(job, None)
        finally:
            self.remote_semaphore.release()
            self.remote_q.task_done()

    def _execute(self, job: Job, lock_fd: int | None) -> None:
        env = {**os.environ, **job.media_env, "STUDIO_WEB_JOB": "1", "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
        job.media_env.clear()
        # Old queued web jobs may still have a retired cloud/auto selection.
        env['STUDIO_PROMPT_JOB'] = job.id
        if job.kind == 'image' and '--with-reference' in job.argv:
            env['STUDIO_QUICK_REFERENCE'] = str(self._quick_reference(job))
        args = job.argv[2:] if job.argv[:1] == ["--llm-mode"] else job.argv
        cmd = [self.python, "-m", "studio.cli", "--llm-mode", "local", *args]
        proc: subprocess.Popen | None = None
        try:
            with self.lock:
                if job.status != "queued":
                    return
                job.status, job.started = "running", time.time()
                if lock_fd is not None:
                    self.current = job.id
                self._persist(job)
                self._append(job, "$ studio " + " ".join(job.argv))
                popen_kwargs: dict = dict(
                    cwd=ROOT,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    start_new_session=True,
                    bufsize=0,
                )
                if lock_fd is not None:
                    popen_kwargs["pass_fds"] = (lock_fd,)
                proc = subprocess.Popen(cmd, **popen_kwargs)
                self.procs[job.id] = proc
                if lock_fd is not None:
                    self.proc = proc
            buf = b""
            assert proc.stdout is not None
            while True:  # 按字节读，\r（进度条刷新）和 \n 都算一行结束
                chunk = proc.stdout.read(4096)
                if not chunk:
                    break
                buf += chunk
                parts = re.split(rb"\r\n|\n|\r", buf)
                buf = parts.pop()
                for p in parts:
                    self._append(job, p.decode("utf-8", "replace"))
            if buf:
                self._append(job, buf.decode("utf-8", "replace"))
            job.returncode = proc.wait()
        except Exception as e:  # 启动失败
            self._append(job, f"❌ 无法启动：{e}")
            job.returncode = -1
        with self.lock:
            job.status = "cancelled" if job.cancel_requested else ("succeeded" if job.returncode == 0 else "failed")
            job.finished = time.time()
            if job.status == "failed":
                job.error_kind, job.retryable = classify_failure(job.lines)
            else:
                job.error_kind, job.retryable = None, False
            self._clear_reference(job)
            self.procs.pop(job.id, None)
            if self.current == job.id:
                self.proc, self.current = None, None
            self._persist(job)
            self._prune_history()

    def _append(self, job: Job, line: str) -> None:
        line = line.rstrip()
        if not line:
            return
        with self.lock:
            # 进度条（tqdm）每次刷新都是一行，只保留最新那一行，避免刷屏
            if job.lines and "%|" in line and "%|" in job.lines[-1]:
                job.lines[-1] = line
            else:
                job.lines.append(line)
                with open(JOBS_DIR / f"{job.id}.log", "a", encoding="utf-8") as f:
                    f.write(line + "\n")
            if len(job.lines) > MAX_LINES:
                del job.lines[: len(job.lines) - MAX_LINES]
            ts = _TIMESTAMP.match(line)
            if ts:  # 只看带时间戳的流水线日志，而且只看开头：「预览视频：……字幕是软字幕」不能算成字幕阶段
                rest = line[ts.end():]
                for key, stage in _STAGE_HINTS:
                    if rest.startswith(key):
                        if stage != job.stage:
                            job.progress = None  # 换了阶段，上一阶段的 [i/n] 不再适用
                        job.stage = stage
                        break
            m = _PROGRESS.search(line)
            if m:
                job.progress = [int(m.group(1)), int(m.group(2))]

    # ---------------------------------------------------------------- 持久化
    def _persist(self, job: Job) -> None:
        target = JOBS_DIR / f"{job.id}.json"
        tmp = target.with_suffix(".tmp")
        tmp.write_text(json.dumps({**job.public(), "request_id": job.request_id, "remote_media": job.remote_media}, ensure_ascii=False), encoding="utf-8")
        tmp.replace(target)

    def _load_history(self) -> None:
        """载入所有任务身份供去重；只对正在看的旧任务按需读取日志。"""
        for f in JOBS_DIR.glob("*.json"):
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            queue_name = d.get("queue") or ("remote" if d.get("remote_media") else "local")
            job = Job(
                **{k: d.get(k) for k in ("id", "kind", "title", "argv", "project", "status", "created",
                                           "started", "finished", "returncode", "progress", "stage", "request_id")},
                remote_media=bool(d.get("remote_media", False)),
                queue=queue_name if queue_name in ("local", "remote") else "local",
                retryable=bool(d.get("retryable", False)),
                error_kind=d.get("error_kind"),
            )
            if job.status == "running" or (job.status == "queued" and d.get("remote_media")):
                job.status, job.finished = "failed", time.time()
                self._clear_reference(job)
                self._append(job, "（执行引擎重启，任务中断，可重试）")
                self._persist(job)
            self.jobs[job.id] = job
            if job.request_id:
                self.requests[job.request_id] = job
        self.order = sorted(self.jobs, key=lambda i: self.jobs[i].created)
        for job_id in self.order:
            if self.jobs[job_id].status == "queued":
                if self.jobs[job_id].queue == "remote":
                    self.remote_q.put(job_id)
                else:
                    self.q.put(job_id)
        with self.lock:
            self._prune_history()

    def load_lines(self, job: Job) -> None:
        with self.lock:
            log = JOBS_DIR / f"{job.id}.log"
            if job.status not in ("running", "queued") and log.exists():
                from collections import deque
                with log.open(encoding="utf-8") as source:
                    job.lines = [line.rstrip("\n") for line in deque(source, maxlen=MAX_LINES)]


def project_paths(path: Path) -> str:
    """把绝对路径转成 ROOT 相对路径（给命令行参数用，日志里更短）。"""
    try:
        return str(path.resolve().relative_to(ROOT))
    except ValueError:
        return str(path)


class ProjectBusy(Exception):
    pass

import os
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from starlette.testclient import TestClient

from studio import prompt_trace
from studio.artifacts import artifact_path
from studio.web import app as web_app
from studio.web import jobs


class JobRecoveryTest(unittest.TestCase):
    def test_remote_job_does_not_persist_grant_or_fall_back_to_local_after_restart(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(jobs, "JOBS_DIR", Path(directory)), \
                patch.object(jobs.threading.Thread, "start"):
            manager = jobs.JobManager()
            job = manager.submit("image", ["image", "茶室"], "试一张图",
                                 media_env={"STUDIO_IMAGE_GRANT": "test-private-grant"})
            self.assertEqual(job.queue, "remote")
            self.assertNotIn("media_env", job.public())
            self.assertNotIn("test-private-grant", (Path(directory) / f"{job.id}.json").read_text())
            restored = jobs.JobManager()
            self.assertEqual(restored.get(job.id).status, "failed")
            self.assertTrue(restored.q.empty())
            self.assertTrue(restored.remote_q.empty())

    def test_atomic_submission_and_queue_recovery(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(jobs, "JOBS_DIR", Path(directory)), \
                patch.object(jobs.threading.Thread, "start"):
            first = jobs.JobManager()
            request = str(uuid4())
            args = ("run", ["run", "storyboards/test.json"], "测试", "test.json", request)
            queued = first.submit(*args)
            self.assertEqual(queued.queue, "local")
            self.assertEqual(first.submit(*args).id, queued.id)
            self.assertEqual(first.q.qsize(), 1)
            interrupted = first.submit("run", args[1], "中断", "test.json", str(uuid4()))
            interrupted.status = "running"
            first._persist(interrupted)

            restored = jobs.JobManager()
            self.assertEqual(restored.q.get_nowait(), queued.id)
            self.assertTrue(restored.q.empty())
            self.assertEqual(restored.submit(*args).id, queued.id)
            self.assertEqual(restored.get(interrupted.id).status, "failed")
            with self.assertRaises(ValueError):
                restored.submit("cast", args[1], "其它操作", "test.json", request)
            restored.load_lines(restored.get(interrupted.id))
            self.assertIn("重启", restored.get(interrupted.id).lines[-1])
            self.assertNotIn("request_id", queued.public())

    def test_failed_write_does_not_publish_partial_artifact(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "shot.wav"
            with self.assertRaises(RuntimeError), artifact_path(target) as temp:
                temp.write_bytes(b"partial")
                raise RuntimeError("interrupted")
            self.assertFalse(target.exists())
            with artifact_path(target) as temp:
                temp.write_bytes(b"complete")
            self.assertEqual(target.read_bytes(), b"complete")
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_queue_classification_and_concurrency_config(self):
        self.assertEqual(jobs.classify_job_queue("vlog-shot", ["run", "a.json", "--vlog-shot", "1"],
                                                 {"STUDIO_VLOG_SHOT_PROMPT": "prompt only"}), "local")
        self.assertEqual(jobs.classify_job_queue("vlog-shot", ["run", "a.json", "--vlog-shot", "1"],
                                                 {"STUDIO_VIDEO_GRANT": "grant"}), "remote")
        self.assertEqual(jobs.classify_job_queue("run", ["run", "a.json", "--only", "audio"],
                                                 {"STUDIO_IMAGE_GRANT": "grant"}), "local")
        self.assertEqual(jobs.classify_job_queue("run", ["run", "a.json", "--only", "images"],
                                                 {"STUDIO_IMAGE_GRANT": "grant"}), "remote")
        self.assertEqual(jobs.classify_job_queue("run", ["run", "a.json"],
                                                 {"STUDIO_IMAGE_GRANT": "grant", "STUDIO_VIDEO_GRANT": "grant"}), "local")
        self.assertEqual(jobs.classify_job_queue("vlog-variant", ["run", "a.json", "--vlog-variant", "en"],
                                                 {"STUDIO_VIDEO_GRANT": "grant"}), "local")
        self.assertEqual(jobs.classify_job_queue("character", ["character", "local", "id", "sample"],
                                                 {"STUDIO_IMAGE_GRANT": "grant"}), "local")
        self.assertEqual(jobs.classify_job_queue("character", ["character", "local", "id", "portrait"],
                                                 {"STUDIO_IMAGE_GRANT": "grant"}), "remote")

        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("STUDIO_REMOTE_CONCURRENCY", None)
            with patch.object(jobs, "load_config", return_value={"queue": {"remote_concurrency": 5}}):
                self.assertEqual(jobs.resolve_remote_concurrency(), 5)
            with patch.object(jobs, "load_config", return_value={}):
                self.assertEqual(jobs.resolve_remote_concurrency(), 3)
        with patch.dict(os.environ, {"STUDIO_REMOTE_CONCURRENCY": "4"}), \
                patch.object(jobs, "load_config", return_value={"queue": {"remote_concurrency": 5}}):
            self.assertEqual(jobs.resolve_remote_concurrency(), 4)
        with patch.dict(os.environ, {"STUDIO_REMOTE_CONCURRENCY": "bad"}), \
                patch.object(jobs, "load_config", return_value={"queue": {"remote_concurrency": 6}}):
            self.assertEqual(jobs.resolve_remote_concurrency(), 6)

    def test_dual_track_concurrency_and_isolation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            jobs_dir = root / "jobs"
            fake_pkg = root / "studio"
            fake_pkg.mkdir()
            (fake_pkg / "__init__.py").write_text("", encoding="utf-8")
            (fake_pkg / "cli.py").write_text(textwrap.dedent("""\
                import os, sys, time
                from pathlib import Path

                track_dir = Path(os.environ["TEST_TRACK_DIR"])
                job_id = os.environ["STUDIO_PROMPT_JOB"]
                kind = sys.argv[3]
                if kind == "run":
                    # Wait until released by test so local worker holds .worker.lock
                    gate = track_dir / "release_local"
                    while not gate.exists():
                        time.sleep(0.02)
                elif kind == "image":
                    active_file = track_dir / f"active_{job_id}"
                    active_file.write_text("1", encoding="utf-8")
                    max_file = track_dir / "max_seen"
                    cur = len(list(track_dir.glob("active_*")))
                    prev = int(max_file.read_text()) if max_file.exists() else 0
                    if cur > prev:
                        max_file.write_text(str(cur), encoding="utf-8")
                    time.sleep(0.15)
                    active_file.unlink(missing_ok=True)
                    if os.environ.get("STUDIO_IMAGE_GRANT") == "rate-limit":
                        print("HTTP Error 429: Too Many Requests", file=sys.stderr)
                        sys.exit(1)
            """), encoding="utf-8")
            track_dir = root / "track"
            track_dir.mkdir()

            with patch.object(jobs, "JOBS_DIR", jobs_dir), \
                    patch.object(jobs, "ROOT", root), \
                    patch.dict(os.environ, {"TEST_TRACK_DIR": str(track_dir)}):
                manager = jobs.JobManager(python=sys.executable, remote_concurrency=2)
                local_job = manager.submit("run", ["run", "storyboards/local.json"], "本地任务", "local.json")
                deadline = time.time() + 5
                while manager.get(local_job.id).status != "running" and time.time() < deadline:
                    time.sleep(0.02)
                self.assertEqual(manager.get(local_job.id).status, "running")

                # While local GPU job holds .worker.lock, 4 remote jobs execute bounded to 2 concurrency
                remote_jobs = [
                    manager.submit(
                        "image",
                        ["image", f"prompt-{i}"],
                        f"远端-{i}",
                        media_env={"STUDIO_IMAGE_GRANT": "rate-limit" if i == 0 else f"grant-{i}"},
                    )
                    for i in range(4)
                ]
                deadline = time.time() + 10
                while any(manager.get(j.id).status in ("queued", "running") for j in remote_jobs) and time.time() < deadline:
                    time.sleep(0.02)

                for j in remote_jobs:
                    self.assertIn(manager.get(j.id).status, ("succeeded", "failed"))
                self.assertEqual(manager.get(remote_jobs[0].id).status, "failed")
                self.assertTrue(manager.get(remote_jobs[0].id).retryable)
                self.assertEqual(manager.get(remote_jobs[0].id).error_kind, "rate_limit")
                for j in remote_jobs[1:]:
                    self.assertEqual(manager.get(j.id).status, "succeeded")
                    self.assertFalse(manager.get(j.id).retryable)

                max_seen = int((track_dir / "max_seen").read_text())
                self.assertGreaterEqual(max_seen, 2)
                self.assertLessEqual(max_seen, 2)
                # Local job was still running the whole time!
                self.assertEqual(manager.get(local_job.id).status, "running")

                (track_dir / "release_local").write_text("go", encoding="utf-8")
                deadline = time.time() + 5
                while manager.get(local_job.id).status != "succeeded" and time.time() < deadline:
                    time.sleep(0.02)
                self.assertEqual(manager.get(local_job.id).status, "succeeded")

    def test_failure_classification(self):
        self.assertEqual(jobs.classify_failure(["❌ RuntimeError: 服务商返回 HTTP 429"]), ("rate_limit", True))
        self.assertEqual(jobs.classify_failure(["❌ HTTPError: HTTP Error 503: Service Unavailable"]), ("upstream_5xx", True))
        self.assertEqual(jobs.classify_failure(["❌ TimeoutError: timed out"]), ("timeout", True))
        self.assertEqual(jobs.classify_failure(["❌ ValueError: 缺少参考图"]), (None, False))

    def test_external_job_lifecycle(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(jobs, "JOBS_DIR", Path(directory)), \
                patch.object(jobs.threading.Thread, "start"):
            manager = jobs.JobManager()
            job = manager.start_external(
                "explainer-voice",
                "测试口播 · 配音合成（2 段）",
                ["explainer-voice", "proj-1", "volcengine_only"],
                "explainer:local:proj-1:voice",
                queue_name="remote",
                total=2,
                lines=["[12:00:00] 配音：开始合成（共 2 段）"],
            )
            self.assertEqual(job.status, "running")
            self.assertEqual(job.progress, [0, 2])
            self.assertTrue(manager.q.empty())
            self.assertTrue(manager.remote_q.empty())
            self.assertEqual(manager.active()["current"]["id"], job.id)

            manager.update_external(
                job.id,
                stage="配音",
                progress=[1, 2],
                lines=["[12:00:01] 配音：[1/2] 开篇钩子 失败：HTTP 429"],
            )
            manager.update_external(
                job.id,
                status="failed",
                lines=["[12:00:02] 配音：任务结束（本批成功 0 · 失败 1）"],
            )
            done = manager.get(job.id)
            self.assertEqual(done.status, "failed")
            self.assertEqual(done.returncode, 1)
            self.assertEqual(done.error_kind, "rate_limit")
            self.assertTrue(done.retryable)

            restored = jobs.JobManager()
            restored_job = restored.get(job.id)
            self.assertEqual(restored_job.status, "failed")
            restored.load_lines(restored_job)
            self.assertIn("HTTP 429", "\n".join(restored_job.lines))

    def test_retention_config_resolution_precedence(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("STUDIO_JOB_MAX_RETAINED", None)
            os.environ.pop("STUDIO_JOB_RETENTION_DAYS", None)
            with patch.object(jobs, "load_config", return_value={}):
                self.assertEqual(jobs.resolve_max_retained_jobs(), jobs.DEFAULT_MAX_RETAINED_JOBS)
                self.assertEqual(jobs.resolve_retention_days(), jobs.DEFAULT_RETENTION_DAYS)
            with patch.object(jobs, "load_config", return_value={"queue": {"max_retained_jobs": 50, "retention_days": 7}}):
                self.assertEqual(jobs.resolve_max_retained_jobs(), 50)
                self.assertEqual(jobs.resolve_retention_days(), 7)
            with patch.object(jobs, "load_config", return_value={"queue": {"max_retained_jobs": 0, "retention_days": -3}}):
                self.assertEqual(jobs.resolve_max_retained_jobs(), jobs.DEFAULT_MAX_RETAINED_JOBS)
                self.assertEqual(jobs.resolve_retention_days(), jobs.DEFAULT_RETENTION_DAYS)

        with patch.dict(os.environ, {"STUDIO_JOB_MAX_RETAINED": "80", "STUDIO_JOB_RETENTION_DAYS": "0"}), \
                patch.object(jobs, "load_config", return_value={"queue": {"max_retained_jobs": 50, "retention_days": 7}}):
            self.assertEqual(jobs.resolve_max_retained_jobs(), 80)
            self.assertEqual(jobs.resolve_retention_days(), 0)
            self.assertEqual(jobs.resolve_max_retained_jobs(15), 15)
            self.assertEqual(jobs.resolve_max_retained_jobs(0), 1)
            self.assertEqual(jobs.resolve_retention_days(3), 3)
            self.assertEqual(jobs.resolve_retention_days(-1), 0)

        with patch.dict(os.environ, {"STUDIO_JOB_MAX_RETAINED": "0", "STUDIO_JOB_RETENTION_DAYS": "bad"}), \
                patch.object(jobs, "load_config", return_value={"queue": {"max_retained_jobs": 42, "retention_days": 5}}):
            self.assertEqual(jobs.resolve_max_retained_jobs(), 42)
            self.assertEqual(jobs.resolve_retention_days(), 5)

    def test_count_based_pruning_cleans_artifacts_and_preserves_active_jobs(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(jobs, "JOBS_DIR", Path(directory) / "jobs"), \
                patch.object(prompt_trace, "DIRECTORY", Path(directory) / "prompts"), \
                patch.object(jobs.threading.Thread, "start"):
            prompt_trace.DIRECTORY.mkdir(parents=True, exist_ok=True)
            manager = jobs.JobManager(max_retained_jobs=2, retention_days=0)

            queued_job = manager.submit("run", ["run", "storyboards/q.json"], "排队中", "q.json", request_id="req-q")
            running_job = manager.start_external("explainer-live", "进行中", ["explainer-live"], "explainer:local:p1:live")

            j1 = manager.submit("run", ["run", "storyboards/1.json"], "任务1", "1.json", request_id="req-1")
            j2 = manager.start_external("explainer-export", "任务2", ["explainer-export"], "explainer:local:p2:export")
            j3 = manager.submit("run", ["run", "storyboards/3.json"], "任务3", "3.json", request_id="req-3")

            for j in (j1, j2, j3):
                (prompt_trace.DIRECTORY / f"{j.id}.jsonl").write_text('{"stage":"test"}\n', encoding="utf-8")
                (jobs.JOBS_DIR / f"{j.id}.log").write_text("log line\n", encoding="utf-8")
                (jobs.JOBS_DIR / f"{j.id}.tmp").write_text("tmp", encoding="utf-8")

            manager.cancel(j1.id)
            manager.update_external(j2.id, status="succeeded")
            manager.cancel(j3.id)

            self.assertNotIn(j1.id, manager.jobs)
            self.assertNotIn(j1.id, manager.order)
            self.assertNotIn("req-1", manager.requests)
            for ext in ("json", "log", "tmp"):
                self.assertFalse((jobs.JOBS_DIR / f"{j1.id}.{ext}").exists())
            self.assertFalse((prompt_trace.DIRECTORY / f"{j1.id}.jsonl").exists())

            # Reusing req-1 after pruning is allowed because requests index was cleaned.
            reused = manager.submit("run", ["run", "storyboards/new.json"], "新任务", "new.json", request_id="req-1")
            self.assertNotEqual(reused.id, j1.id)

            # Active jobs and newest 2 terminal jobs remain untouched.
            self.assertIn(queued_job.id, manager.jobs)
            self.assertIn(running_job.id, manager.jobs)
            self.assertIn(j2.id, manager.jobs)
            self.assertIn(j3.id, manager.jobs)
            self.assertTrue((jobs.JOBS_DIR / f"{j2.id}.json").exists())
            self.assertTrue((prompt_trace.DIRECTORY / f"{j2.id}.jsonl").exists())

            # Restarting with lower max_retained_jobs prunes in _load_history().
            # Note: _load_history sorts self.order by created timestamp; running_job becomes failed on restart
            # and j3 was created last among the terminal jobs, so j3 is the newest terminal job kept.
            restored = jobs.JobManager(max_retained_jobs=1, retention_days=0)
            self.assertIn(queued_job.id, restored.jobs)
            self.assertIn(reused.id, restored.jobs)
            self.assertNotIn(j2.id, restored.jobs)
            self.assertNotIn(running_job.id, restored.jobs)
            self.assertFalse((jobs.JOBS_DIR / f"{j2.id}.json").exists())
            terminal_ids = [jid for jid, job in restored.jobs.items() if job.status in ("succeeded", "failed", "cancelled")]
            self.assertEqual(terminal_ids, [j3.id])

    def test_age_based_pruning(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(jobs, "JOBS_DIR", Path(directory) / "jobs"), \
                patch.object(prompt_trace, "DIRECTORY", Path(directory) / "prompts"), \
                patch.object(jobs.threading.Thread, "start"):
            prompt_trace.DIRECTORY.mkdir(parents=True, exist_ok=True)
            now = 1_700_000_000.0
            manager = jobs.JobManager(max_retained_jobs=50, retention_days=0)

            old_done = jobs.Job(
                id="0101-000001-old-done", kind="run", title="old done", argv=["run"],
                status="succeeded", created=now - 20 * 86400, finished=now - 15 * 86400, request_id="req-old-done",
            )
            old_no_finish = jobs.Job(
                id="0101-000002-old-nofinish", kind="run", title="old fail", argv=["run"],
                status="failed", created=now - 15 * 86400, finished=None,
            )
            fresh_finish = jobs.Job(
                id="0101-000003-fresh-finish", kind="run", title="fresh cancel", argv=["run"],
                status="cancelled", created=now - 20 * 86400, finished=now - 2 * 86400,
            )
            old_queued = jobs.Job(
                id="0101-000004-old-queued", kind="run", title="old queued", argv=["run"],
                status="queued", created=now - 30 * 86400,
            )
            old_running = jobs.Job(
                id="0101-000005-old-running", kind="run", title="old running", argv=["run"],
                status="running", created=now - 30 * 86400, started=now - 30 * 86400,
            )
            for j in (old_done, old_no_finish, fresh_finish, old_queued, old_running):
                manager.jobs[j.id] = j
                manager.order.append(j.id)
                if j.request_id:
                    manager.requests[j.request_id] = j
                manager._persist(j)
                (jobs.JOBS_DIR / f"{j.id}.log").write_text("line\n", encoding="utf-8")
                (prompt_trace.DIRECTORY / f"{j.id}.jsonl").write_text("{}\n", encoding="utf-8")

            with manager.lock:
                self.assertEqual(manager._prune_history(now=now), 0)
            self.assertEqual(len(manager.jobs), 5)

            manager.retention_days = 14
            with manager.lock:
                pruned = manager._prune_history(now=now)
            self.assertEqual(pruned, 2)
            self.assertNotIn(old_done.id, manager.jobs)
            self.assertNotIn(old_no_finish.id, manager.jobs)
            self.assertNotIn("req-old-done", manager.requests)
            self.assertFalse((jobs.JOBS_DIR / f"{old_done.id}.json").exists())
            self.assertFalse((jobs.JOBS_DIR / f"{old_done.id}.log").exists())
            self.assertFalse((prompt_trace.DIRECTORY / f"{old_done.id}.jsonl").exists())

            self.assertIn(fresh_finish.id, manager.jobs)
            self.assertIn(old_queued.id, manager.jobs)
            self.assertIn(old_running.id, manager.jobs)

    def test_execute_triggers_pruning_on_completion(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            jobs_dir = root / "jobs"
            fake_pkg = root / "studio"
            fake_pkg.mkdir()
            (fake_pkg / "__init__.py").write_text("", encoding="utf-8")
            (fake_pkg / "cli.py").write_text("import sys\nprint('ok')\n", encoding="utf-8")

            with patch.object(jobs, "JOBS_DIR", jobs_dir), \
                    patch.object(jobs, "ROOT", root), \
                    patch.object(prompt_trace, "DIRECTORY", root / "prompts"):
                manager = jobs.JobManager(python=sys.executable, max_retained_jobs=1, retention_days=0)
                first = manager.start_external("explainer-live", "旧外部任务", ["explainer-live"])
                manager.update_external(first.id, status="succeeded")
                self.assertIn(first.id, manager.jobs)

                second = manager.submit("run", ["run", "storyboards/done.json"], "子进程任务", "done.json")
                deadline = time.time() + 5
                while manager.get(second.id).status in ("queued", "running") and time.time() < deadline:
                    time.sleep(0.02)
                self.assertEqual(manager.get(second.id).status, "succeeded")
                self.assertNotIn(first.id, manager.jobs)
                self.assertFalse((jobs_dir / f"{first.id}.json").exists())

    def test_external_job_start_kind_whitelist(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(jobs, "JOBS_DIR", Path(directory)):
            with patch.object(jobs.threading.Thread, "start"):
                mgr = jobs.JobManager()
            with patch.object(web_app, "jobs", mgr), \
                    TestClient(web_app.create_app()) as client:
                for kind in ("explainer-voice", "explainer-avatar", "explainer-live", "explainer-export"):
                    resp = client.post(
                        "/api/jobs/external",
                        json={"kind": kind, "title": f"测试 {kind}", "argv": [kind, "p1"], "project": f"explainer:local:p1:{kind}"},
                    )
                    self.assertEqual(resp.status_code, 201, msg=resp.text)
                    self.assertEqual(resp.json()["kind"], kind)

                bad = client.post(
                    "/api/jobs/external",
                    json={"kind": "unknown-kind", "title": "非法任务", "argv": ["unknown"]},
                )
                self.assertEqual(bad.status_code, 400)
                self.assertIn("不支持的外部任务类型", bad.json()["error"])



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

from studio.artifacts import artifact_path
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



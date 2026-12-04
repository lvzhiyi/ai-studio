import tempfile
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
            self.assertNotIn("media_env", job.public())
            self.assertNotIn("test-private-grant", (Path(directory) / f"{job.id}.json").read_text())
            restored = jobs.JobManager()
            self.assertEqual(restored.get(job.id).status, "failed")
            self.assertTrue(restored.q.empty())

    def test_atomic_submission_and_queue_recovery(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(jobs, "JOBS_DIR", Path(directory)), \
                patch.object(jobs.threading.Thread, "start"):
            first = jobs.JobManager()
            request = str(uuid4())
            args = ("run", ["run", "storyboards/test.json"], "测试", "test.json", request)
            queued = first.submit(*args)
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

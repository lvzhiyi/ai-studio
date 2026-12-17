import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from starlette.testclient import TestClient

from studio import video
from studio.web import app, projects


class PublishVideoTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.output = self.root / "output"
        self.pack_id, self.video_id = str(uuid4()), str(uuid4())
        self.url = f"/api/media/master-video/{self.pack_id}/{self.video_id}"
        self.path = f"_publish/{self.pack_id}/{self.video_id}.mp4"
        self.headers = {"content-type": "video/mp4"}
        self.enterContext(patch.object(projects, "OUTPUT", self.output))
        self.enterContext(patch.object(app, "ROOT", self.root))
        self.client = TestClient(app.create_app())
        self.addCleanup(self.client.close)

    def test_streamed_mp4_verified_then_published_without_overwriting(self):
        if not video.has_ffmpeg():
            self.skipTest("ffmpeg not available")
        sample = self.root / "source.mp4"
        subprocess.run([
            "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=25",
            "-t", "0.4", "-c:v", "libx264", str(sample),
        ], check=True)
        body = sample.read_bytes()
        uploaded = self.client.put(self.url, headers=self.headers, content=iter([body[:48], body[48:]]))
        self.assertEqual(uploaded.status_code, 201, uploaded.text)
        probe = uploaded.json()
        self.assertEqual(probe["kind"], "video")
        self.assertEqual((probe["width"], probe["height"]), (160, 90))
        self.assertEqual(probe["sizeBytes"], len(body))
        self.assertEqual(probe["relPath"], self.path)
        self.assertEqual(self.client.get(f"/files/{self.path}").content, body)
        self.assertEqual(self.client.put(self.url, headers=self.headers, content=body).status_code, 409)
        self.assertEqual((self.output / self.path).read_bytes(), body)
        self.assertEqual(list((self.output / self.path).parent.iterdir()), [self.output / self.path])

    def test_invalid_type_forged_mp4_empty_and_oversize_are_not_saved(self):
        self.assertEqual(self.client.put(self.url, content=b"no type").status_code, 415)
        for body in (b"", b"wrong", b"\x00\x00\x00\x18ftypisom invalid", b"\x00\x00\x00\x18ftypqt  "):
            with self.subTest(body=body):
                self.assertEqual(self.client.put(self.url, headers=self.headers, content=body).status_code, 400)
        with patch.object(app, "MAX_MASTER_VIDEO_BYTES", 8):
            for content in (b"oversized", iter([b"first", b"second"])):
                self.assertEqual(self.client.put(self.url, headers=self.headers, content=content).status_code, 413)
        self.assertFalse(any(path.is_file() for path in self.output.rglob("*")))

    def test_audio_only_and_wrong_paths_are_rejected(self):
        invalid = self.url.replace(self.video_id, "not-a-uuid")
        self.assertEqual(self.client.put(invalid, headers=self.headers, content=b"invalid").status_code, 400)
        if not video.has_ffmpeg():
            self.skipTest("ffmpeg not available")
        sample = self.root / "audio.mp4"
        subprocess.run([
            "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440",
            "-t", "0.4", "-c:a", "aac", str(sample),
        ], check=True)
        response = self.client.put(self.url, headers=self.headers, content=sample.read_bytes())
        self.assertEqual(response.status_code, 400)
        self.assertIn("视频轨", response.json()["error"])
        self.assertFalse(any(path.is_file() for path in self.output.rglob("*")))

    def test_symlinked_publish_root_rejected(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.output / "_publish").symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.client.put(self.url, headers=self.headers, content=b"hello").status_code, 400)
        self.assertEqual(self.client.delete(self.url).status_code, 400)
        self.assertFalse(list(outside.iterdir()))

    def test_delete_exact_video_id_is_idempotent_and_preserves_other_assets(self):
        target = self.output / self.path
        target.parent.mkdir(parents=True)
        target.write_bytes(b"old")
        current = target.with_name(f"{uuid4()}.mp4")
        current.write_bytes(b"current")
        other = target.parent.parent / str(uuid4()) / target.name
        other.parent.mkdir()
        other.write_bytes(b"other")
        for _ in range(2):
            self.assertEqual(self.client.delete(self.url).status_code, 204)
            self.assertFalse(target.exists())
            self.assertEqual(current.read_bytes(), b"current")
            self.assertEqual(other.read_bytes(), b"other")

    def test_delete_refuses_non_uuid_paths_directories_and_symlinks(self):
        target = self.output / self.path
        target.mkdir(parents=True)
        self.assertEqual(self.client.delete(self.url).status_code, 400)
        self.assertTrue(target.is_dir())
        target.rmdir()
        for key in (self.pack_id, self.video_id):
            self.assertEqual(self.client.delete(self.url.replace(key, "invalid")).status_code, 400)
        source = self.output / "source.mp4"
        source.write_bytes(b"source")
        target.symlink_to(source)
        self.assertEqual(self.client.delete(self.url).status_code, 400)
        self.assertTrue(target.is_symlink())
        self.assertEqual(source.read_bytes(), b"source")

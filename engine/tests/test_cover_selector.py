import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

from studio.cover import selector


class CoverSelectorTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.segments = [{"id": "intro"}, {"id": "demo"}]
        self.enterContext(mock.patch.object(selector.face, "MODEL_DIR", self.work))
        self.enterContext(mock.patch.object(selector.face, "ensure_models", side_effect=AssertionError("禁止下载")))

    def select(self, name="auto"):
        return selector.select_sources(self.work, self.segments, name)

    def test_auto_uses_only_clean_assets_and_skips_missing_images(self):
        for name in ("cover.png", "cover_source.png", "seg_removed_broll.png", "mg.png"):
            Image.new("RGB", (32, 32), "red").save(self.work / name)
        (self.work / "aroll_merged.mp4").write_bytes(b"old")
        (self.work / "avatar_portrait.png").write_bytes(b"corrupt")
        with mock.patch.object(selector, "_best_frame", side_effect=AssertionError("不可抽合并视频")):
            empty = self.select()
            self.assertEqual(set(empty), {"portrait", "product", "metric"})
            self.assertTrue(all(item.name == "text" and item.image is None for item in empty.values()))
            Image.new("RGB", (128, 64), "white").save(self.work / "seg_demo_broll.png")
            self.assertTrue(all(item.name == "broll:demo" for item in self.select().values()))
            Image.new("RGB", (64, 64), "green").save(self.work / "avatar_portrait.png")
            (self.work / "seg_intro_rec.mp4").write_bytes(b"not needed")
            sources = self.select()
            self.assertEqual(sources["portrait"].name, "portrait")
            self.assertEqual(sources["product"].name, "broll:demo")
            self.assertEqual(sources["metric"].name, "broll:demo")

    def test_manual_source_is_shared_resized_and_versioned(self):
        path = self.work / "cover_source.png"
        Image.new("RGBA", (2400, 1200), "green").save(path)
        sources = self.select("upload")
        item = sources["portrait"]
        self.assertTrue(all(value is item for value in sources.values()))
        self.assertEqual(item.name, "upload")
        self.assertEqual(item.image.mode, "RGB")
        self.assertEqual(item.image.size, (1920, 960))
        self.assertEqual(item.faces, [])
        self.assertEqual(self.select("upload")["metric"].fingerprint, item.fingerprint)
        Image.new("RGB", (10, 10), "blue").save(path)
        self.assertNotEqual(self.select("upload")["metric"].fingerprint, item.fingerprint)

    def test_manual_source_rejects_stale_segments_invalid_paths_and_links(self):
        Image.new("RGB", (32, 32), "red").save(self.work / "seg_old_broll.png")
        (self.work / "cover_source.png").symlink_to(self.work / "seg_old_broll.png")
        self.segments.append({"id": "../demo"})
        for invalid in ("upload", "portrait", "broll:old", "recording:demo", "broll:../demo", "cover.png", None):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.select(invalid)

    def test_face_boxes_are_normalized_clipped_and_sorted(self):
        Image.new("RGB", (200, 100), "green").save(self.work / "avatar_portrait.png")
        detector = mock.Mock()
        detector.detect.return_value = (1, np.array([
            [10, 10, 20, 10, 14, 14, 24, 14, 19, 16, 14, 18, 24, 18, 0.8],
            [120, -10, 100, 90, 140, 30, 180, 30, 160, 40, 140, 60, 180, 60, 0.9],
        ]))
        with mock.patch.object(selector, "_detector", return_value=(detector, "test")):
            source = self.select("portrait")["product"]
        detector.setInputSize.assert_called_once_with((200, 100))
        self.assertEqual(source.faces, [(0.6, 0.0, 1.0, 0.8), (0.05, 0.1, 0.15, 0.2)])

    def test_unusable_local_model_and_cache_write_failure_keep_video_source(self):
        (self.work / selector.face.MODELS["detector"][0]).write_bytes(b"x" * 100_001)
        (self.work / "seg_demo_rec.mp4").write_bytes(b"video")
        (self.work / ".cover_recording.png").mkdir()
        with (
            mock.patch.object(selector.cv2, "FaceDetectorYN") as factory,
            mock.patch.object(selector, "_best_frame", return_value=Image.new("RGB", (100, 100))),
        ):
            factory.create.side_effect = selector.cv2.error("invalid model")
            result = self.select("recording:demo")["portrait"]
        self.assertEqual(result.name, "recording:demo")
        self.assertEqual(result.faces, [])

    def test_frame_scoring_prefers_sharp_exposed_front_view(self):
        black = np.zeros((100, 100, 3), dtype=np.uint8)
        flat = np.full_like(black, 128)
        sharp = flat.copy()
        sharp[::4] = 216
        sharp[2::4] = 40
        self.assertGreater(selector._score(flat, [], 0, True), selector._score(black, [], 0, True))
        self.assertGreater(selector._score(sharp, [], 0, True), selector._score(flat, [], 0, True))
        face = [(0.1, 0.1, 0.8, 0.8)]
        self.assertGreater(selector._score(sharp, face, 0, True), selector._score(sharp, face, 0.5, True))

    def test_video_cache_tracks_content_and_is_bounded_per_kind(self):
        recording = self.work / "seg_intro_rec.mp4"
        recording.write_bytes(b"abc")
        stamp = recording.stat().st_mtime_ns
        (self.work / "seg_demo_broll.mp4").write_bytes(b"demo")
        with mock.patch.object(selector, "_best_frame", return_value=Image.new("RGB", (100, 100))) as extract:
            first = self.select()
            self.assertEqual(first["portrait"].name, "recording:intro")
            self.assertEqual(first["product"].name, "broll:demo")
            self.assertEqual(extract.call_count, 2)
            self.select()
            self.assertEqual(extract.call_count, 2)
            recording.write_bytes(b"xyz")
            os.utime(recording, ns=(stamp, stamp))
            updated = self.select()
            self.assertNotEqual(updated["portrait"].fingerprint, first["portrait"].fingerprint)
            self.assertEqual(extract.call_count, 3)
            self.assertEqual(len(list(self.work.glob(".cover_*.png"))), 2)
            (self.work / ".cover_recording.png").write_bytes(b"corrupt")
            self.select("recording:intro")
            self.assertEqual(extract.call_count, 4)

    @unittest.skipUnless(shutil.which("ffmpeg"), "requires FFmpeg")
    def test_real_video_samples_multiple_frames_and_reuses_choice(self):
        path = self.work / "seg_intro_rec.mp4"
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
        ], check=True, capture_output=True)
        with mock.patch.object(selector, "_score", wraps=selector._score) as score:
            result = self.select("recording:intro")["portrait"]
            self.assertGreater(score.call_count, 1)
            self.assertLessEqual(score.call_count, selector._SAMPLES)
            self.assertEqual(result.image.size, (320, 240))
            score.reset_mock()
            self.assertEqual(self.select()["portrait"].image.tobytes(), result.image.tobytes())
            score.assert_not_called()

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from safetensors.numpy import load_file, save_file

from studio import latentsync_local as ls


class LatentSyncCacheTest(unittest.TestCase):
    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(self.tmp)
        self.base = self.root / "avatar_base.mp4"
        self.base.write_bytes(b"base")
        self.dest = self.root / ls._CACHE
        self.deadline = time.monotonic() + 60
        self.run_cli = self.enterContext(mock.patch.object(ls, "_run"))

    def _write_part(self, start, size):
        part = self.root / f"{start}.avatar"
        part.mkdir()
        (part / "manifest.json").write_text(json.dumps({
            "formatVersion": 1, "name": "part", "fps": 25, "width": 1280, "height": 720,
            "frameCount": size, "neutralFrameIdx": 0, "hasLatents512": True,
        }))
        for file, keys in ls._TEMPORAL.items():
            tensors = {k: np.arange(start, start + size, dtype=np.float16) for k in keys}
            tensors["static"] = np.array([start], dtype=np.int32)
            save_file(tensors, str(part / file))
        return part

    def test_merge_variable_length_batches_and_reuse_by_content(self):
        parts = [self._write_part(0, 8), self._write_part(8, 2)]
        ls._merge(parts, self.base, self.dest, 10, self.deadline)
        self.assertEqual(json.loads((self.dest / "manifest.json").read_text())["frameCount"], 10)
        for file, keys in ls._TEMPORAL.items():
            tensors = load_file(str(self.dest / file))
            for k in keys:
                np.testing.assert_array_equal(tensors[k], np.arange(10))
            np.testing.assert_array_equal(tensors["static"], [0])
        (self.dest / "source_frames.mov").touch()
        (self.dest / "source.sha256").write_text(ls._digest(self.base))
        self.run_cli.reset_mock()
        video = {"nb_frames": "10", "avg_frame_rate": "25/1"}
        self.assertEqual(ls._prepare(self.base, self.root, video, self.deadline), self.dest)
        self.run_cli.assert_not_called()
        self.base.write_bytes(b"next")
        self.run_cli.side_effect = ValueError("failed")
        with self.assertRaisesRegex(ValueError, "failed"):
            ls._prepare(self.base, self.root, video, self.deadline)
        self.assertTrue(self.run_cli.called)
        self.assertNotEqual((self.dest / "source.sha256").read_text(), ls._digest(self.base))
        ls.invalidate(self.root)
        self.assertFalse(self.dest.exists())
        self.assertTrue(self.base.is_file())

    def test_reject_incomplete_frames_and_missing_weights(self):
        with self.assertRaisesRegex(ValueError, "帧数"):
            ls._merge([self._write_part(0, 8)], self.base, self.dest, 10, self.deadline)
        self.assertFalse(self.dest.exists())
        with mock.patch.object(ls, "INSTALL_DIR", self.root):
            self.assertFalse(ls.status()["cached"])
            with self.assertRaises(ValueError):
                ls.render(self.base, self.root / "a.wav", self.root / "a.mp4", cache_dir=self.root)
        self.run_cli.assert_not_called()

    def test_reject_truncated_video(self):
        source = dict(width=1280, height=720)
        streams = {"video": dict(source, nb_frames="25", avg_frame_rate="25/1"), "audio": {"duration": "2.0"}}
        with mock.patch.object(ls, "_probe", return_value=streams):
            with self.assertRaisesRegex(ValueError, "音轨或帧数"):
                ls._validate_output(self.root / "out.mp4", self.root / "a.wav", source, self.deadline)

    def test_render_uses_private_worker_and_publishes_only_after_validation(self):
        audio = self.root / "audio.wav"
        out = self.root / "out.mp4"
        out.write_bytes(b"original")
        video = dict(width=1280, height=720, nb_frames="25", avg_frame_rate="25/1")
        streams = {"video": video, "audio": {"duration": "1.0"}}

        def run(args, deadline, step):
            self.assertEqual(args[1:5], ["-m", "studio.latentsync_infer", self.dest, audio])
            self.assertNotEqual(args[-1], out)
            args[-1].write_bytes(b"complete")

        self.run_cli.side_effect = run
        with (
            mock.patch.object(ls, "status", return_value={"available": True, "cached": True}),
            mock.patch.object(ls, "_prepare", return_value=self.dest),
            mock.patch.object(ls, "_probe", return_value=streams),
        ):
            video["nb_frames"] = "12"
            with self.assertRaises(ValueError):
                ls.render(self.base, audio, out, cache_dir=self.root)
            self.assertEqual(out.read_bytes(), b"original")
            video["nb_frames"] = "25"
            result = ls.render(self.base, audio, out, cache_dir=self.root)
            self.assertEqual(result["frames"], 25)
            self.assertEqual(out.read_bytes(), b"complete")


class LatentSyncInferenceTest(unittest.TestCase):
    def test_guidance_and_cache_are_reset_for_each_window(self):
        import mlx.core as mx
        from studio.latentsync_infer import _sample

        calls = []

        def model(x, t, audio, cache, reuse):
            guided = bool(np.asarray(audio)[0, 0, 0, 0])
            calls.append((t, guided, reuse))
            if reuse:
                self.assertEqual(cache, guided)
            return mx.zeros_like(x[..., :4]), guided

        conditioning = np.ones((2, 50, 384), np.float16)
        features = np.zeros((2, 64, 64, 9), np.float16)
        z = _sample(model, features, conditioning, mx.zeros((1, 1, 64, 64, 4), mx.float16))
        self.assertEqual(z.shape, (2, 64, 64, 4))
        self.assertTrue(np.isfinite(z).all())
        self.assertEqual(len(calls), 17)
        self.assertEqual([t for t, guided, reuse in calls if guided and not reuse], [901, 601, 301, 1])
        self.assertTrue(all(guided for _, guided, _ in calls[-3:]))

    def test_audio_window_survives_whisper_chunk_boundary(self):
        from studio import latentsync_audio as audio

        pcm = np.zeros(16000 * 30 + 640, np.float32)
        with (
            mock.patch.object(audio, "load_audio_16k_mono", return_value=pcm),
            mock.patch.object(audio, "_mel", return_value=None),
            mock.patch.object(audio, "WhisperEncoder") as encoder,
        ):
            encoder.return_value.side_effect = [
                np.zeros((1, 1500, 5, 384), np.float16),
                np.ones((1, 2, 5, 384), np.float16),
            ]
            encoded = audio.encode_audio(Path("a.wav"), Path("whisper.safetensors"))
        self.assertEqual(encoded.shape, (751, 50, 384))
        self.assertTrue((encoded[750, :20] == 0).all())
        self.assertTrue((encoded[750, 20:] == 1).all())

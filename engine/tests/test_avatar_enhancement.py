import shutil
import tempfile
import unittest
import uuid
import wave
from itertools import product
from pathlib import Path
from unittest import mock

import numpy as np
from starlette.testclient import TestClient

from studio import avatar_audio, avatar_local, config, explainer, latentsync_local
from studio.web import app as web_app


class AvatarEnhancementTest(unittest.TestCase):
    def test_pauses_retain_short_gaps_and_ease_back_to_rest(self):
        rate = 16000
        word = np.full(6400, 0.2, dtype=np.float32)
        silence = np.zeros(6400, dtype=np.float32)
        phrase = np.concatenate([word, silence[:1280], word])  # 80 ms 闭塞音
        audio = np.concatenate([silence, phrase, silence, word, silence])
        compact = avatar_audio.compact_pauses(audio, rate)
        expected = np.concatenate([silence[:1920], phrase, silence[:2880], word, silence[:1920]])
        self.assertTrue(np.array_equal(compact, expected))
        weights = avatar_audio.mouth_activity(audio, len(audio) // 640, 25)
        self.assertEqual((weights[0], weights[-1]), (0, 0))
        self.assertTrue((weights[10:32] == 1).all())
        self.assertTrue(1 > weights[32] > weights[33] > weights[36] == 0)
        self.assertTrue(0 < weights[40] < weights[41] < weights[42] == 1)
        self.assertTrue(np.array_equal(avatar_audio.compact_pauses(silence, rate), silence))
        self.assertTrue((avatar_audio.mouth_activity(silence, 10, 25) == 0).all())

    def test_pause_avoids_restoring_open_mouth_and_releases_short_lead_in(self):
        still = np.full((140, 160, 3), 145, dtype=np.uint8)
        lm = (80, 70, 50, 100, 110, 100)
        still[100:102, 55:105] = 26
        self.assertEqual(avatar_local._rest_confidence(still, lm), 1)
        still[95:105, 55:105] = 26
        self.assertEqual(avatar_local._rest_confidence(still, lm), 0)
        samples = np.r_[np.zeros(1920), np.full(6400, 0.2), np.zeros(1920)]
        weights = avatar_audio.mouth_activity(samples, 16, 25)
        self.assertEqual((weights[0], weights[7], weights[-1]), (0, 1, 0))

    def test_whisper_last_frame_keeps_partial_audio_and_pads_only_missing_features(self):
        import mlx.core as mx

        from studio.musetalk_mlx.whisper.audio2feature import get_whisper_chunk

        features = mx.arange(1, 65, dtype=mx.float32).reshape(1, 64, 1, 1)
        for samples, count, tail in [
            (1, 1, [0, 0, 0, 0, 1, 0, 0, 0, 0, 0]),
            (18560, 29, [53, 54, 55, 56, 57, 58, 0, 0, 0, 0]),
            (18561, 30, [55, 56, 57, 58, 59, 0, 0, 0, 0, 0]),
        ]:
            with self.subTest(samples=samples):
                chunks = get_whisper_chunk(features, samples, fps=25)
                self.assertEqual(chunks.shape, (count, 10, 1))
                self.assertTrue(np.array_equal(np.array(chunks[-1, :, 0]), tail))

    def test_enhancement_keeps_protected_pixels_and_restores_silent_face(self):
        frame = np.full((256, 256, 3), 70, dtype=np.uint8)
        generated = np.full_like(frame, 210)
        lm = (128, 144, 84, 186, 172, 186)
        mask = avatar_local.build_landmark_mouth_mask(256, 256, (0.5, 144 / 256, 0.5, 186 / 256, 88 / 256))

        def paste(activity):
            return avatar_local.paste_face_seamless(
                frame, generated, (0, 0, 256, 256), {}, lm=lm, enhance=True, activity=activity,
            )

        full = paste(1)
        self.assertTrue(np.array_equal(full[mask == 0], frame[mask == 0]))
        self.assertTrue(70 < paste(0.5)[186, 128, 0] < full[186, 128, 0])
        self.assertTrue(np.array_equal(paste(0), frame))

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_local_avatar_rebuilds_drive_from_original_wav_without_pitch_shift(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(config, "ROOT", Path(tmp)),
            mock.patch.object(explainer.C, "ROOT", Path(tmp)),
            mock.patch.object(web_app, "ROOT", Path(tmp)),
            mock.patch.object(web_app, "manager") as manager,
        ):
            manager.return_value.busy.return_value = False
            client = TestClient(web_app.create_app())
            ident = str(uuid.uuid4())
            segment = f"/api/explainer/local/{ident}/segments/hook"
            url = f"{segment}/local-avatar"
            work = explainer.folder("local", ident)
            work.mkdir(parents=True)
            (work / "avatar_base.mp4").touch()
            source = work / "seg_hook_rec.wav"
            tone = (12000 * np.sin(2 * np.pi * 440 * np.arange(14400) / 24000)).astype(np.int16)
            with wave.open(str(source), "wb") as wav:
                wav.setparams((1, 2, 24000, 0, "NONE", ""))
                wav.writeframes(tone.tobytes() + bytes(19200 * 2) + tone.tobytes())
            original = source.read_bytes()

            drives = []

            def render(_base, drive, out, **_kwargs):
                drives.append(drive.read_bytes())
                with wave.open(str(drive), "rb") as wav:
                    rate = wav.getframerate()
                    duration = wav.getnframes() / rate
                    samples = np.frombuffer(wav.readframes(rate // 4), dtype=np.int16)
                self.assertAlmostEqual(float(np.argmax(np.abs(np.fft.rfft(samples)))) * 4, 440, delta=4)
                out.write_bytes(b"render")
                return {"durationSec": duration, "hasVideo": True, "asset": out.name}

            with (
                mock.patch.object(avatar_local, "generate_local_avatar_video", side_effect=render) as generate,
                mock.patch.object(latentsync_local, "render", side_effect=render) as sync,
            ):
                opts = {"enhance": True, "shortenPauses": True, "tempo": 1.2}
                for _ in range(2):
                    response = client.post(url, json={"localAvatarOptions": opts})
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertTrue(generate.call_args.kwargs["enhance"])
                    self.assertEqual(response.json()["sourceAudioDurationSec"], 2)
                    self.assertAlmostEqual(response.json()["durationSec"], (1.2 + 0.28) / 1.2, delta=0.04)
                    self.assertEqual(source.read_bytes(), original)
                sync.assert_not_called()
                response = client.post(f"{segment}/local-latentsync", json={"localAvatarOptions": opts})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["sourceAudioDurationSec"], 2)
                self.assertEqual(response.json()["asset"], "seg_hook_rec.mp4")
                self.assertEqual(generate.call_count, 2)
                sync.assert_called_once()
                base, drive, output = sync.call_args.args
                self.assertEqual(base, work / "avatar_base.mp4")
                self.assertEqual(sync.call_args.kwargs, {"cache_dir": work})
                self.assertEqual(drives[-1], drives[0])
                self.assertNotEqual(drive, source)
                self.assertFalse(drive.exists())
                self.assertFalse(output.exists())
                self.assertEqual((work / "seg_hook_rec.mp4").read_bytes(), b"render")
                self.assertEqual(source.read_bytes(), original)
                tempo_only = {"enhance": False, "shortenPauses": False, "tempo": 1.2}
                res = client.post(url, json={"localAvatarOptions": tempo_only})
                self.assertAlmostEqual(res.json()["durationSec"], 2 / 1.2, delta=0.04)
                self.assertFalse(generate.call_args.kwargs["enhance"])
                self.assertEqual(client.post(url).json()["durationSec"], 2)
                self.assertEqual(generate.call_args.args[1], source)
                for bad in ({"tempo": True}, {"tempo": 1.26}, {"enhance": "false"}, {"shortenPauses": 0}):
                    self.assertEqual(client.post(url, json={"localAvatarOptions": bad}).status_code, 400)

    def test_stale_render_cannot_replace_newer_media(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(config, "ROOT", Path(tmp)),
            mock.patch.object(explainer.C, "ROOT", Path(tmp)),
            mock.patch.object(explainer, "_probe_streams", return_value=(False, True, 2.0)),
        ):
            ident = str(uuid.uuid4())
            work = explainer.folder("local", ident)
            work.mkdir(parents=True)
            wav, base, video = (work / name for name in ("seg_hook_rec.wav", "avatar_base.mp4", "seg_hook_rec.mp4"))
            for changed, use_latentsync in product((wav, base, video), (False, True)):
                with self.subTest(changed=changed.name, use_latentsync=use_latentsync):
                    for path in (wav, base, video):
                        path.write_bytes(b"initial")

                    def render(_base, _drive, out, **_kwargs):
                        out.write_bytes(b"stale")
                        changed.write_bytes(b"updated while rendering")
                        return {}

                    with (
                        mock.patch.object(avatar_local, "generate_local_avatar_video", side_effect=render),
                        mock.patch.object(latentsync_local, "render", side_effect=render),
                        self.assertRaisesRegex(ValueError, "已更新"),
                    ):
                        explainer.generate_segment_local_avatar("local", ident, "hook", use_latentsync=use_latentsync)
                    self.assertEqual(video.read_bytes(), b"updated while rendering" if changed == video else b"initial")


class LocalLatentSyncTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for module in (config, explainer.C, web_app):
            self.enterContext(mock.patch.object(module, "ROOT", root))
        self.manager = self.enterContext(mock.patch.object(web_app, "manager")).return_value
        self.manager.busy.return_value = False
        self.render = self.enterContext(mock.patch.object(latentsync_local, "render"))
        self.musetalk = self.enterContext(mock.patch.object(avatar_local, "generate_local_avatar_video"))
        self.probe = self.enterContext(mock.patch.object(explainer, "_probe_streams", return_value=(False, True, 60.0)))
        self.ident = str(uuid.uuid4())
        self.work = explainer.folder("local", self.ident)
        self.work.mkdir(parents=True)
        self.wav = self.work / "seg_hook_rec.wav"
        self.base = self.work / "avatar_base.mp4"
        self.video = self.work / "seg_hook_rec.mp4"
        self.wav.write_bytes(b"voice")
        self.base.write_bytes(b"base")
        self.video.write_bytes(b"previous")
        self.url = f"/api/explainer/local/{self.ident}/segments/hook/local-latentsync"
        self.client = TestClient(web_app.create_app())

    def test_requires_audio_and_dynamic_base_and_checks_original_duration(self):
        self.wav.unlink()
        self.base.unlink()
        (self.work / "avatar_portrait.png").touch()
        missing_audio = self.client.post(self.url)
        self.assertEqual(missing_audio.status_code, 400)
        self.assertIn("配音", missing_audio.json()["error"])
        self.wav.write_bytes(b"voice")
        portrait_only = self.client.post(self.url)
        self.assertEqual(portrait_only.status_code, 400)
        self.assertIn("动态底片", portrait_only.json()["error"])
        self.base.touch()
        self.probe.return_value = (False, True, 60.001)
        with mock.patch.object(avatar_audio, "prepare_audio") as prepare:
            too_long = self.client.post(self.url, json={"localAvatarOptions": {"tempo": 1.25}})
            self.assertEqual(too_long.status_code, 400)
            self.assertIn("60 秒", too_long.json()["error"])
            prepare.assert_not_called()
        self.render.assert_not_called()
        self.musetalk.assert_not_called()
        self.assertEqual(self.video.read_bytes(), b"previous")

    def test_route_rejects_invalid_options_and_busy_project_before_render(self):
        self.assertEqual(self.client.post(self.url, json=[]).status_code, 400)
        self.assertEqual(self.client.post(self.url, content=b" " * 4097).status_code, 400)
        invalid = {"localAvatarOptions": {"tempo": True}}
        self.assertEqual(self.client.post(self.url, json=invalid).status_code, 400)
        self.manager.busy.return_value = True
        self.assertEqual(self.client.post(self.url).status_code, 409)
        self.manager.busy.assert_called_with(f"explainer:local:{self.ident}:compose")
        self.render.assert_not_called()
        self.musetalk.assert_not_called()

    def test_accepts_60_seconds_and_only_replaces_video_after_success(self):
        def render(base, drive, output, *, cache_dir):
            self.assertEqual((base, drive, cache_dir), (self.base, self.wav, self.work))
            output.write_bytes(b"new")
            self.assertEqual(self.video.read_bytes(), b"previous")
            return {"asset": output.name, "durationSec": 60, "hasVideo": True}

        self.render.side_effect = render
        result = explainer.generate_segment_local_avatar("local", self.ident, "hook", use_latentsync=True)
        self.assertEqual(result["sourceAudioDurationSec"], 60)
        self.assertEqual(self.video.read_bytes(), b"new")
        self.assertEqual(self.wav.read_bytes(), b"voice")
        self.musetalk.assert_not_called()

    def test_failed_inference_discards_staged_video_without_falling_back(self):
        def render(_base, _drive, output, **_kwargs):
            output.write_bytes(b"partial")
            raise ValueError("本地 LatentSync 推理失败")

        self.render.side_effect = render
        failed = self.client.post(self.url)
        self.assertEqual(failed.status_code, 400)
        self.assertEqual(failed.json()["error"], "本地 LatentSync 推理失败")
        self.assertEqual(set(self.work.iterdir()), {self.base, self.wav, self.video})
        self.assertEqual(self.video.read_bytes(), b"previous")
        self.assertEqual(self.wav.read_bytes(), b"voice")
        self.musetalk.assert_not_called()

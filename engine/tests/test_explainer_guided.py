import shutil
import subprocess
import tempfile
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest import mock

import numpy as np
import soundfile as sf
from PIL import Image
from starlette.testclient import TestClient

from studio import config, explainer, explainer_speech, tutorial_mg
from studio.web import app as web_app


BEATS = [
    {"text": "点一下。", "tone": "action", "pauseAfterMs": 900},
    {"text": "看右边。", "tone": "reaction", "pauseAfterMs": 600},
]
CUES = [
    {"text": "点一下。", "tone": "action", "startSec": 0, "endSec": 0.6},
    {"text": "看右边。", "tone": "reaction", "startSec": 1.5, "endSec": 2.0},
]


def write_line(text, path, **_kwargs):
    sr = 24000
    count = 14400 if text == "点一下。" else 12000
    sf.write(path, 0.25 * np.sin(2 * np.pi * 440 * np.arange(count) / sr), sr)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
class GuidedExplainerTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch.object(config, "ROOT", root))
        self.ident = str(uuid.uuid4())
        self.work = explainer.folder("local", self.ident)
        self.work.mkdir(parents=True)
        self.wav = self.work / "seg_walk_rec.wav"
        self.payload = {"narration": "点一下。看右边。", "speechBeats": BEATS}
        self.voice = self.enterContext(mock.patch("studio.tts.Voice")).return_value.say
        self.voice.side_effect = write_line

    def synthesize(self):
        return explainer.synthesize_segment_local_tts({"tts": {}}, "local", self.ident, "walk", self.payload)

    def test_local_tts_delegates_tone_and_measures_actual_silence(self):
        result = self.synthesize()
        self.assertEqual(result["speechCues"], CUES)
        self.assertAlmostEqual(result["durationSec"], 2.6, places=2)
        self.assertEqual([c.args[0] for c in self.voice.call_args_list], ["点一下。", "看右边。"])
        self.assertIn("操作", self.voice.call_args_list[0].kwargs["instruct"])
        audio, sr = sf.read(self.wav)
        self.assertGreater(np.max(np.abs(audio[:int(0.6 * sr)])), .01)
        for start, end in ((.65, 1.45), (2.05, 2.55)):
            self.assertLess(np.max(np.abs(audio[round(start * sr):round(end * sr)])), .001)
        self.payload["voiceId"] = "my-voice"
        with mock.patch.object(explainer.A, "voice_snapshot", return_value={
            "mode": "clone", "ref_path": "ref.wav", "ref_text": "示例。",
        }):
            self.synthesize()
        self.assertEqual(self.voice.call_args.kwargs["ref_audio"], "ref.wav")
        self.assertNotIn("instruct", self.voice.call_args.kwargs)

    def test_failed_or_superseded_synthesis_preserves_previous_media(self):
        self.wav.write_bytes(b"old")
        video = self.wav.with_suffix(".mp4")
        video.write_bytes(b"video")

        def fail_second(text, path, **kwargs):
            if text == "看右边。":
                raise RuntimeError("synthesis failed")
            write_line(text, path)

        self.voice.side_effect = fail_second
        with self.assertRaisesRegex(RuntimeError, "synthesis failed"):
            self.synthesize()
        self.assertEqual(self.wav.read_bytes(), b"old")
        self.assertEqual(video.read_bytes(), b"video")

        def record_during_synthesis(text, path, **kwargs):
            self.wav.write_bytes(b"changed")
            write_line(text, path)

        self.voice.side_effect = record_during_synthesis
        with self.assertRaisesRegex(ValueError, "生成期间"):
            self.synthesize()
        self.assertEqual(self.wav.read_bytes(), b"changed")
        self.assertEqual(video.read_bytes(), b"video")

    def test_invalid_beats_and_malformed_cues(self):
        for bad in ([], BEATS * 5, [None], [{**BEATS[0], "tone": "bad"}],
                    [{**BEATS[0], "pauseAfterMs": -1}], [{**BEATS[0], "pauseAfterMs": 3200}]):
            with self.subTest(beats=bad), self.assertRaises(ValueError):
                explainer_speech.validate_beats(bad)
        for bad in (list(reversed(CUES)), [{**CUES[0], "startSec": float("nan")}], [None], CUES * 2):
            self.assertEqual(explainer_speech.segment_cues(bad, 2.6), [])
        self.assertEqual(tutorial_mg.reveal_times(2, 2.6, CUES), [0, 1.5])

    def test_audio_frame_padding_only_appends_silence(self):
        pcm = np.full((44101, 2), 123, dtype=np.int16)
        sf.write(self.wav, pcm, 44100)
        for _ in range(2):
            self.assertEqual(explainer_speech.pad_to_video_frame(self.wav, 30), 31 / 30)
        padded, sr = sf.read(self.wav, dtype="int16")
        self.assertEqual((len(padded), sr), (31 * 1470, 44100))
        np.testing.assert_array_equal(padded[:len(pcm)], pcm)
        self.assertFalse(padded[len(pcm):].any())

    def test_guided_cloud_avatar_uses_original_speech_and_only_pads_silent_tail(self):
        client = TestClient(web_app.create_app())
        url = f"/api/explainer/local/{self.ident}/segments/walk/avatar-video"
        mp4 = self.wav.with_suffix(".mp4")

        def upload(duration, guided=True):
            # 故意让云端连续音轨长于画面，验证检查的是视频流而非容器。
            cloud = self.work / "cloud.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=s=160x90:r=30:d={duration}",
                "-f", "lavfi", "-i", "sine=frequency=900:duration=3.2",
                "-c:v", "libx264", "-c:a", "aac", str(cloud),
            ], check=True)
            return client.put(
                url + ("?preserveVoice=1" if guided else ""), content=cloud.read_bytes(),
                headers={"content-type": "video/mp4"},
            )

        self.assertEqual(upload(2).status_code, 400)
        self.assertFalse(mp4.exists())
        self.synthesize()
        original = self.wav.read_bytes()
        for length in (2.0, 3.2):
            res = upload(length)
            self.assertEqual(res.status_code, 200, res.text)
            self.assertAlmostEqual(res.json()["durationSec"], 2.6, delta=.04)
            explainer.video.require_video_duration(mp4, 2.6)
            audio = np.frombuffer(subprocess.check_output([
                "ffmpeg", "-v", "error", "-i", str(mp4), "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1",
            ]), dtype="<f4")
            self.assertGreater(np.abs(audio[24500:30000]).max(), .01)
            self.assertLess(np.abs(audio[12000:22000]).max(), .001)
            self.assertLess(np.abs(audio[34000:39000]).max(), .001)
            self.assertEqual(self.wav.read_bytes(), original)
        prior = mp4.read_bytes()
        short = upload(1.7)
        self.assertEqual(short.status_code, 400)
        self.assertIn("发声区间", short.json()["error"])
        self.assertEqual(prior, mp4.read_bytes())
        self.assertEqual(self.wav.read_bytes(), original)
        # 经典模式沿用云端自带音轨和时长。
        self.assertAlmostEqual(upload(3.2, guided=False).json()["durationSec"], 3.2, delta=.05)

    def test_pack_preserves_cues_and_publishes_only_complete_preview(self):
        result = self.synthesize()
        # 旧视频和录屏未被当前项目引用，不能代替本次音频或出现在画面中。
        self.wav.with_suffix(".mp4").write_bytes(b"stale")
        (self.work / "seg_walk_broll.mp4").write_bytes(b"stale")
        segment = {
            "id": "walk", "visualType": "screen_walkthrough", "recordingAsset": self.wav.name,
            "screenTask": "内部拍摄备注", "cardTitle": "比较细节", "brollAsset": None,
            "speechCues": result["speechCues"], "narration": self.payload["narration"],
        }
        shutil.copyfile(self.wav, self.work / "seg_compare_rec.wav")
        compare = {
            **segment, "id": "compare", "visualType": "knowledge_graph", "recordingAsset": "seg_compare_rec.wav",
            "cardItems": ["输入", "输出"],
        }
        payload = {
            "aspectRatio": "16:9", "presentationStyle": "guided", "trimSilence": True,
            "segments": [segment, compare],
        }
        with mock.patch.object(tutorial_mg, "render_concept_visual_clip", wraps=tutorial_mg.render_concept_visual_clip) as render:
            pack = explainer.export_chatcut_pack("local", self.ident, payload)
        self.assertNotIn("内部拍摄备注", str(render.call_args.args[0].get("cardItems")))
        self.assertEqual(render.call_args.args[0]["callout"], "步骤示意")
        self.assertEqual(pack["clips"][0]["kind"], "audio")
        self.assertEqual(pack["clips"][0]["speechCues"], CUES)
        self.assertAlmostEqual(pack["totalDurationSec"], 5.2, places=2)
        self.assertIn("不要自动去静音", pack["prompt"])
        self.assertNotIn("内部拍摄备注", pack["prompt"])
        srt = Path(pack["srtPath"]).read_text(encoding="utf-8")
        self.assertIn("00:00:00,000 --> 00:00:00,600", srt)
        self.assertIn("00:00:01,500 --> 00:00:02,000", srt)
        self.assertIn("00:00:04,100 --> 00:00:04,600", srt)
        path, mime = explainer.media_file_path("local", self.ident, pack["previewAsset"])
        self.assertEqual(mime, "video/mp4")
        has_video, has_audio, duration = explainer._probe_streams(path)
        self.assertTrue(has_video and has_audio)
        self.assertAlmostEqual(duration, 5.2, delta=0.06)
        # 第一行出现后，停顿时画面稳定，到下一句开始才显示第二行。
        frames = subprocess.check_output([
            "ffmpeg", "-v", "error", "-i", pack["clips"][0]["mgAssetPath"],
            "-vf", "fps=5,crop=1200:100:460:480,scale=240:20",
            "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
        ])
        rows = np.frombuffer(frames, dtype=np.uint8).reshape(-1, 20, 240).astype(float)
        self.assertLess(np.abs(rows[4] - rows[6]).mean(), 1)
        self.assertGreater(np.abs(rows[4] - rows[-1]).mean(), 2)
        with zipfile.ZipFile(self.work / pack["zipAsset"]) as zf:
            self.assertIn("guided_preview.mp4", zf.namelist())
        segment["recordingAsset"] = None
        partial = explainer.export_chatcut_pack("local", self.ident, payload)
        self.assertNotIn("previewAsset", partial)
        self.assertEqual(partial["recordedCount"], 1)
        self.assertFalse(path.exists())

    def test_result_movie_precedes_generated_card_in_preview_and_pack(self):
        meta = self.synthesize()
        movie = self.work / "seg_walk_broll.mp4"
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=1.5",
            "-c:v", "libx264", str(movie),
        ], check=True)
        segment = {
            "id": "walk", "visualType": "concept_visual", "recordingAsset": self.wav.name,
            "cardTitle": "看这两处", "brollAsset": movie.name, "speechCues": meta["speechCues"],
            "narration": self.payload["narration"],
        }
        pack = explainer.export_chatcut_pack("local", self.ident, {
            "aspectRatio": "16:9", "presentationStyle": "guided", "segments": [segment],
        })
        self.assertIsNone(pack["clips"][0]["mgAssetPath"])
        self.assertTrue(Path(pack["clips"][0]["screenFitPath"]).is_file())
        preview, _ = explainer.media_file_path("local", self.ident, pack["previewAsset"])
        center = subprocess.check_output([
            "ffmpeg", "-v", "error", "-ss", "1", "-i", str(preview), "-frames:v", "1", "-vf", "crop=8:8",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ])
        self.assertGreater(center[0], 220)
        self.assertLess(max(center[1:3]), 30)

    def test_screen_video_result_held_after_action_and_image_fills_duration(self):
        src = self.work / "screen.mp4"
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1.5",
            "-c:v", "libx264", str(src),
        ], check=True)
        still = src.with_suffix(".png")
        Image.new("RGB", (320, 180), (160, 90, 80)).save(still)
        for path in (src, still):
            out = self.work / "fit.mp4"
            tutorial_mg.speed_fit_screen_video(path, 2.6, out, cues=CUES)
            _, audio, duration = explainer._probe_streams(out)
            self.assertFalse(audio)
            self.assertAlmostEqual(duration, 2.6, delta=0.05)
            raw = subprocess.check_output([
                "ffmpeg", "-v", "error", "-i", str(out), "-vf", "fps=5,scale=96:54",
                "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
            ])
            frames = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 54, 96).astype(float)
            self.assertLess(np.abs(frames[5] - frames[-1]).mean(), 1)
            if path == src:
                self.assertGreater(np.abs(frames[0] - frames[5]).mean(), 3)

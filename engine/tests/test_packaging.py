import json
import subprocess
import tempfile
import unittest
import uuid
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from studio import packaging, pipeline, subtitle, video
from studio.config import load_config
from studio.web import app as web_app, projects


def _make_wav(path: Path, seconds: float = 1.5, freq: float = 440.0) -> None:
    sr = 44100
    n = int(seconds * sr)
    t = np.arange(n, dtype=np.float32) / sr
    samples = (0.4 * np.sin(2 * np.pi * freq * t) * 32767).astype(np.int16)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(samples.tobytes())


class PackagingTest(unittest.TestCase):
    def test_english_split_text_preserves_word_boundaries(self):
        chunks = subtitle.split_text(
            "Good morning everyone, today I checked my empty breakfast bowl carefully.",
            max_chars=24,
            language="en",
        )
        self.assertGreaterEqual(len(chunks), 2)
        for chunk in chunks:
            self.assertLessEqual(len(chunk), 24)
            # Ensure words like "everyone" or "breakfast" were not split mid-word.
            for word in chunk.replace(",", "").replace(".", "").split():
                self.assertIn(word, "Good morning everyone today I checked my empty breakfast bowl carefully")

        cues = subtitle.build_cues([(0.0, 3.0, "Time to check if my human is up yet and ready for breakfast.")], language="en")
        self.assertGreaterEqual(len(cues), 2)

    def test_render_subtitle_cue_styles_and_safe_zone_bounds(self):
        width, height = 720, 1280
        with tempfile.TemporaryDirectory() as tmp:
            for style in packaging.SUBTITLE_STYLES:
                for zone, (lr, rr, br) in packaging.SAFE_ZONES.items():
                    out_png = Path(tmp) / f"{style}_{zone}.png"
                    x, y = packaging.render_subtitle_cue(
                        "早上好，先看看两脚兽醒了没有",
                        width,
                        height,
                        style=style,
                        safe_zone=zone,
                        language="zh",
                        out_path=out_png,
                    )
                    self.assertTrue(out_png.is_file())
                    with Image.open(out_png) as img:
                        bw, bh = img.size
                    self.assertGreaterEqual(x, int(width * lr) - 1)
                    self.assertLessEqual(x + bw, int(width * (1.0 - rr)) + 2)
                    self.assertGreaterEqual(y, 0)
                    self.assertLessEqual(y + bh, int(height * (1.0 - br)) + 2)

    def test_resolve_bgm_generates_stereo_wav_for_all_presets(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(packaging.resolve_bgm("none", 5.0, Path(tmp)))
            for preset in ("warm_lofi", "light_acoustic", "upbeat_pop", "ambient_piano"):
                wav_path = packaging.resolve_bgm(preset, 4.0, Path(tmp))
                self.assertIsNotNone(wav_path)
                assert wav_path is not None
                self.assertTrue(wav_path.is_file())
                with wave.open(str(wav_path), "rb") as w:
                    self.assertEqual(w.getnchannels(), 2)
                    self.assertEqual(w.getframerate(), 44100)
                    self.assertGreater(w.getnframes(), 44100 * 4)

    def test_apply_video_packaging_and_cover_with_ffmpeg(self):
        if not video.has_ffmpeg():
            self.skipTest("ffmpeg not available")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            img = root / "frame.png"
            Image.new("RGB", (720, 1280), (24, 60, 96)).save(img, format="PNG")
            aud = root / "line.wav"
            _make_wav(aud, seconds=1.6)
            src = root / "base.mp4"
            video.make_clip(img, aud, 2.2, src, {"width": 720, "height": 1280, "fps": 24})

            srt = root / "subtitles.srt"
            cues = [(0.1, 1.9, "今天也是认真监工的一天")]
            srt.write_text(subtitle.build_srt(cues), encoding="utf-8")

            out_mp4 = root / "packaged.mp4"
            pack = packaging.normalize_packaging(
                {
                    "hardSubtitles": True,
                    "safeZone": "douyin",
                    "subtitleStyle": "pill",
                    "bgmPreset": "warm_lofi",
                    "bgmVolume": 0.22,
                    "bgmDucking": True,
                    "generateCover": True,
                    "coverTitle": "橘座监工日记",
                    "coverSubtitle": "萌宠日常",
                }
            )
            packaging.apply_video_packaging(
                src,
                cues,
                out_mp4,
                pack,
                width=720,
                height=1280,
                duration=2.2,
                language="zh",
                srt=srt,
            )
            self.assertTrue(out_mp4.is_file())
            self.assertGreater(out_mp4.stat().st_size, 1000)

            # Extract a frame at t=0.8s and verify subtitle pixels changed from pure background (24, 60, 96).
            grab = root / "grab.png"
            r = subprocess.run(
                ["ffmpeg", "-y", "-ss", "0.8", "-i", str(out_mp4), "-frames:v", "1", str(grab)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            with Image.open(grab) as gimg:
                arr = np.asarray(gimg.convert("RGB"))
            lower_band = arr[int(1280 * 0.60):int(1280 * 0.80), int(720 * 0.05):int(720 * 0.83)]
            diff = np.abs(lower_band.astype(np.int16) - np.array([24, 60, 96], dtype=np.int16)).max(axis=-1)
            self.assertGreater(int((diff > 25).sum()), 200)

            # Generate 1080x1920 cover from opening image.
            out_dir = root / "proj"
            (out_dir / "opening").mkdir(parents=True)
            (out_dir / "opening" / "selected.png").write_bytes(img.read_bytes())
            cover = out_dir / "cover.png"
            res = packaging.generate_cover(out_dir, {"title": "橘座日记", "shots": [{"id": 1}]}, cover, pack, language="zh")
            self.assertEqual(res, cover)
            with Image.open(cover) as cimg:
                self.assertEqual(cimg.size, (1080, 1920))

    def test_vlog_export_and_variant_reuse_clips_and_preserve_primary(self):
        if not video.has_ffmpeg():
            self.skipTest("ffmpeg not available")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "storyboards").mkdir()
            (root / "output").mkdir()
            run_id = str(uuid.uuid4())
            sb_name = f"agent-run-{run_id}.json"
            sb_path = root / "storyboards" / sb_name
            sb_data = {
                "title": "橘座早饭",
                "defaults": {"voice": "Dylan", "language": "zh"},
                "packaging": {
                    "hard_subtitles": True,
                    "safe_zone": "douyin",
                    "subtitle_style": "pill",
                    "bgm_preset": "warm_lofi",
                    "bgm_volume": 0.2,
                    "bgm_ducking": True,
                    "generate_cover": True,
                    "cover_title": "早饭晚了三分钟",
                    "cover_subtitle": "萌宠日常",
                },
                "characters": {"host": {"name": "橘座", "look": "Orange tabby cat", "subject_type": "animal"}},
                "shots": [
                    {"id": 1, "duration": 2, "image": "Close up of {host}", "characters": ["host"], "line": "早上好，先看看猫碗。"},
                    {"id": 2, "duration": 2, "image": "Window POV", "characters": [], "line": ""},
                ],
            }
            sb_path.write_text(json.dumps(sb_data, ensure_ascii=False), encoding="utf-8")

            out_dir = root / "output" / "agent" / f"agent-run-{run_id}"
            (out_dir / "images").mkdir(parents=True)
            (out_dir / "audio").mkdir(parents=True)
            (out_dir / "clips").mkdir(parents=True)

            for idx, color in [(1, (80, 40, 20)), (2, (20, 70, 50))]:
                im = out_dir / "images" / f"0{idx}.png"
                Image.new("RGB", (448, 768), color).save(im, format="PNG")
                video.make_clip(im, None, 2.2, out_dir / "clips" / f"0{idx}.mp4", {"width": 448, "height": 768, "fps": 24})
            _make_wav(out_dir / "audio" / "01.wav", seconds=1.3)

            cfg = load_config()
            with (
                patch.object(pipeline, "ROOT", root),
                patch.object(packaging, "ROOT", root),
                patch.object(projects, "ROOT", root),
                patch.object(projects, "SB_DIR", root / "storyboards"),
                patch.object(projects, "OUTPUT", root / "output"),
            ):
                pipeline.run(sb_path, cfg, vlog_export=True)
                self.assertTrue((out_dir / "preview.mp4").is_file())
                self.assertTrue((out_dir / "cover.png").is_file())
                self.assertTrue((out_dir / "subtitles.srt").is_file())
                primary_size = (out_dir / "preview.mp4").stat().st_size

                projects.save_vlog_variant(
                    sb_name,
                    {
                        "language": "en",
                        "topic": "Breakfast Was Late",
                        "lines": ["Morning, checking my empty bowl.", ""],
                        "packaging": {
                            "hardSubtitles": True,
                            "safeZone": "tiktok",
                            "subtitleStyle": "bold_outline",
                            "bgmPreset": "light_acoustic",
                            "generateCover": True,
                        },
                    },
                )

                with patch("studio.tts.Voice") as voice_cls:
                    voice_cls.return_value.say.side_effect = lambda text, p, **kw: _make_wav(p, seconds=1.2)
                    pipeline.run(sb_path, cfg, vlog_variant="en")
                    self.assertEqual(voice_cls.return_value.say.call_args.kwargs.get("lang_code"), "english")

                self.assertTrue((out_dir / "variants" / "en" / "preview.mp4").is_file())
                self.assertTrue((out_dir / "variants" / "en" / "cover.png").is_file())
                self.assertIn("Morning, checking my empty bowl", (out_dir / "variants" / "en" / "subtitles.srt").read_text(encoding="utf-8"))
                self.assertEqual((out_dir / "preview.mp4").stat().st_size, primary_size)

                kind, argv, _, _ = web_app.build_job({"kind": "vlog-variant", "file": sb_name, "options": {"language": "en"}})
                self.assertEqual(kind, "vlog-variant")
                self.assertIn("--vlog-variant", argv)

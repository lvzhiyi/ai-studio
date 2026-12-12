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

    def test_adapt_cover_all_five_ratios_and_safe_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 统一底色，便于直接检查安全区边界外是否被文字/角标污染
            src_img = root / "base.png"
            base_color = (30, 80, 120)
            Image.new("RGB", (1080, 1920), base_color).save(src_img, format="PNG")

            expected_ratios = {
                "6:7": (1080, 1260),
                "3:4": (1080, 1440),
                "16:9": (1920, 1080),
                "4:3": (1200, 900),
                "9:16": (1080, 1920),
            }
            for ratio, (exp_w, exp_h) in expected_ratios.items():
                out_png = root / f"cover_{ratio.replace(':', 'x')}.png"
                meta = packaging.adapt_cover(
                    src_img,
                    out_png,
                    ratio=ratio,
                    cover_title="这是一个用于测试多比例封面安全区绝对不溢出的较长标题",
                    cover_subtitle="这是一个可能会很长的副标题角标测试",
                    language="zh",
                )
                self.assertEqual((meta["width"], meta["height"]), (exp_w, exp_h))
                self.assertEqual(meta["ratio"], ratio)
                with Image.open(out_png) as img:
                    self.assertEqual(img.size, (exp_w, exp_h))
                    arr = np.asarray(img.convert("RGB"), dtype=np.int16)

                # 左右安全边距内不允许出现亮色文字或黄色角标像素（RGB 最大通道远高于暗角后的底色）
                safe_x = max(48, int(exp_w * 0.078))
                left_margin = arr[:, : safe_x - 2]
                right_margin = arr[:, exp_w - safe_x + 2 :]
                # 暗角只会让底色变暗，若文字/角标溢出则会明显提亮超过底色 (30, 80, 120)
                self.assertLessEqual(int(left_margin[:, :, 0].max()), 45, f"{ratio} left margin overflow")
                self.assertLessEqual(int(right_margin[:, :, 0].max()), 45, f"{ratio} right margin overflow")

                # 底部安全区外同样不允许出现亮色文字
                bottom_y = int(exp_h * (0.79 if ratio == "9:16" else 0.87 if ratio in ("3:4", "6:7") else 0.90))
                bottom_margin = arr[bottom_y:, :]
                self.assertLessEqual(int(bottom_margin[:, :, 0].max()), 45, f"{ratio} bottom margin overflow")

            # 验证 fit='contain' 保留原图比例并用深色留白填充
            wide_img = root / "wide.png"
            Image.new("RGB", (1600, 900), (180, 90, 40)).save(wide_img, format="PNG")
            contain_out = root / "cover_contain.png"
            meta_c = packaging.adapt_cover(
                wide_img,
                contain_out,
                ratio="3:4",
                cover_title="留白模式测试",
                fit="contain",
            )
            self.assertEqual((meta_c["width"], meta_c["height"]), (1080, 1440))
            with Image.open(contain_out) as cimg:
                carr = np.asarray(cimg.convert("RGB"))
                # 顶部留白区应接近深色背景 (14, 16, 22) 而非拉伸原图橙红色 (180, 90, 40)
                self.assertLess(int(carr[10, 540, 0]), 40)

    def test_probe_check_transcode_bundle_and_http_routes(self):
        if not video.has_ffmpeg():
            self.skipTest("ffmpeg not available")
        from starlette.testclient import TestClient

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out_root = root / "output"
            src_dir = out_root / "agent" / "agent-run-11111111-1111-4111-8111-111111111111"
            src_dir.mkdir(parents=True)

            img = src_dir / "cover.png"
            Image.new("RGB", (720, 1280), (40, 70, 110)).save(img, format="PNG")
            aud = root / "line.wav"
            _make_wav(aud, seconds=1.5)
            src_mp4 = src_dir / "preview.mp4"
            video.make_clip(img, aud, 1.8, src_mp4, {"width": 720, "height": 1280, "fps": 24})

            probed = packaging.probe_media(src_mp4)
            self.assertEqual(probed["kind"], "video")
            self.assertEqual((probed["width"], probed["height"]), (720, 1280))

            check = packaging.check_video_spec(
                src_mp4,
                {"width": 1080, "height": 1920, "minDurationSec": 3.0},
            )
            self.assertFalse(check["passed"])
            self.assertTrue(check["needsTranscode"])
            self.assertTrue(any("时长" in item for item in check["issues"]))

            out_mp4 = out_root / "_publish" / "pack-1" / "video_1080x1920.mp4"
            transcoded = packaging.transcode_video_spec(
                src_mp4,
                out_mp4,
                {"width": 1080, "height": 1920, "fps": 30, "maxBitrateKbps": 4000, "audioSampleRate": 48000},
            )
            self.assertEqual((transcoded["width"], transcoded["height"]), (1080, 1920))
            self.assertEqual(transcoded["audioSampleRate"], 48000)

            with (
                patch.object(packaging, "ROOT", root),
                patch.object(projects, "ROOT", root),
                patch.object(projects, "OUTPUT", out_root),
                patch.object(web_app, "ROOT", root),
            ):
                client = TestClient(web_app.create_app())
                rel_video = "agent/agent-run-11111111-1111-4111-8111-111111111111/preview.mp4"

                r_probe = client.post("/api/media/probe", json={"sourceRelPath": rel_video})
                self.assertEqual(r_probe.status_code, 200)
                self.assertEqual(r_probe.json()["width"], 720)

                r_cover = client.post(
                    "/api/media/adapt-cover",
                    json={
                        "sourceRelPath": rel_video,
                        "outputRelPath": "_publish/pack-1/channels_video/cover_6x7.png",
                        "ratio": "6:7",
                        "coverTitle": "视频号封面测试",
                        "coverSubtitle": "日常切片",
                    },
                )
                self.assertEqual(r_cover.status_code, 200)
                body = r_cover.json()
                self.assertEqual((body["width"], body["height"]), (1080, 1260))
                self.assertTrue((out_root / "_publish" / "pack-1" / "channels_video" / "cover_6x7.png").is_file())

                r_bundle = client.post(
                    "/api/media/bundle",
                    json={
                        "bundleRelDir": "_publish/pack-1/bundle",
                        "manifest": {"packId": "pack-1", "title": "测试包"},
                        "masterVideoRelPath": rel_video,
                        "targets": [
                            {
                                "dirName": "01-微信视频号",
                                "copyText": "【短标题】测试标题够六个字",
                                "coverRelPath": "_publish/pack-1/channels_video/cover_6x7.png",
                                "coverFileName": "封面_6x7_1080x1260.png",
                            }
                        ],
                    },
                )
                self.assertEqual(r_bundle.status_code, 200)
                files = r_bundle.json()["files"]
                arc_paths = {f["arcPath"] for f in files}
                self.assertIn("manifest.json", arc_paths)
                self.assertIn("00-母版视频.mp4", arc_paths)
                self.assertIn("01-微信视频号/发布文案.txt", arc_paths)
                self.assertIn("01-微信视频号/封面_6x7_1080x1260.png", arc_paths)

                r_bad = client.post(
                    "/api/media/adapt-cover",
                    json={
                        "sourceRelPath": "../secret.png",
                        "outputRelPath": "_publish/pack-1/bad.png",
                        "ratio": "6:7",
                    },
                )
                self.assertEqual(r_bad.status_code, 400)

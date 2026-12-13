import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf
from PIL import Image

from studio import tutorial_mg


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
class TutorialMgTest(unittest.TestCase):
    def _probe_video(self, path: Path) -> tuple[int, int, float, bool]:
        res = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=codec_type,width,height",
                "-of",
                "json",
                str(path),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        info = json.loads(res.stdout or "{}")
        streams = info.get("streams") or []
        v_stream = next(s for s in streams if s.get("codec_type") == "video")
        has_audio = any(s.get("codec_type") == "audio" for s in streams)
        dur = float((info.get("format") or {}).get("duration") or 0.0)
        return int(v_stream["width"]), int(v_stream["height"]), dur, has_audio

    def _make_sample_video(self, path: Path, *, width: int = 1280, height: int = 720, duration: float = 1.2, with_audio: bool = False) -> Path:
        cmd = [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", f"testsrc2=s={width}x{height}:r=30:d={duration}",
        ]
        if with_audio:
            cmd += ["-f", "lavfi", "-i", f"sine=frequency=520:duration={duration}", "-shortest", "-c:a", "aac"]
        cmd += ["-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)]
        subprocess.run(cmd, check=True, capture_output=True)
        return path

    def _extract_frame(self, video_path: Path, out_png: Path, ts: float = 0.4) -> Image.Image:
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-ss", f"{ts:.2f}", "-i", str(video_path), "-frames:v", "1", str(out_png)],
            check=True,
            capture_output=True,
        )
        return Image.open(out_png).convert("RGB")

    def test_render_chapter_bumper_clip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for accent in ("lime", "cyan", "amber"):
                out = root / f"bumper_{accent}.mp4"
                tutorial_mg.render_chapter_bumper_clip("步骤 1", "快速上手核心工作流", 1.2, out, accent=accent)
                w, h, dur, _ = self._probe_video(out)
                self.assertEqual((w, h), (1920, 1080))
                self.assertAlmostEqual(dur, 1.2, delta=0.15)

    def test_render_split_agenda_clip_with_and_without_camera(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out_nocam = root / "agenda_nocam.mp4"
            tutorial_mg.render_split_agenda_clip(
                "今天这期学会 3 件事",
                ["核心原理对比", "本地一键部署", "常见避坑边界"],
                1.4,
                out_nocam,
                rec_video_path=None,
                accent="lime",
            )
            w, h, dur, _ = self._probe_video(out_nocam)
            self.assertEqual((w, h), (1920, 1080))
            self.assertAlmostEqual(dur, 1.4, delta=0.15)

            cam = self._make_sample_video(root / "cam.mp4", width=640, height=480, duration=0.8)
            out_cam = root / "agenda_cam.mp4"
            tutorial_mg.render_split_agenda_clip(
                "今天这期学会 3 件事",
                ["核心原理对比", "本地一键部署"],
                1.4,
                out_cam,
                rec_video_path=cam,
                accent="cyan",
            )
            w2, h2, dur2, _ = self._probe_video(out_cam)
            self.assertEqual((w2, h2), (1920, 1080))
            self.assertAlmostEqual(dur2, 1.4, delta=0.15)
            # Right 65% should be light #F7F8FA
            with self._extract_frame(out_cam, root / "agenda_frame.png", ts=1.0) as frame:
                px = frame.getpixel((1750, 100))
                self.assertGreater(px[0], 235)
                self.assertGreater(px[1], 235)

    def test_render_knowledge_graph_all_layouts_and_safe_zone(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nodes = [
                {"title": "输入脚本", "subtitle": "结构化拆分", "badges": ["自动"], "group": "A"},
                {"title": "图形渲染", "subtitle": "1080p@30fps", "badges": ["6 原语"], "group": "A"},
                {"title": "传统人工", "subtitle": "逐帧对齐", "badges": ["耗时"], "group": "B"},
                {"title": "导出成片", "subtitle": "6 轨工程", "badges": ["ChatCut"], "group": "B"},
            ]
            for layout in ("compare", "tree", "flow", "unlock_cards"):
                out = root / f"kg_{layout}.mp4"
                tutorial_mg.render_knowledge_graph_clip(
                    {
                        "cardTitle": f"图谱模式：{layout}",
                        "callout": "核心架构",
                        "graphLayout": layout,
                        "graphNodes": nodes,
                    },
                    1.2,
                    out,
                    accent="amber",
                )
                w, h, dur, _ = self._probe_video(out)
                self.assertEqual((w, h), (1920, 1080))
                self.assertAlmostEqual(dur, 1.2, delta=0.15)
                with self._extract_frame(out, root / f"kg_{layout}.png", ts=0.9) as frame:
                    # Bottom-left 220x220 avatar safe zone stays dark #0A0B0E (within YUV420p tolerance)
                    px = frame.getpixel((100, 960))
                    self.assertLess(max(px), 24)

            # Fallback to cardItems when graphNodes is absent
            out_fb = root / "kg_fallback.mp4"
            tutorial_mg.render_knowledge_graph_clip(
                {"cardTitle": "兜底节点", "cardItems": ["要点一", "要点二", "要点三"]},
                1.0,
                out_fb,
            )
            w, h, _, _ = self._probe_video(out_fb)
            self.assertEqual((w, h), (1920, 1080))

    def test_render_chapter_sidebar_png_and_screen_callout_png(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            chapters = [
                {"id": "ch1", "badge": "步骤 1", "title": "环境准备"},
                {"id": "ch2", "badge": "步骤 2", "title": "核心实操"},
                {"id": "ch3", "badge": "步骤 3", "title": "避坑总结"},
            ]
            sidebar_png = root / "sidebar.png"
            tutorial_mg.render_chapter_sidebar_png(chapters, "ch2", sidebar_png, accent="lime")
            with Image.open(sidebar_png) as im:
                self.assertEqual(im.mode, "RGBA")
                self.assertEqual(im.size, (1920, 1080))
                # Left 210px is opaque/semi-transparent; outside x >= 210 is fully transparent
                self.assertGreater(im.getpixel((100, 200))[3], 150)
                self.assertEqual(im.getpixel((250, 200))[3], 0)
                self.assertEqual(im.getpixel((1200, 500))[3], 0)

            callout_png = root / "callout.png"
            tutorial_mg.render_screen_callout_png(
                {"x": 0.3, "y": 0.25, "w": 0.4, "h": 0.3, "label": "点击这里"},
                "重点参数配置",
                callout_png,
                accent="cyan",
            )
            with Image.open(callout_png) as im:
                self.assertEqual(im.mode, "RGBA")
                self.assertEqual(im.size, (1920, 1080))
                # Transparent outside box/capsule, non-transparent along orange border
                self.assertEqual(im.getpixel((50, 50))[3], 0)
                arr = np.array(im)
                self.assertGreater(int(arr[:, :, 3].max()), 200)

    def test_render_concept_visual_clip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            img = root / "concept.png"
            Image.new("RGB", (1280, 720), (42, 110, 180)).save(img)

            out_img = root / "concept_img.mp4"
            tutorial_mg.render_concept_visual_clip(
                {"callout": "架构图", "cardTitle": "系统概览"},
                img,
                1.0,
                out_img,
                accent="lime",
            )
            self.assertEqual(self._probe_video(out_img)[:2], (1920, 1080))

            out_text = root / "concept_text.mp4"
            tutorial_mg.render_concept_visual_clip(
                {"callout": "结论", "cardTitle": "三点总结", "cardItems": ["更快", "更稳"]},
                None,
                1.0,
                out_text,
                accent="amber",
            )
            self.assertEqual(self._probe_video(out_text)[:2], (1920, 1080))

    def test_speed_fit_screen_video_and_circular_avatar(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Speed up 2.4s -> 1.2s (2.0x)
            scr_long = self._make_sample_video(root / "scr_long.mp4", duration=2.4)
            fit_fast = root / "fit_fast.mp4"
            tutorial_mg.speed_fit_screen_video(scr_long, 1.2, fit_fast)
            w, h, dur, has_a = self._probe_video(fit_fast)
            self.assertEqual((w, h), (1920, 1080))
            self.assertAlmostEqual(dur, 1.2, delta=0.15)
            self.assertFalse(has_a)
            with self._extract_frame(fit_fast, root / "fit_frame.png", ts=0.5) as frame:
                # Left 210px filled with #0A0B0E (within YUV420p tolerance)
                px = frame.getpixel((100, 540))
                self.assertLess(max(px), 24)

            # Slow down + freeze pad 0.6s -> 2.0s
            scr_short = self._make_sample_video(root / "scr_short.mp4", duration=0.6)
            fit_slow = root / "fit_slow.mp4"
            tutorial_mg.speed_fit_screen_video(scr_short, 2.0, fit_slow)
            w2, h2, dur2, _ = self._probe_video(fit_slow)
            self.assertEqual((w2, h2), (1920, 1080))
            self.assertAlmostEqual(dur2, 2.0, delta=0.15)

            # Circular avatar overlay preserving audio
            base = self._make_sample_video(root / "base.mp4", width=1920, height=1080, duration=1.2, with_audio=True)
            cam = self._make_sample_video(root / "cam.mp4", width=640, height=480, duration=0.8)
            av_out = root / "with_avatar.mp4"
            tutorial_mg.compose_circular_avatar_overlay(base, cam, 1.2, av_out, accent="lime")
            aw, ah, adur, ahas = self._probe_video(av_out)
            self.assertEqual((aw, ah), (1920, 1080))
            self.assertAlmostEqual(adur, 1.2, delta=0.15)
            self.assertTrue(ahas)

    def test_synthesize_sfx_track(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "sfx.wav"
            events = [
                {"time": 0.4, "kind": "pop"},
                {"time": 1.0, "kind": "whoosh"},
                {"time": 1.6, "kind": "step_chime"},
            ]
            tutorial_mg.synthesize_sfx_track(events, 2.5, out_wav)
            data, sr = sf.read(str(out_wav))
            self.assertEqual(sr, 44100)
            self.assertEqual(data.ndim, 2)
            self.assertEqual(data.shape[1], 2)
            self.assertAlmostEqual(len(data) / sr, 2.5, places=2)
            # Silent before 0.3s, energetic around each event
            self.assertAlmostEqual(float(np.max(np.abs(data[: int(0.3 * sr)]))), 0.0, places=5)
            self.assertGreater(float(np.max(np.abs(data[int(0.4 * sr) : int(0.5 * sr)]))), 0.05)
            self.assertGreater(float(np.max(np.abs(data[int(1.0 * sr) : int(1.3 * sr)]))), 0.05)
            self.assertGreater(float(np.max(np.abs(data[int(1.6 * sr) : int(2.0 * sr)]))), 0.05)


if __name__ == "__main__":
    unittest.main()

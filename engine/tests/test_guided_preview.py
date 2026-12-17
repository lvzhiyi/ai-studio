import json
import shutil
import subprocess
import tempfile
import unittest
from array import array
from io import BytesIO
from pathlib import Path

from PIL import Image

from studio import guided_preview, subtitle, tutorial_mg


def _ffmpeg(*args: str) -> bytes:
    return subprocess.run(
        ["ffmpeg", "-v", "error", "-y", *args], check=True, capture_output=True,
    ).stdout


class GuidedPreviewTest(unittest.TestCase):
    def test_unrecorded_segment_does_not_publish_a_partial_preview(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaisesRegex(ValueError, "每一段"):
                guided_preview.render_guided_preview(root, [{"kind": "none"}], root / "preview.mp4")
            self.assertFalse((root / "preview.mp4").exists())

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_render_speech_gaps_screen_camera_and_card(self):
        with tempfile.TemporaryDirectory(prefix="带练 ' ") as tmp:
            stage = Path(tmp) / "stage"
            for folder in ("mg", "broll_fit", "clips", "overlays", "sfx"):
                (stage / folder).mkdir(parents=True)
            _ffmpeg("-f", "lavfi", "-i", "sine=frequency=500:duration=0.2", "-af",
                    "apad=whole_dur=0.517", str(stage / "clips/speech.wav"))
            _ffmpeg("-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=0.55",
                    "-f", "lavfi", "-i", "sine=frequency=220:duration=0.55",
                    "-c:v", "libx264", "-c:a", "aac", str(stage / "clips/host.mp4"))
            for filename, color in (("mg/card.mp4", "blue"), ("broll_fit/demo.mp4", "lime")):
                # 素材短于配音，必须保持末帧。素材中的原声不应进入成片。
                _ffmpeg("-f", "lavfi", "-i", f"color={color}:s=320x180:r=30:d=0.16",
                        "-f", "lavfi", "-i", "sine=frequency=880:duration=0.6",
                        "-c:v", "libx264", "-c:a", "aac", str(stage / filename))
            tutorial_mg.render_chapter_sidebar_png(
                [{"id": "a", "title": "演示"}], "a", stage / "overlays/nav.png",
            )
            Image.new("RGBA", (32, 32), "yellow").save(stage / "overlays/tag.png")
            tutorial_mg.synthesize_sfx_track([{"time": 0.31, "kind": "pop"}], 2.068, stage / "sfx/sfx_track.wav")
            (stage / "subtitles.srt").write_text(
                subtitle.build_srt([(0.0, 0.2, "先看结果"), (0.517, 0.72, "再看操作")]), encoding="utf-8",
            )
            speech = {"kind": "audio", "relPath": "clips/speech.wav", "durationSec": 0.517}
            camera = {"kind": "video", "absPath": "/future/clips/host.mp4", "durationSec": 0.517}
            clips = [
                {**speech, "visualType": "screen_walkthrough", "mgAssetPath": "/future/mg/card.mp4"},
                {**camera, "pipCamera": True, "navOverlayPath": "/future/overlays/nav.png",
                 "calloutOverlayPath": "/future/overlays/tag.png",
                 "speechCues": [{"tone": "action", "startSec": 0.2}],
                 "screenFitPath": "/future/broll_fit/demo.mp4", "mgAssetPath": "/future/mg/card.mp4"},
                {**camera, "visualType": "talking_full"},
                {**speech, "visualType": "concept_visual", "mgAssetPath": "/future/mg/card.mp4"},
            ]
            out = Path(tmp) / "preview.mp4"
            guided_preview.render_guided_preview(stage, clips, out)
            probe = subprocess.run(
                ["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(out)],
                check=True, capture_output=True, text=True,
            )
            picture, audio = json.loads(probe.stdout)["streams"]
            self.assertEqual((picture["width"], picture["height"]), (1920, 1080))
            self.assertEqual((picture["codec_name"], audio["codec_name"]), ("h264", "aac"))
            self.assertEqual(int(picture["nb_frames"]), round(2.068 * 30))
            self.assertAlmostEqual(float(audio["duration"]), 2.068, delta=0.01)

            def frame(t: float) -> Image.Image:
                data = _ffmpeg("-ss", str(t), "-i", str(out), "-frames:v", "1", "-f", "image2pipe",
                               "-c:v", "png", "-")
                return Image.open(BytesIO(data)).convert("RGB")

            # 字幕根据 SRT 提前收起，留白处画面不消失。
            area = (800, 940, 1120, 1060)
            self.assertGreater(frame(0.1).crop(area).getextrema()[0][1], 210)
            hold = frame(0.43)
            self.assertLess(hold.crop(area).getextrema()[0][1], 20)
            self.assertGreater(hold.getpixel((960, 540))[2], 230)
            demo = frame(0.85)
            self.assertLess(frame(0.62).getpixel((15, 15))[0], 90)
            self.assertGreater(demo.getpixel((15, 15))[0], 230)
            self.assertGreater(demo.getpixel((960, 540))[1], 230)
            self.assertLess(demo.getpixel((30, 540))[1], 90)
            self.assertGreater(demo.getpixel((105, 962))[0], 230)
            self.assertLess(demo.getpixel((20, 875))[0], 90)
            self.assertGreater(frame(1.38).getpixel((960, 540))[0], 230)
            self.assertGreater(frame(2.0).getpixel((960, 540))[2], 230)
            samples = array("f", _ffmpeg("-i", str(out), "-ac", "1", "-ar", "16000", "-f", "f32le", "-"))

            def peak(start: float, end: float) -> float:
                return max(abs(x) for x in samples[round(start * 16000):round(end * 16000)])

            self.assertGreater(peak(0.05, 0.15), 0.05)
            self.assertLess(peak(0.23, 0.29), 0.005)
            self.assertGreater(peak(0.31, 0.36), 0.03)
            self.assertGreater(peak(0.72, 0.82), 0.05)
            self.assertLess(peak(1.90, 2.04), 0.005)
            self.assertEqual({p.name for p in Path(tmp).iterdir()}, {"preview.mp4", "stage"})

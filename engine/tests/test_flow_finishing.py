import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf
from PIL import Image

from studio import flow_finishing


class FlowFinishingTests(unittest.TestCase):
    def test_bilingual_caption_leaves_space_around_and_between_lines(self):
        with flow_finishing.bilingual_caption("视频播放时长 1.2 秒", "That's faster than playback! " * 4) as strip:
            self.assertEqual(strip.height, 116)
            self.assertLessEqual(strip.width, 1610)
            self.assertEqual(strip.getpixel((0, 0))[3], 0)
            glyphs = np.asarray(strip)[:, :, 0] > 175
            self.assertTrue(glyphs[9:57].any())
            self.assertTrue(glyphs[67:107].any())
            self.assertFalse(glyphs[:9].any() or glyphs[57:67].any() or glyphs[107:].any())
            self.assertFalse(glyphs[:, :30].any() or glyphs[:, -30:].any())

    def test_caption_preserves_units_and_disclosure_stays_separate(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "caption.png"
            for text, emphasized in [("先看右边", False), ("只用 3.02 MB", True), ("打开程序 " * 9, False)]:
                with flow_finishing.caption(text) as strip:
                    self.assertLessEqual(strip.width, 1610)
                    self.assertEqual(strip.getpixel((0, 0))[3], 0)
                    pixels = np.asarray(strip)
                    self.assertEqual(bool(((pixels[:, :, 0] > 240) & (pixels[:, :, 2] < 130)).any()), emphasized)
            flow_finishing.disclosure(dest)
            with Image.open(dest) as badge:
                self.assertEqual(badge.height, 54)
                self.assertGreater(badge.getpixel((24, 27))[3], 200)

    @unittest.skipUnless(shutil.which("ffmpeg"), "需要 FFmpeg")
    def test_music_follows_voice_length_and_fades_out(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            voice = root / "voice.wav"
            data = np.zeros((44100 * 2, 2), dtype=np.float32)
            sf.write(voice, data, 44100)
            extra, mix = flow_finishing.music_mix(2.0, root)
            out = root / "mixed.wav"
            subprocess.run(["ffmpeg", "-v", "error", *(["-i", str(voice)] * 2), *extra,
                            "-filter_complex", mix, "-map", "[mix]", str(out)], check=True, timeout=20)
            result, rate = sf.read(out)
            self.assertEqual(len(result), 2 * rate)
            self.assertGreater(np.std(result), .001)
            self.assertLess(np.std(result[-1500:]), np.std(result) * .25)

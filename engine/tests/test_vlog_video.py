import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from studio.metrics import NULL
from studio.pipeline import _vlog


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
class VlogVideoTest(unittest.TestCase):
    def test_export_rejects_short_clips_and_keeps_native_audio(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / 'clips').mkdir()
            clip = out / 'clips' / '01.mp4'
            self.make_clip(clip, 1)
            storyboard = {'shots': [{'id': 1, 'duration': 4, 'line': ''}]}
            config = {'video': {'fps': 24}, 'subtitle': {}}
            with self.assertRaisesRegex(ValueError, '实际时长不足'):
                _vlog(storyboard, out, config, NULL, None, False)
            final = out / 'preview.mp4'
            self.assertFalse(final.exists())

            self.make_clip(clip, 4)
            _vlog(storyboard, out, config, NULL, None, False)
            probe = subprocess.check_output([
                'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,width,height,duration',
                '-of', 'json', str(final),
            ])
            visual, audio = json.loads(probe)['streams']
            self.assertEqual((visual['width'], visual['height']), (720, 1280))
            self.assertAlmostEqual(float(visual['duration']), 4, places=1)
            self.assertEqual(audio['codec_type'], 'audio')
            samples = subprocess.check_output([
                'ffmpeg', '-v', 'error', '-i', str(final), '-vn', '-t', '1', '-ac', '1', '-f', 's16le', '-',
            ])
            self.assertGreater(max(memoryview(samples).cast('h')), 100)

    @staticmethod
    def make_clip(path: Path, seconds: int) -> None:
        subprocess.run([
            'ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'testsrc2=size=112x192:rate=24:duration={seconds}',
            '-f', 'lavfi', '-i', f'sine=frequency=320:duration={seconds}', '-c:v', 'libx264', '-c:a', 'aac', str(path),
        ], check=True)

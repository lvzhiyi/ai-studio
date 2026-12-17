import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

from studio import live_take as live


class TakeTimelineTest(unittest.TestCase):
    def test_real_word_times_win_over_text_length_and_touching_phrases(self):
        heard = [{"words": [
            {"word": "先点一下，", "start": .2, "end": .8},
            {"word": "看结果！", "start": .78, "end": 1.27},
            {"word": "出来了。", "start": 2.84, "end": 3.42},
        ]}]
        phrases = live._phrases(heard, 3.4, [(1.35, 2.94)])
        self.assertEqual(live._remap(phrases, []), [
            {"text": "先点一下，", "startSec": .2, "endSec": .8},
            {"text": "看结果！", "startSec": .8, "endSec": 1.27},
            {"text": "出来了。", "startSec": 2.94, "endSec": 3.4},
        ])

    def test_empty_recognition_and_silence_fail_clearly(self):
        with self.assertRaisesRegex(ValueError, "原声"):
            live._quiet_ranges(np.zeros(16_000), 1.0)
        with self.assertRaisesRegex(ValueError, "未识别"):
            live._phrases([], 1.0, [])
        with self.assertRaisesRegex(ValueError, "未识别"):
            live._phrases([{"text": "无声处误识别", "start": .1, "end": .6}], 1.0, [(0., 1.)])

    def test_repeat_and_explicit_retakes_need_quiet_cuts(self):
        for wrong, marker, correct in [
            ("我现在打开这个项目。", [], "我现在打开这个项目。"),
            ("我现在打开旧版。", [live._Phrase(1.6, 2., "说错了。")], "我现在打开新版。"),
        ]:
            with self.subTest(wrong=wrong):
                parts = [live._Phrase(0, .3, "看这里。"), live._Phrase(.5, 1.5, wrong),
                         *marker, live._Phrase(2.4, 3.6, correct)]
                self.assertEqual(live._cuts(parts, [], 120), [])
                quiet = [(.3, .5), (2. if marker else 1.5, 2.4)]
                drops = live._cuts(parts, quiet, 120)
                self.assertEqual(len(drops), 1)
                kept = live._remap(parts, drops)
                self.assertEqual([p["text"] for p in kept], ["看这里。", correct])
                self.assertGreater(kept[1]["startSec"], kept[0]["endSec"])

    def test_deliberate_emphasis_and_different_numbers_survive(self):
        quiet = [(1., 1.5)]
        for first, last in [("真的。", "真的。"), ("安装包一共是三兆。", "安装包一共是四兆。"),
                            ("安装包一共是1.2兆。", "安装包一共是12兆。")]:
            parts = [live._Phrase(.1, 1., first), live._Phrase(1.5, 2., last)]
            self.assertEqual(live._cuts(parts, quiet, 60), [])

    def test_two_part_retakes_preserve_surrounding_speech_and_handle_different_punctuation(self):
        start = live._Phrase(0, .5, "先试一次。")
        end = live._Phrase(6.3, 7., "继续。")
        left = [live._Phrase(.8, 1.7, "点击下载，"), live._Phrase(2., 3., "看文件有多大？")]
        for right in [
            [live._Phrase(4., 5., "点击下载，"), live._Phrase(5., 6., "看文件有多大？")],
            [live._Phrase(4., 6., "点击下载看文件有多大。")],
        ]:
            parts = [start, *left, *right, end]
            drops = live._cuts(parts, [(.5, .8), (3., 4.)], 210)
            self.assertEqual(len(drops), 1)
            self.assertEqual([c["text"] for c in live._remap(parts, drops)],
                             [p.text for p in [start, *right, end]])
            self.assertEqual(live._cuts(parts, [(3., 4.)], 210), [])
            parts[1] = live._Phrase(.8, 1.7, "点击下载，", .5)
            self.assertEqual(live._cuts(parts, [(.5, .8), (3., 4.)], 210), [])

    def test_lead_tail_and_internal_pauses_remain_frame_aligned(self):
        parts = [live._Phrase(2., 3., "先看左边。"), live._Phrase(6., 7., "再看右边。")]
        drops = live._cuts(parts, [(0., 2.), (3., 6.), (7., 10.)], 300)
        self.assertEqual(len(drops), 3)
        left, right = live._remap(parts, drops)
        self.assertAlmostEqual(left["startSec"], .32, delta=1/30)
        self.assertAlmostEqual(right["startSec"] - left["endSec"], .8, delta=1/30)
        end = 10 - sum(b - a for a, b in drops) / 30
        self.assertAlmostEqual(end - right["endSec"], .52, delta=1/30)

    def test_beauty_only_on_skin_inside_face_preserves_eyes_and_lips(self):
        frame = np.full((240, 240, 3), [120, 150, 190], dtype=np.uint8)
        before = frame.copy()
        row = np.array([40, 30, 160, 180, 83, 90, 151, 90, 120, 113, 99, 163, 139, 163])
        live._soften_face(frame, row)
        self.assertTrue(np.array_equal(before[:30], frame[:30]))
        self.assertTrue(np.array_equal(before[:, :40], frame[:, :40]))
        for x, y in [(83, 90), (151, 90), (120, 163)]:
            self.assertTrue(np.array_equal(frame[y, x], before[y, x]))
        self.assertTrue(np.any(before != frame))

    def test_ten_minute_cap_before_decode(self):
        streams = [{"codec_type": "video", "width": 120, "height": 240}, {"codec_type": "audio"}]
        info = json.dumps({"format": {"duration": "601"}, "streams": streams})
        with mock.patch.object(live.subprocess, "run", return_value=mock.Mock(stdout=info, returncode=0)):
            with self.assertRaisesRegex(ValueError, "10 分钟"):
                live._probe(Path("input.mp4"))


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
class TakeMediaTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = self.root / "result.mp4"
        self.asr = self.enterContext(mock.patch.object(live, "_transcribe", return_value=[
            {"start": .1, "end": .98, "text": "点开。"},
            {"start": 3.3, "end": 4.2, "text": "出来了。"},
        ]))

    def source(self, recorder=False):
        path = self.root / ("recording.webm" if recorder else "recording.mp4")
        codecs = ["-c:v", "libvpx-vp9", "-c:a", "libopus", "-live", "1"] if recorder else [
            "-c:v", "libx264", "-c:a", "aac"]
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=size=120x240:duration=4.5:rate=24",
            "-f", "lavfi", "-i", r"aevalsrc=if(between(t\,1\,3.25)\,0\,sin(220*PI*t)*0.1):s=48000:d=4.5",
            *codecs, str(path),
        ], check=True)
        return path

    def test_recorder_webm_without_duration_and_synchronized_audio(self):
        source = self.source(recorder=True)
        original = source.read_bytes()
        with mock.patch.object(live, "_packet_duration", wraps=live._packet_duration) as scan:
            result = live.process_take(source, self.out, beauty=False, hint="完全不同的文稿")
            scan.assert_called_once_with(source)
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(result["removedCount"], 1)
        self.assertEqual(result["transcript"], "点开。出来了。")
        self.assertAlmostEqual(result["cues"][-1]["startSec"], 3.3 - result["removedSec"], places=3)
        w, h, n = live._probe(self.out)
        self.assertEqual((w, h), (120, 240))
        self.assertAlmostEqual(n / 30, result["durationSec"], places=3)
        streams = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_entries", "stream=start_time,duration", "-of", "json", str(self.out),
        ]))["streams"]
        for stream in streams:
            self.assertEqual(float(stream["start_time"]), 0)
            self.assertAlmostEqual(float(stream["duration"]), n / 30, places=4)
        audio = live._voice(self.out)
        # 以 -20 dB 界定发声边缘，滤波尾音不应计为整体时移。
        rms = np.sqrt(np.square(audio[:len(audio) // 160 * 160].reshape(-1, 160)).mean(axis=1))
        silent = np.flatnonzero(rms < np.max(rms) * .1)
        self.assertAlmostEqual(silent[0] / 100, 1., delta=.015)
        self.assertAlmostEqual((silent[-1] + 1) / 100, 3.25 - result["removedSec"], delta=.015)

    def test_rotation_and_cleanup_disabled(self):
        rotated = self.root / "rotated.mov"
        subprocess.run(["ffmpeg", "-v", "error", "-display_rotation:v:0", "90", "-i", str(self.source()),
                        "-c", "copy", str(rotated)], check=True)
        result = live.process_take(rotated, self.out, beauty=False, cleanup=False, denoise=False)
        self.assertEqual(live._probe(self.out), (240, 120, 135))
        self.assertEqual(result["removedCount"], 0)
        self.assertEqual(result["cues"][-1]["startSec"], 3.3)

    def test_refuse_overwrite_and_keep_old_output_on_failure(self):
        source = self.source()
        self.out.write_bytes(b"last")
        with self.assertRaisesRegex(ValueError, "覆盖"):
            live.process_take(source, source)
        with mock.patch.object(live, "_render", side_effect=RuntimeError("encode failed")):
            with self.assertRaisesRegex(RuntimeError, "encode failed"):
                live.process_take(source, self.out)
        self.assertEqual(self.out.read_bytes(), b"last")
        self.asr.return_value = []
        with self.assertRaisesRegex(ValueError, "未识别"):
            live.process_take(source, self.out, hint="不能从这里补字幕")
        self.assertEqual(self.out.read_bytes(), b"last")

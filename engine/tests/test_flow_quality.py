import json
import unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

from studio import flow_quality as quality


def _animated(start=0, n=12):
    block = np.zeros((n, 180, 320, 3), dtype=np.uint8)
    block[:, 45:95, 125:180] = start + np.arange(n, dtype=np.uint8)[:, None, None, None] * 3
    return block


class PresenterAuditTest(unittest.TestCase):
    def setUp(self):
        self.detector = mock.Mock()
        self.detector.detect.return_value = (None, np.array([[125, 45, 55, 50]]))
        self.enterContext(mock.patch.object(quality.selector, "_detector", return_value=(self.detector, "cached")))
        self.decode = self.enterContext(mock.patch.object(quality, "_blocks"))
        self.decode.return_value = [_animated(), _animated(60)]
        self.audit = quality.PresenterAudit(24)
        self.path = Path("host.mp4")

    def test_exact_threshold_at_24_or_30fps(self):
        for fps in (24, 30):
            audit = quality.PresenterAudit(fps)
            audit.frames = 40 * fps - 1
            with self.assertRaisesRegex(ValueError, "40 秒"):
                audit.validate(180 * fps)
            audit.frames += 1
            with self.assertRaisesRegex(ValueError, "180 秒"):
                audit.validate(180 * fps - 1)
            self.assertEqual(audit.validate(180 * fps), 40)

    def test_actual_output_checks_video_and_audio_not_container_duration(self):
        def probe(video=180, audio=180, frames=5400):
            report = {"streams": [
                {"codec_type": "video", "nb_frames": frames, "duration": str(video)},
                {"codec_type": "audio", "duration": str(audio)},
            ], "format": {"duration": "300.0"}}
            with mock.patch.object(quality.subprocess, "run", return_value=mock.Mock(
                returncode=0, stdout=json.dumps(report),
            )):
                return quality.check_film(self.path, 5400)
        self.assertEqual(probe(), 180)
        for fields in ({"video": 179.999}, {"audio": 179.99}, {"frames": 5399}, {"audio": float("nan")}, {"video": 181}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                probe(**fields)

    def test_demo_is_excluded_and_reusing_another_part_only_counts_new_frames(self):
        visible = np.arange(24) < 16
        self.assertEqual(self.audit.add(self.path, 24, opening=True, visible=visible), 16)
        self.assertEqual(self.audit.add(Path("copy.mp4"), 24), 8)
        self.assertEqual(self.audit.add(Path("other-name.mp4"), 24), 0)
        self.assertEqual(self.audit.frames, 24)
        self.assertEqual(self.audit.add(self.path, 24, visible=np.zeros(24, dtype=bool)), 0)

    def test_loop_holds_freezes_and_speed_changes_do_not_create_presenter_time(self):
        self.decode.return_value = [_animated(), _animated(), _animated(60)]
        # 前半秒放慢到一秒，接着定格一秒。下一段循环同样的半秒，最后半秒加速为四分之一秒。
        pieces = [(0, .5, 24), (.5, .5, 24), (.5, 1, 12), (1, 1.5, 6)]
        self.assertEqual(self.audit.add(self.path, 66, pieces=pieces, opening=True), 12 + 6)
        with self.assertRaisesRegex(ValueError, "第一帧"):
            self.audit.add(self.path, 12, pieces=[(.5, 1, 12)], opening=True)

    def test_background_motion_and_single_cuts_do_not_qualify(self):
        freeze = _animated()
        freeze[:, 45:95, 125:180] = 45
        freeze[:, :30] = np.arange(12)[:, None, None, None] * 10
        freeze[-1, 45:95, 125:180] = 120
        self.decode.return_value = [freeze, _animated()]
        with self.assertRaisesRegex(ValueError, "静帧"):
            self.audit.add(self.path, 24, opening=True)
        self.assertEqual(self.audit.add(self.path, 24), 12)

    def test_unavailable_detector_is_different_from_missing_face(self):
        self.detector.detect.return_value = (None, None)
        with self.assertRaisesRegex(ValueError, "未检测到主讲人"):
            self.audit.add(self.path, 24, opening=True)
        self.assertEqual(self.audit.add(self.path, 24), 0)
        self.detector.detect.side_effect = cv2.error()
        with self.assertRaisesRegex(ValueError, "检测器运行失败"):
            self.audit.add(self.path, 24, opening=True)
        with mock.patch.object(quality.selector, "_detector", return_value=(None, "missing")):
            with self.assertRaisesRegex(ValueError, "缺少可用"):
                quality.PresenterAudit(24).add(self.path, 24, opening=True)

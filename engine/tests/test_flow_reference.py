from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import cv2
import numpy as np

from studio import flow_reference, explainer_sync


class ReferenceTests(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        profile = patch.object(flow_reference, 'PROFILE', self.root / 'personal' / 'presenter.json')
        profile.start()
        self.addCleanup(profile.stop)

    def test_local_reference_tolerates_compression_and_rejects_changes(self):
        self.assertIsNone(flow_reference.approved_frame())
        image = self.root / 'primary.jpg'
        src = np.full((360, 640, 3), 130, dtype=np.uint8)
        cv2.imwrite(str(image), src)
        flow_reference.set_reference(image)
        self.assertEqual(flow_reference.PROFILE.stat().st_mode & 0o777, 0o600)
        ref = flow_reference.approved_frame()
        with patch.object(flow_reference.cv2, 'VideoCapture') as capture:
            video = capture.return_value
            video.read.return_value = True, src + 3
            flow_reference.check_start_frame(self.root / 'clip.mp4', ref)
            video.release.assert_called_once()
            src[60:200, 260:380] = 24
            video.read.return_value = True, src
            with self.assertRaisesRegex(ValueError, '不匹配'):
                flow_reference.check_start_frame(self.root / 'clip.mp4', ref)
            video.read.return_value = False, None
            with self.assertRaisesRegex(ValueError, '无法读取'):
                flow_reference.check_start_frame(self.root / 'clip.mp4', ref)
        cv2.imwrite(str(image), src)
        with self.assertRaisesRegex(ValueError, '变化'):
            flow_reference.approved_frame()

    def test_import_checks_both_ends_and_only_counts_confirmed_layouts(self):
        modes = ['presenter', 'auto', 'split', 'demo', 'pip', 'presenter']
        shots = [dict(host=True, flowLayout=mode, length=240, src=0) for mode in modes]
        timeline = dict(cut=shots, frames=4320, subtitles=[[0, 100, 'Can this device play music?']])
        sources = [(self.root / f'{i}.mp4', self.root / 'broll.mp4') for i in range(len(modes))]
        movie = self.root / 'movie.mp4'
        for i in (0, -1):
            shots[i]['flowLayout'] = 'demo'
            with self.assertRaisesRegex(ValueError, '全屏'):
                explainer_sync.audit_film(movie, timeline, sources)
            shots[i]['flowLayout'] = 'presenter'
        with patch.object(explainer_sync.flow_quality, 'check_film'), \
             patch.object(explainer_sync.flow_quality, 'PresenterAudit') as audit:
            with self.assertRaisesRegex(ValueError, '首帧'):
                explainer_sync.audit_film(movie, timeline, sources)
            with patch.object(flow_reference, 'approved_frame', return_value=object()) as approved, \
                 patch.object(flow_reference, 'check_start_frame') as check:
                audit.return_value.validate.return_value = 40
                self.assertEqual(explainer_sync.audit_film(movie, timeline, sources), 40)
                check.assert_called_once_with(movie, approved.return_value)
                self.assertEqual([r.args[0].name for r in audit.return_value.add.call_args_list],
                                 ['0.mp4', '2.mp4', '4.mp4', '5.mp4'])
                audit.return_value.validate.assert_called_once_with(4320)
                timeline['subtitles'][0][-1] = 'Let us begin.'
                with self.assertRaisesRegex(ValueError, '具体问题'):
                    explainer_sync.audit_film(movie, timeline, sources)

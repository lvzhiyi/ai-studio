from pathlib import Path
from subprocess import CompletedProcess, TimeoutExpired
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from studio import flow_studio, flow_voice
from studio.web import assets


class FlowVoiceTest(TestCase):
    def test_reference_is_local_and_only_accepted_in_native_mode(self):
        valid = dict(targetDurationSec=4, cues=[dict(startSec=0, endSec=4)],
                     flowNativeVoice=True, voiceId="a" * 32)
        self.assertEqual(flow_studio.parse_flow_timing(valid), valid)
        for override in (dict(voiceId="../x"), dict(voiceId=None), dict(flowNativeVoice=False)):
            with self.assertRaisesRegex(ValueError, "出镜音色"):
                flow_studio.parse_flow_timing({**valid, **override})
        with self.assertRaisesRegex(ValueError, "本机"):
            flow_studio.save_segment_flow_shot(Path("."), "seg", "s1", b"", "", valid, local=False)

    def test_review_is_offline_nonblocking_and_keeps_existing_warnings(self):
        with TemporaryDirectory() as tmp, patch.object(assets, "ROOT", Path(tmp)), \
                patch.object(flow_voice.subprocess, "run") as run:
            voice = "a" * 32
            folder = assets.folder("local", "voices", voice)
            folder.mkdir(parents=True)
            clip = Path(tmp) / "clip.mp4"
            check = {"status": "aligned"}
            flow_voice.review(voice, clip, check)
            self.assertIn("未能核对", check["message"])
            run.assert_not_called()
            (folder / "ref.wav").write_bytes(b"reference")
            run.return_value = CompletedProcess([], 0, b"0.99\n")
            check = {"status": "aligned"}
            flow_voice.review(voice, clip, check)
            self.assertEqual(check, {"status": "aligned"})
            self.assertEqual(run.call_args.kwargs["env"]["HF_HUB_OFFLINE"], "1")
            run.return_value = CompletedProcess([], 0, b"0.8\n")
            check["message"] = "原声节奏提醒"
            flow_voice.review(voice, clip, check)
            self.assertEqual(check["status"], "warning")
            self.assertIn("原声节奏提醒", check["message"])
            self.assertIn("音色差异", check["message"])
            run.side_effect = TimeoutExpired("model", 45)
            check = {"status": "aligned"}
            flow_voice.review(voice, clip, check)
            self.assertIn("未能核对", check["message"])

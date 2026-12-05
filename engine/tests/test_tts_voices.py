import io
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
import wave
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

from studio import pipeline, plan, tts, vc


def _write_sine_wav(path: Path, seconds: float = 1.5, sr: int = 24000) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", f"sine=frequency=330:duration={seconds}",
        "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", str(path),
    ], check=True)


class _FakeMetrics:
    def stage(self, _name):
        return nullcontext()

    def event(self, *_args, **_kwargs):
        pass


class TtsVoicesTest(unittest.TestCase):
    def test_builtin_voices_expanded_to_all_9_speakers(self):
        self.assertEqual(
            plan.VOICES,
            ["Vivian", "Serena", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee"],
        )

    def test_voice_say_routes_builtin_clone_and_design_without_loading_metal(self):
        calls: list[dict] = []

        def fake_generate_audio(**kwargs):
            calls.append(kwargs)
            Path(f"{kwargs['file_prefix']}.wav").write_bytes(b"RIFFfakewav")

        fake_pkg = types.ModuleType("mlx_audio")
        fake_tts = types.ModuleType("mlx_audio.tts")
        fake_gen = types.ModuleType("mlx_audio.tts.generate")
        fake_gen.generate_audio = fake_generate_audio

        cfg = {
            "model": "custom-model",
            "clone_model": "base-model",
            "design_model": "design-model",
            "lang_code": "chinese",
            "default_voice": "Vivian",
        }
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, {
            "mlx_audio": fake_pkg,
            "mlx_audio.tts": fake_tts,
            "mlx_audio.tts.generate": fake_gen,
        }):
            root = Path(folder)
            ref_wav = root / "ref.wav"
            ref_wav.write_bytes(b"ref-audio")
            synth = tts.Voice(cfg)

            synth.say("你好", root / "builtin.wav", voice="Ryan", instruct="calm")
            self.assertEqual(calls[-1]["model"], "custom-model")
            self.assertEqual(calls[-1]["voice"], "Ryan")
            self.assertEqual(calls[-1]["instruct"], "calm")
            self.assertNotIn("ref_audio", calls[-1])

            with self.assertRaises(ValueError):
                synth.say("你好", root / "bad.wav", ref_audio=ref_wav, ref_text="   ")
            with self.assertRaises(FileNotFoundError):
                synth.say("你好", root / "missing.wav", ref_audio=root / "nope.wav", ref_text="参考")

            synth.say("新台词", root / "clone.wav", voice="Ignored", instruct="Ignored",
                      ref_audio=ref_wav, ref_text="参考文本", lang_code="english")
            self.assertEqual(calls[-1]["model"], "base-model")
            self.assertIsNone(calls[-1]["voice"])
            self.assertIsNone(calls[-1]["instruct"])
            self.assertIsNone(calls[-1]["stt_model"])
            self.assertEqual(calls[-1]["ref_audio"], str(ref_wav))
            self.assertEqual(calls[-1]["ref_text"], "参考文本")
            self.assertEqual(calls[-1]["lang_code"], "english")

            synth.design("样句", root / "design.wav", instruct="低沉男声", lang_code="chinese")
            self.assertEqual(calls[-1]["model"], "design-model")
            self.assertIsNone(calls[-1]["voice"])
            self.assertEqual(calls[-1]["instruct"], "低沉男声")
            self.assertEqual(calls[-1]["text"], "样句")

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_pipeline_audio_and_vc_use_voice_ref_safely(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ref_rel = "output/_assets/local/voices/abc/ref-123.wav"
            ref_path = root / ref_rel
            _write_sine_wav(ref_path, seconds=1.5, sr=44100)
            sb = {
                "defaults": {
                    "voice": "冷面总裁",
                    "voice_ref": ref_rel,
                    "voice_ref_text": "参考样句",
                    "language": "zh",
                },
                "shots": [{"id": 1, "line": "第一句台词"}],
            }
            out = root / "output" / "demo"
            out.mkdir(parents=True)
            cfg = {"tts": {"model": "custom", "clone_model": "base", "default_voice": "Vivian"}, "video": {}, "subtitle": {}}

            say_calls: list[dict] = []

            def fake_say(text, target, **kwargs):
                say_calls.append({"text": text, **kwargs})
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b"wav")
                return target

            with patch.object(pipeline, "ROOT", root), \
                 patch("studio.tts.Voice") as voice_cls, \
                 patch.object(pipeline, "_duration", return_value=1.5):
                voice_cls.return_value.say.side_effect = fake_say
                pipeline._audio(sb, out, cfg, force=True, m=_FakeMetrics())

            self.assertEqual(len(say_calls), 1)
            self.assertEqual(say_calls[0]["ref_audio"], ref_path.resolve())
            self.assertEqual(say_calls[0]["ref_text"], "参考样句")

            # VC 应直接标准化并复用 voice_ref，不调 Voice.say
            with patch.object(vc, "ROOT", root), patch("studio.tts.Voice") as vc_voice:
                cached, label = vc.resolve_reference(sb["shots"][0], sb, cfg)
                vc_voice.return_value.say.assert_not_called()
            self.assertEqual(label, "冷面总裁")
            self.assertTrue(cached.is_file())
            with wave.open(str(cached), "rb") as w:
                self.assertEqual((w.getnchannels(), w.getframerate()), (1, 24000))

            # 越界路径必须被拒绝
            bad_sb = {"defaults": {"voice_ref": "../escape.wav"}, "shots": [{"id": 1, "line": "hi"}]}
            with patch.object(pipeline, "ROOT", root), self.assertRaises(ValueError):
                pipeline._resolve_voice_ref(bad_sb["shots"][0], bad_sb)

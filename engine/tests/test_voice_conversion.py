import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
import wave
from contextlib import nullcontext
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

from studio import remote_media, vc
from studio.pipeline import _vlog
from studio.web import projects as web_projects


def _write_wav(path: Path, seconds: float = 1.5, freq: float = 440.0, sr: int = 24000, amp: float = 0.4) -> None:
    n = int(seconds * sr)
    t = np.arange(n, dtype=np.float32) / sr
    samples = (amp * np.sin(2 * np.pi * freq * t) * 32767).astype(np.int16)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(samples.tobytes())


def _make_av_clip(path: Path, seconds: int = 3, freq: float = 320.0, silent: bool = False) -> None:
    audio_src = f'anullsrc=r=44100:cl=stereo:d={seconds}' if silent else f'sine=frequency={freq}:duration={seconds}'
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', f'testsrc2=size=112x192:rate=24:duration={seconds}',
        '-f', 'lavfi', '-i', audio_src,
        '-c:v', 'libx264', '-c:a', 'aac', '-t', str(seconds), str(path),
    ], check=True)


def _peak_pcm(path: Path) -> int:
    raw = subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(path), '-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', '-',
    ])
    if not raw:
        return 0
    arr = memoryview(raw).cast('h')
    return max(abs(min(arr)), abs(max(arr)))


def _dominant_freq(path: Path) -> float:
    raw = subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(path), '-vn', '-ac', '1', '-ar', '24000', '-t', '1', '-f', 's16le', '-',
    ])
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32)
    spectrum = np.abs(np.fft.rfft(arr))
    freqs = np.fft.rfftfreq(len(arr), 1.0 / 24000)
    return float(freqs[int(np.argmax(spectrum))])


class _FakeMetrics:
    def stage(self, _name):
        return nullcontext()

    def event(self, *_args, **_kwargs):
        pass


class VoiceConversionTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_resolve_reference_caches_per_voice_and_language(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            calls: list[tuple[str, str | None]] = []

            def fake_say(text, out_path, **kwargs):
                calls.append((kwargs.get('voice', ''), kwargs.get('lang_code')))
                _write_wav(out_path, seconds=2.0, freq=360.0, sr=44100)
                return out_path

            cfg = {'tts': {'model': 'qwen3-tts', 'default_voice': 'Serena'}}
            sb = {'defaults': {'language': 'zh', 'voice': 'Serena'}}
            with mock.patch.object(vc, 'ROOT', root), mock.patch('studio.tts.Voice') as voice_cls:
                voice_cls.return_value.say.side_effect = fake_say
                ref1, label1 = vc.resolve_reference({'line': '你好'}, sb, cfg)
                self.assertEqual(label1, 'Serena')
                self.assertTrue(ref1.is_file())
                with wave.open(str(ref1), 'rb') as w:
                    self.assertEqual(w.getnchannels(), 1)
                    self.assertEqual(w.getframerate(), 24000)

                # 第二次命中缓存，不再调用 TTS
                ref2, _ = vc.resolve_reference({'line': '又见面了'}, sb, cfg)
                self.assertEqual(ref1, ref2)
                self.assertEqual(len(calls), 1)

                # 切换音色生成独立缓存
                ref3, label3 = vc.resolve_reference({'line': '你好', 'voice': 'Dylan'}, sb, cfg)
                self.assertEqual(label3, 'Dylan')
                self.assertNotEqual(ref1, ref3)
                self.assertEqual(len(calls), 2)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_unify_clip_voice_replaces_audio_preserving_video_and_backing_up_original(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            clip = root / 'clips' / '01.mp4'
            clip.parent.mkdir(parents=True)
            _make_av_clip(clip, seconds=3, freq=320.0)
            ref_wav = root / 'ref.wav'
            _write_wav(ref_wav, seconds=2.0, freq=500.0)

            class FakeVcEngine:
                label = 'fake-vc'

                def convert(self, source: Path, target: Path, out: Path) -> dict:
                    self.last_source = source
                    self.last_target = target
                    _write_wav(out, seconds=3.0, freq=880.0)
                    return {'sec': 0.2}

            fake_engine = FakeVcEngine()
            sb = {'defaults': {'language': 'zh', 'voice': 'Serena'}}
            shot = {'id': 1, 'line': '找半天，原来一直在我手里。'}
            cfg = {'vc': {'enabled': True}}

            with mock.patch.object(vc, 'make_engine', return_value=fake_engine), \
                 mock.patch.object(vc, 'resolve_reference', return_value=(ref_wav, 'Serena')):
                res = vc.unify_clip_voice(clip, shot, sb, cfg)

            self.assertEqual(res['status'], 'ok')
            self.assertEqual(res['voice'], 'Serena')
            self.assertTrue((root / 'clips' / '01.orig.wav').is_file())
            self.assertAlmostEqual(_dominant_freq(root / 'clips' / '01.orig.wav'), 320.0, delta=20.0)
            self.assertAlmostEqual(_dominant_freq(clip), 880.0, delta=20.0)

            probe = json.loads(subprocess.check_output([
                'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,width,height,duration', '-of', 'json', str(clip),
            ]))
            v_stream = next(s for s in probe['streams'] if s['codec_type'] == 'video')
            self.assertEqual((v_stream['width'], v_stream['height']), (112, 192))
            self.assertAlmostEqual(float(v_stream['duration']), 3.0, places=1)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_unify_clip_voice_skips_no_line_and_silent_clip(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            clip = root / '01.mp4'
            _make_av_clip(clip, seconds=2, silent=True)

            class ExplodingVcEngine:
                label = 'unused'

                def convert(self, *_args):
                    raise AssertionError('should not be called')

            sb = {'defaults': {'language': 'zh', 'voice': 'Serena'}}
            cfg = {'vc': {'enabled': True}}
            with mock.patch.object(vc, 'make_engine', return_value=ExplodingVcEngine()):
                self.assertEqual(vc.unify_clip_voice(clip, {'line': ''}, sb, cfg)['reason'], 'no_line')
                self.assertEqual(vc.unify_clip_voice(clip, {'line': '测试'}, sb, cfg)['reason'], 'no_audible_audio')

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_vlog_shot_records_vc_success_and_falls_back_on_vc_error(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)

            class FakeI2V:
                def check(self):
                    return []

                def generate(self, image, prompt, frames, dest, seed):
                    _make_av_clip(dest, seconds=3, freq=320.0)
                    return {'sec': 0.1, 'peak_gb': None}

            def make_fake_still(single, target_out, *args, **kwargs):
                (target_out / 'images').mkdir(parents=True, exist_ok=True)
                Image.new('RGB', (112, 192), (60, 90, 120)).save(target_out / 'images' / '01.png')

            sb = {
                'defaults': {'language': 'zh', 'voice': 'Serena'},
                'characters': {'host': {'name': '林霞', 'look': 'young woman', 'subject_type': 'human'}},
                'shots': [{'id': 1, 'duration': 3, 'characters': ['host'], 'image': 'Selfie', 'motion': 'Smiles', 'line': '大家好'}],
            }
            cfg = {'video': {'fps': 24}, 'i2v': {'fps': 24, 'face_check': False}, 'subtitle': {}, 'comfy': {}, 'vc': {'enabled': True}}

            # 1) VC 成功记录进 i2v.json
            with mock.patch('studio.i2v.make_engine', return_value=FakeI2V()), \
                 mock.patch('studio.pipeline._images', side_effect=make_fake_still), \
                 mock.patch('studio.pipeline._release_memory'), \
                 mock.patch('studio.vc.unify_clip_voice', return_value={'status': 'ok', 'engine': 'fal · Chatterbox S2S', 'voice': 'Serena', 'sec': 1.2}):
                _vlog(sb, out, cfg, _FakeMetrics(), 1, False)
            meta = json.loads((out / 'clips' / 'i2v.json').read_text(encoding='utf-8'))
            self.assertEqual(meta['01']['voice_convert'], {'status': 'ok', 'engine': 'fal · Chatterbox S2S', 'voice': 'Serena', 'sec': 1.2})

            # 2) VC 失败时不中断，保留原视频声音
            (out / 'clips' / '01.mp4').unlink()
            with mock.patch('studio.i2v.make_engine', return_value=FakeI2V()), \
                 mock.patch('studio.pipeline._images', side_effect=make_fake_still), \
                 mock.patch('studio.pipeline._release_memory'), \
                 mock.patch('studio.vc.unify_clip_voice', side_effect=RuntimeError('upstream down')):
                _vlog(sb, out, cfg, _FakeMetrics(), 1, True)
            meta2 = json.loads((out / 'clips' / 'i2v.json').read_text(encoding='utf-8'))
            self.assertEqual(meta2['01']['voice_convert']['status'], 'failed')
            self.assertGreater(_peak_pcm(out / 'clips' / '01.mp4'), 100)

    def test_remote_voice_convert_sends_wav_base64_and_writes_output(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            src = root / 'src.wav'
            ref = root / 'ref.wav'
            out = root / 'out.wav'
            _write_wav(src, seconds=0.5, freq=300.0)
            _write_wav(ref, seconds=0.5, freq=400.0)
            mock_wav = b'RIFF\x24\x00\x00\x00WAVEfmt '

            captured = {}

            class FakeResp:
                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

                def __init__(self, data: bytes):
                    self._bio = io.BytesIO(data)

                def read(self, n=-1):
                    return self._bio.read(n)

            def fake_open(req, timeout=None):
                captured['url'] = req.full_url
                captured['grant'] = req.get_header('X-studio-grant')
                captured['body'] = json.loads(req.data.decode('utf-8'))
                captured['timeout'] = timeout
                return FakeResp(mock_wav)

            with mock.patch.dict(os.environ, {'STUDIO_VIDEO_GRANT': 'grant-token', 'STUDIO_MEDIA_BASE': 'http://127.0.0.1:3000'}), \
                 mock.patch.object(remote_media.urllib.request, 'build_opener') as opener:
                opener.return_value.open.side_effect = fake_open
                res = remote_media.RemoteVoiceConvert({'high_quality': True, 'timeout_sec': 123}).convert(src, ref, out)

            self.assertEqual(captured['url'], 'http://127.0.0.1:3000/internal/model-media/voice-convert')
            self.assertEqual(captured['grant'], 'grant-token')
            self.assertEqual(captured['timeout'], 123)
            self.assertTrue(captured['body']['highQuality'])
            self.assertTrue(out.is_file())
            self.assertEqual(out.read_bytes(), mock_wav)
            self.assertIn('sec', res)

    def test_remote_voice_convert_retries_transient_oserror_and_reports_error_type(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            src = root / 'src.wav'
            ref = root / 'ref.wav'
            out = root / 'out.wav'
            _write_wav(src, seconds=0.5, freq=300.0)
            _write_wav(ref, seconds=0.5, freq=400.0)
            mock_wav = b'RIFF\x24\x00\x00\x00WAVEfmt '

            class FakeResp:
                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

                def __init__(self, data: bytes):
                    self._bio = io.BytesIO(data)

                def read(self, n=-1):
                    return self._bio.read(n)

            calls = 0

            def flaky_open(req, timeout=None):
                nonlocal calls
                calls += 1
                if calls == 1:
                    raise ConnectionResetError('peer reset')
                return FakeResp(mock_wav)

            cfg = {'high_quality': True, 'retry_delays': [0, 0]}
            with mock.patch.dict(os.environ, {'STUDIO_VIDEO_GRANT': 'grant-token'}), \
                 mock.patch.object(remote_media.urllib.request, 'build_opener') as opener:
                opener.return_value.open.side_effect = flaky_open
                remote_media.RemoteVoiceConvert(cfg).convert(src, ref, out)
            self.assertEqual(calls, 2)
            self.assertEqual(out.read_bytes(), mock_wav)

            with mock.patch.dict(os.environ, {'STUDIO_VIDEO_GRANT': 'grant-token'}), \
                 mock.patch.object(remote_media.urllib.request, 'build_opener') as opener:
                opener.return_value.open.side_effect = ConnectionResetError('still down')
                with self.assertRaisesRegex(RuntimeError, 'ConnectionResetError'):
                    remote_media.RemoteVoiceConvert(cfg).convert(src, ref, out)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_vlog_export_repairs_failed_voice_convert_without_regenerating_video(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / 'clips').mkdir(parents=True)
            _make_av_clip(out / 'clips' / '01.mp4', seconds=3, freq=320.0)
            _make_av_clip(out / 'clips' / '02.mp4', seconds=3, freq=320.0)
            meta_path = out / 'clips' / 'i2v.json'
            meta_path.write_text(json.dumps({
                '01': {'sec': 12.0, 'voice_convert': {'status': 'failed', 'error': 'RuntimeError: timeout'}},
                '02': {'sec': 12.0, 'voice_convert': {'status': 'ok', 'voice': 'Serena'}},
            }), encoding='utf-8')

            sb = {
                'defaults': {'language': 'zh', 'voice': 'Serena'},
                'characters': {'host': {'name': '林霞', 'look': 'young woman', 'subject_type': 'human'}},
                'shots': [
                    {'id': 1, 'duration': 3, 'characters': ['host'], 'line': '第一句'},
                    {'id': 2, 'duration': 3, 'characters': ['host'], 'line': '第二句'},
                ],
            }
            cfg = {'video': {'fps': 24}, 'subtitle': {}, 'vc': {'enabled': True}}
            repaired_shots: list[int] = []

            def fake_unify(clip, shot, storyboard, config):
                repaired_shots.append(shot['id'])
                return {'status': 'ok', 'engine': 'fal · Chatterbox S2S', 'voice': 'Serena', 'sec': 1.5}

            with mock.patch('studio.vc.make_engine', return_value=object()), \
                 mock.patch('studio.vc.unify_clip_voice', side_effect=fake_unify):
                _vlog(sb, out, cfg, _FakeMetrics(), None, False)

            self.assertEqual(repaired_shots, [1])
            self.assertTrue((out / 'preview.mp4').is_file())
            updated = json.loads(meta_path.read_text(encoding='utf-8'))
            self.assertEqual(updated['01']['voice_convert']['status'], 'ok')
            self.assertEqual(updated['02']['voice_convert']['status'], 'ok')

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_resolve_reference_does_not_fallback_to_vivian_and_overwrite_backup_updates_orig_wav(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            cfg = {'tts': {'model': 'qwen3-tts', 'default_voice': 'Vivian'}, 'vc': {'enabled': True}}
            sb_no_voice = {'defaults': {'language': 'zh', 'voice': ''}}
            self.assertIsNone(vc.resolve_reference({'line': '你好'}, sb_no_voice, cfg))

            clip = root / 'clips' / '01.mp4'
            clip.parent.mkdir(parents=True)
            _make_av_clip(clip, seconds=2, freq=480.0)
            orig = root / 'clips' / '01.orig.wav'
            _write_wav(orig, seconds=2.0, freq=220.0)
            ref_wav = root / 'ref.wav'
            _write_wav(ref_wav, seconds=1.5, freq=500.0)

            class FakeVcEngine:
                label = 'fake-vc'

                def convert(self, source: Path, target: Path, out: Path) -> dict:
                    _write_wav(out, seconds=2.0, freq=880.0)
                    return {'sec': 0.1}

            with mock.patch.object(vc, 'make_engine', return_value=FakeVcEngine()):
                res_skip = vc.unify_clip_voice(clip, {'line': '你好'}, sb_no_voice, cfg)
                self.assertEqual(res_skip, {'status': 'skipped', 'reason': 'no_voice'})

                with mock.patch.object(vc, 'resolve_reference', return_value=(ref_wav, 'Serena')):
                    vc.unify_clip_voice(clip, {'line': '你好'}, {'defaults': {'voice': 'Serena'}}, cfg, overwrite_backup=True)
            self.assertAlmostEqual(_dominant_freq(orig), 480.0, delta=25.0)

    def test_replace_vlog_shot_archives_orig_wav_alongside_clip(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            sb_dir = root / 'storyboards'
            sb_dir.mkdir(parents=True)
            file = 'agent-run-88919585-1122-48b6-8dad-bf9e22af97ab.json'
            (sb_dir / file).write_text(json.dumps({
                'title': 'test',
                'shots': [{'id': 1, 'image': 'Shot 1', 'line': 'hi'}],
            }), encoding='utf-8')
            out = root / 'output' / 'agent' / Path(file).stem
            (out / 'clips').mkdir(parents=True)
            (out / 'clips' / '01.mp4').write_bytes(b'mp4')
            (out / 'clips' / '01.orig.wav').write_bytes(b'origwav')
            with mock.patch.object(web_projects, 'SB_DIR', sb_dir), mock.patch.object(web_projects, 'OUTPUT', root / 'output'):
                web_projects.replace_vlog_shot(file, {'id': 1, 'image': 'Shot 1 updated', 'line': 'hello'})
            self.assertFalse((out / 'clips' / '01.mp4').exists())
            self.assertFalse((out / 'clips' / '01.orig.wav').exists())
            archived = list((out / '_history').glob('retake-*/clips/01.orig.wav'))
            self.assertEqual(len(archived), 1)

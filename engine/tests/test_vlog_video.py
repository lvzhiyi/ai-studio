import base64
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

from studio import dialogue_check, remote_media, video
from studio.metrics import NULL
from studio.pipeline import _build_vlog_av_prompt, _vlog
from studio.web import assets as web_assets


class _FakeMetrics:
    def stage(self, _name):
        return nullcontext()

    def event(self, *_args, **_kwargs):
        pass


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

    def test_extract_last_frame_and_continue_shot_reuses_tail_frame(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / 'clips').mkdir()
            clip1 = out / 'clips' / '01.mp4'
            self.make_clip(clip1, 2)

            frame_path = out / 'tail.png'
            video.extract_last_frame(clip1, frame_path)
            self.assertTrue(frame_path.is_file())
            with Image.open(frame_path) as img:
                self.assertEqual(img.size, (112, 192))

            captured_images: list[Path | None] = []

            class FakeEngine:
                def check(self):
                    return []

                def generate(self, image, prompt, frames, dest, seed):
                    captured_images.append(image)
                    VlogVideoTest.make_clip(dest, 3)
                    return {'sec': 0.1, 'peak_gb': None}

            storyboard = {
                'characters': {},
                'shots': [
                    {'id': 1, 'duration': 2, 'transition': 'cut', 'characters': [], 'image': 'shot 1', 'line': ''},
                    {'id': 2, 'duration': 3, 'transition': 'continue', 'characters': [], 'image': 'shot 2', 'line': ''},
                ],
            }
            config = {'video': {'fps': 24}, 'i2v': {'fps': 24, 'face_check': False}, 'subtitle': {}, 'comfy': {}}
            with mock.patch('studio.i2v.make_engine', return_value=FakeEngine()), \
                 mock.patch('studio.pipeline._images') as images_mock, \
                 mock.patch('studio.pipeline._audio') as audio_mock, \
                 mock.patch('studio.pipeline._release_memory'):
                _vlog(storyboard, out, config, _FakeMetrics(), 2, False)

            images_mock.assert_not_called()
            audio_mock.assert_not_called()
            expected_still = out / 'images' / '02.png'
            self.assertTrue(expected_still.is_file())
            self.assertEqual(captured_images, [expected_still])

            # 上一段视频缺失时回退为常规出图
            clip1.unlink()
            (out / 'clips' / '02.mp4').unlink()
            expected_still.unlink()

            def make_fake_still(single, target_out, *args, **kwargs):
                (target_out / 'images').mkdir(parents=True, exist_ok=True)
                Image.new('RGB', (112, 192), (40, 80, 120)).save(target_out / 'images' / '02.png')

            with mock.patch('studio.i2v.make_engine', return_value=FakeEngine()), \
                 mock.patch('studio.pipeline._images', side_effect=make_fake_still) as fallback_mock, \
                 mock.patch('studio.pipeline._audio') as fallback_audio_mock, \
                 mock.patch('studio.pipeline._release_memory'):
                _vlog(storyboard, out, config, _FakeMetrics(), 2, False)
            fallback_mock.assert_called_once()
            fallback_audio_mock.assert_not_called()

    def test_multi_clip_export_applies_audio_fades_with_exact_duration(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / 'clips').mkdir()
            self.make_clip(out / 'clips' / '01.mp4', 3)
            self.make_clip(out / 'clips' / '02.mp4', 4)
            storyboard = {
                'shots': [
                    {'id': 1, 'duration': 3, 'line': ''},
                    {'id': 2, 'duration': 4, 'line': ''},
                ],
            }
            config = {'video': {'fps': 24}, 'subtitle': {}}
            _vlog(storyboard, out, config, NULL, None, False)
            final = out / 'preview.mp4'
            self.assertTrue(final.is_file())
            probe = subprocess.check_output([
                'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,duration',
                '-of', 'json', str(final),
            ])
            streams = {s['codec_type']: float(s['duration']) for s in json.loads(probe)['streams']}
            self.assertAlmostEqual(streams['video'], 7.0, places=1)
            self.assertAlmostEqual(streams['audio'], 7.0, places=1)

    def test_vlog_shot_and_export_keep_native_audio_without_tts(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            captured_prompts: list[str] = []

            class FakeEngine:
                def check(self):
                    return []

                def generate(self, image, prompt, frames, dest, seed):
                    captured_prompts.append(prompt)
                    VlogVideoTest.make_clip(dest, 3)
                    return {'sec': 0.1, 'peak_gb': None}

            def make_fake_still(single, target_out, *args, **kwargs):
                (target_out / 'images').mkdir(parents=True, exist_ok=True)
                Image.new('RGB', (112, 192), (60, 90, 120)).save(target_out / 'images' / '01.png')

            storyboard = {
                'defaults': {'language': 'zh'},
                'characters': {
                    'host': {
                        'name': '阿林',
                        'look': '她挺喜欢自己素颜的样子，经过镜子还会倒回来多看两眼。',
                        'subject_type': 'human',
                    },
                },
                'shots': [
                    {
                        'id': 1,
                        'duration': 3,
                        'characters': ['host'],
                        'image': 'Selfie of {host}',
                        'motion': (
                            '本期拍摄要求（以本段具体要求为准）：像本人用手机随手记录生活。'
                            '不额外添加字幕或配乐。\n抬眼看向镜头轻笑。'
                            '. Ambient sound: 室内安静底噪. Continuity: 昨天买过咖啡'
                        ),
                        'line': '早，带你看看今天。',
                        'emotion': 'relaxed',
                    },
                ],
            }
            config = {
                'video': {'fps': 24},
                'i2v': {'fps': 24, 'face_check': False},
                'subtitle': {'max_chars': 16},
                'comfy': {},
            }

            with mock.patch('studio.i2v.make_engine', return_value=FakeEngine()), \
                 mock.patch('studio.pipeline._images', side_effect=make_fake_still), \
                 mock.patch('studio.pipeline._audio') as audio_mock, \
                 mock.patch('studio.pipeline._release_memory'):
                _vlog(storyboard, out, config, _FakeMetrics(), 1, False)

            audio_mock.assert_not_called()
            self.assertFalse((out / 'audio' / '01.wav').exists())
            self.assertEqual(len(captured_prompts), 1)
            sent = captured_prompts[0]
            self.assertIn('早，带你看看今天。', sent)
            self.assertIn('口型与发音精准同步', sent)
            self.assertIn('现场环境音：室内安静底噪。', sent)
            for forbidden in ('素颜', '多看两眼', '字幕', '配乐', '配音', '导演', '本期拍摄要求', 'Continuity', '昨天买过咖啡'):
                self.assertNotIn(forbidden, sent)
            clip_samples = subprocess.check_output([
                'ffmpeg', '-v', 'error', '-i', str(out / 'clips' / '01.mp4'),
                '-vn', '-t', '1', '-ac', '1', '-f', 's16le', '-',
            ])
            self.assertGreater(max(memoryview(clip_samples).cast('h')), 100)

            _vlog(storyboard, out, config, _FakeMetrics(), None, False)
            final = out / 'preview.mp4'
            self.assertTrue(final.is_file())
            self.assertIn('早，带你看看今天', (out / 'subtitles.srt').read_text(encoding='utf-8'))
            final_samples = subprocess.check_output([
                'ffmpeg', '-v', 'error', '-i', str(final),
                '-vn', '-t', '1', '-ac', '1', '-f', 's16le', '-',
            ])
            self.assertGreater(max(memoryview(final_samples).cast('h')), 100)

    def test_vlog_av_prompt_variants(self):
        zh_short = _build_vlog_av_prompt(
            {'characters': ['host'], 'motion': '看向镜头微笑', 'line': '大家好', 'emotion': '开心'},
            {'defaults': {'language': 'zh'}, 'characters': {'host': {'subject_type': 'human', 'look': '长发'}}},
            duration=3,
        )
        self.assertIn('自然张嘴清晰说话，口型与发音精准同步', zh_short)
        self.assertIn('语气开心', zh_short)
        self.assertNotIn('先安静完成动作', zh_short)
        self.assertNotIn('长发', zh_short)

        zh_long_pause = _build_vlog_av_prompt(
            {
                'characters': ['host'],
                'image': 'Selfie of {host}',
                'motion': '本期拍摄要求（以本段具体要求为准）：自然手持。不额外添加字幕或配乐。\n摸一下口袋，举起钥匙看一眼。. Ambient sound: 钥匙轻响',
                'line': '找半天，原来一直在我手里。',
            },
            {
                'defaults': {'language': 'zh'},
                'characters': {'host': {'subject_type': 'human', 'look': '喜欢自己素颜的样子'}},
            },
            duration=10,
        )
        self.assertIn('先安静完成动作', zh_long_pause)
        self.assertIn('开口前后均保持闭嘴与自然表情留白', zh_long_pause)
        self.assertIn('现场环境音：钥匙轻响。', zh_long_pause)
        self.assertNotIn('素颜', zh_long_pause)
        self.assertNotIn('字幕', zh_long_pause)

        zh_animal = _build_vlog_av_prompt(
            {'characters': ['host'], 'motion': '蹲在空猫碗旁', 'line': '猫碗空了'},
            {'defaults': {'language': 'zh'}, 'characters': {'host': {'subject_type': 'animal'}}},
            duration=4,
        )
        self.assertIn('保持闭嘴', zh_animal)
        self.assertIn('第一人称旁白', zh_animal)

        en_short = _build_vlog_av_prompt(
            {'characters': ['host'], 'motion': 'Smiles warmly', 'line': 'Good morning!', 'emotion': 'warm'},
            {'defaults': {'language': 'en'}, 'characters': {'host': {'subject_type': 'human'}}},
            duration=3,
        )
        self.assertIn('synced lip movement in a warm tone', en_short)
        self.assertNotIn('performs the action quietly first', en_short)

        en_long = _build_vlog_av_prompt(
            {'characters': ['host'], 'motion': 'Checks pocket then smiles', 'line': 'Found my keys!'},
            {'defaults': {'language': 'en'}, 'characters': {'host': {'subject_type': 'human'}}},
            duration=10,
        )
        self.assertIn('performs the action quietly first', en_long)
        self.assertIn('quiet pause', en_long)

        silent = _build_vlog_av_prompt(
            {'characters': ['host'], 'motion': 'Looking out window', 'line': ''},
            {'defaults': {'language': 'zh'}, 'characters': {'host': {'subject_type': 'human'}}},
            duration=4,
        )
        self.assertIn('全程保持安静，人物闭嘴', silent)

        no_img = _build_vlog_av_prompt(
            {'characters': ['host'], 'image': 'Sunny balcony of {host}', 'motion': 'Slow pan', 'line': '早安'},
            {'defaults': {'language': 'zh'}, 'characters': {'host': {'subject_type': 'human', 'look': 'young woman'}}},
            no_image=True,
            duration=4,
        )
        self.assertIn('Sunny balcony of young woman', no_img)

    def test_h3_defaults_to_character_reference_without_no_image_flag(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            out = root / 'ep'
            role_id = 'a' * 32
            portrait = root / 'output' / '_characters' / 'local' / role_id / 'portrait.png'
            portrait.parent.mkdir(parents=True, exist_ok=True)
            Image.new('RGB', (64, 64), (10, 20, 30)).save(portrait)

            calls: list[tuple[Path | None, str, bool]] = []

            class FakeRemote(remote_media.RemoteVideo):
                def check(self):
                    return []

                def generate(self, image, prompt, frames, dest, seed, *, character_reference=False):
                    calls.append((image, prompt, character_reference))
                    VlogVideoTest.make_clip(dest, 3)
                    return {'sec': 0.1, 'peak_gb': None}

            claim = base64.urlsafe_b64encode(json.dumps({
                'owner': 'local',
                'model': 'minimax/h3-max-turbo/image-to-video',
                'label': 'H3 Turbo',
            }).encode('utf-8')).decode('ascii').rstrip('=')
            grant = f"{claim}.{'x' * 43}"
            sb = {
                'defaults': {'language': 'zh'},
                'characters': {
                    'host': {
                        'name': '林霞',
                        'look': 'young woman',
                        'subject_type': 'human',
                        'ref': f'output/_characters/local/{role_id}/portrait.png',
                    },
                },
                'shots': [{'id': 1, 'duration': 3, 'characters': ['host'], 'image': 'Selfie', 'motion': 'Smiles', 'line': '早安'}],
            }
            cfg = {'video': {'fps': 24}, 'i2v': {'fps': 24, 'face_check': False}, 'subtitle': {}, 'comfy': {}, 'vc': {'enabled': False}}
            with mock.patch.dict(os.environ, {'STUDIO_VIDEO_GRANT': grant}), \
                 mock.patch('studio.pipeline.ROOT', root), \
                 mock.patch('studio.i2v.make_engine', return_value=FakeRemote(cfg['i2v'])), \
                 mock.patch('studio.pipeline._images') as images_mock, \
                 mock.patch('studio.pipeline._release_memory'):
                _vlog(sb, out, cfg, _FakeMetrics(), 1, False)

            images_mock.assert_not_called()
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], portrait)
            self.assertIn('@Image1', calls[0][1])
            self.assertTrue(calls[0][2])

    def test_continue_shot_extracts_last_frame_even_when_no_image_marker_exists(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / 'opening').mkdir(parents=True)
            (out / 'opening' / 'no-image').touch()
            (out / 'clips').mkdir(parents=True)
            clip1 = out / 'clips' / '01.mp4'
            self.make_clip(clip1, 2)

            captured_images: list[Path | None] = []

            class FakeEngine:
                def check(self):
                    return []

                def generate(self, image, prompt, frames, dest, seed):
                    captured_images.append(image)
                    VlogVideoTest.make_clip(dest, 3)
                    return {'sec': 0.1, 'peak_gb': None}

            sb = {
                'characters': {},
                'shots': [
                    {'id': 1, 'duration': 2, 'transition': 'cut', 'characters': [], 'image': 'shot 1', 'line': ''},
                    {'id': 2, 'duration': 3, 'transition': 'continue', 'characters': [], 'image': 'shot 2', 'line': ''},
                ],
            }
            cfg = {'video': {'fps': 24}, 'i2v': {'fps': 24, 'face_check': False}, 'subtitle': {}, 'comfy': {}, 'vc': {'enabled': False}}
            with mock.patch('studio.i2v.make_engine', return_value=FakeEngine()), \
                 mock.patch('studio.pipeline._images') as images_mock, \
                 mock.patch('studio.pipeline._release_memory'):
                _vlog(sb, out, cfg, _FakeMetrics(), 2, False)

            images_mock.assert_not_called()
            self.assertEqual(captured_images, [out / 'images' / '02.png'])

    def test_scene_asset_binding_passes_portrait_and_scene_to_remote_engine(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            out = root / 'ep'
            role_id = 'a' * 32
            scene_id = 'b' * 32
            portrait = root / 'output' / '_characters' / 'local' / role_id / 'portrait.png'
            portrait.parent.mkdir(parents=True, exist_ok=True)
            Image.new('RGB', (64, 64), (10, 20, 30)).save(portrait)
            scene_img = root / 'output' / '_assets' / 'local' / 'scenes' / scene_id / 'image.png'
            scene_img.parent.mkdir(parents=True, exist_ok=True)
            Image.new('RGB', (64, 64), (40, 50, 60)).save(scene_img)

            scene_calls: list[tuple[Path | None, Path | None, Path | None, str]] = []

            class FakeRemote(remote_media.RemoteVideo):
                def check(self):
                    return []

                def generate_scene(self, opening, role_ref, scene_ref, prompt, frames, dest, seed):
                    scene_calls.append((opening, role_ref, scene_ref, prompt))
                    VlogVideoTest.make_clip(dest, 3)
                    return {'sec': 0.1, 'peak_gb': None}

            claim = base64.urlsafe_b64encode(json.dumps({
                'owner': 'local',
                'model': 'minimax/h3-max-turbo/image-to-video',
                'label': 'H3 Turbo',
            }).encode('utf-8')).decode('ascii').rstrip('=')
            grant = f"{claim}.{'x' * 43}"
            sb = {
                'defaults': {'language': 'zh'},
                'characters': {
                    'host': {
                        'name': '林霞',
                        'look': 'young woman',
                        'subject_type': 'human',
                        'ref': f'output/_characters/local/{role_id}/portrait.png',
                    },
                },
                'shots': [
                    {'id': 1, 'duration': 3, 'characters': ['host'], 'scene_asset_id': scene_id, 'image': 'Selfie', 'motion': 'Smiles', 'line': '早'},
                    {'id': 2, 'duration': 3, 'characters': [], 'scene_asset_id': scene_id, 'image': 'POV', 'motion': 'Looks around', 'line': ''},
                ],
            }
            cfg = {'video': {'fps': 24}, 'i2v': {'fps': 24, 'face_check': False}, 'subtitle': {}, 'comfy': {}, 'vc': {'enabled': False}}
            with mock.patch.dict(os.environ, {'STUDIO_VIDEO_GRANT': grant}), \
                 mock.patch('studio.pipeline.ROOT', root), \
                 mock.patch.object(web_assets, 'ROOT', root), \
                 mock.patch('studio.i2v.make_engine', return_value=FakeRemote(cfg['i2v'])), \
                 mock.patch('studio.pipeline._release_memory'):
                _vlog(sb, out, cfg, _FakeMetrics(), 1, False)
                _vlog(sb, out, cfg, _FakeMetrics(), 2, False)

            self.assertEqual(len(scene_calls), 2)
            self.assertEqual(scene_calls[0][:3], (None, portrait, scene_img))
            self.assertIn('@Image1', scene_calls[0][3])
            self.assertIn('@Image2', scene_calls[0][3])
            self.assertEqual(scene_calls[1][:3], (None, None, scene_img))
            self.assertIn('@Image1', scene_calls[1][3])

    def test_dialogue_check_and_prompt_sanitization(self):
        dirty = "【唯一允许说出的对白】\n你好\n【人物背景 · 表演参考】\n26岁，苏州打工。\n【本段镜头】\n微笑"
        cleaned = dialogue_check.sanitize_video_prompt(dirty)
        self.assertNotIn('人物背景', cleaned)
        self.assertNotIn('26岁', cleaned)
        self.assertIn('【本段镜头】', cleaned)

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            sr = 24000

            def write_tone_wav(name: str, total_sec: float, active_start: float, active_end: float) -> Path:
                p = root / name
                t = np.arange(int(total_sec * sr), dtype=np.float32) / sr
                sig = np.zeros_like(t)
                mask = (t >= active_start) & (t <= active_end)
                sig[mask] = 0.35 * np.sin(2 * np.pi * 650.0 * t[mask])
                pcm = (sig * 32767).astype(np.int16)
                with wave.open(str(p), 'wb') as w:
                    w.setnchannels(1)
                    w.setsampwidth(2)
                    w.setframerate(sr)
                    w.writeframes(pcm.tobytes())
                return p

            silent_unexpected = write_tone_wav('silent_bad.wav', 4.0, 0.5, 2.5)
            self.assertEqual(dialogue_check.check_clip_dialogue(silent_unexpected, '', 'zh')['reason'], 'unexpected_speech_in_silent_shot')

            normal_speech = write_tone_wav('normal.wav', 4.0, 0.8, 2.2)
            self.assertEqual(dialogue_check.check_clip_dialogue(normal_speech, '你好呀今天真开心', 'zh')['status'], 'ok')

            missing_speech = write_tone_wav('missing.wav', 4.0, 0.0, 0.0)
            self.assertEqual(dialogue_check.check_clip_dialogue(missing_speech, '今天天气真不错', 'zh')['reason'], 'speech_missing')

            too_long = write_tone_wav('too_long.wav', 8.0, 0.3, 6.5)
            self.assertEqual(dialogue_check.check_clip_dialogue(too_long, '早安', 'zh')['reason'], 'speech_too_long')

    @staticmethod
    def make_clip(path: Path, seconds: int) -> None:
        subprocess.run([
            'ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'testsrc2=size=112x192:rate=24:duration={seconds}',
            '-f', 'lavfi', '-i', f'sine=frequency=320:duration={seconds}', '-c:v', 'libx264', '-c:a', 'aac', str(path),
        ], check=True)

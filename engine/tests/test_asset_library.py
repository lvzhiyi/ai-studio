import shutil
import subprocess
import tempfile
import unittest
import wave
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from starlette.testclient import TestClient

from studio.storyboard import render_prompt
from studio.web import app, assets, characters, projects


class AssetLibraryTest(unittest.TestCase):
    def test_scene_generation_uses_description_and_only_replaces_on_success(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(assets, 'ROOT', Path(directory)):
            scene = assets.save('local', 'scenes', {'name': 'Kitchen', 'description': 'Window light'})
            target = assets.folder('local', 'scenes', scene['id']) / 'image.png'
            target.write_bytes(b'old')
            with (patch.object(projects, 'OUTPUT', Path(directory) / 'output'),
                  patch.object(assets, 'make_image') as comfy):
                def fail(prompt, path):
                    path.write_bytes(b'invalid')
                    raise RuntimeError('generation failed')

                comfy.return_value.generate.side_effect = fail
                with self.assertRaises(RuntimeError):
                    assets.generate_scene_image({'comfy': {}}, 'local', scene['id'])
                self.assertEqual(target.read_bytes(), b'old')
                comfy.return_value.generate.side_effect = lambda prompt, path: path.write_bytes(b'new')
                assets.generate_scene_image({'comfy': {}}, 'local', scene['id'])
                self.assertIn('Window light', comfy.return_value.generate.call_args.args[0])
                self.assertEqual(target.read_bytes(), b'new')

    def test_direct_upload_saves_only_target_and_keeps_valid_image_on_error(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with (patch.object(app, 'ROOT', root), patch.object(assets, 'ROOT', root),
                  patch.object(characters, 'ROOT', root), patch.object(projects, 'OUTPUT', root / 'output'),
                  patch.object(app, 'manager') as manager):
                manager.return_value.busy.return_value = False
                client = TestClient(app.create_app())
                role = client.post('/api/characters/local', json={'name': 'Host', 'look': 'Dark hair'}).json()
                scene = client.post('/api/assets/local/scenes', json={'name': 'Kitchen', 'description': 'Window light'}).json()
                portrait_path = f"/api/characters/local/{role['id']}/portrait-upload?view=half"
                scene_path = f"/api/assets/local/scenes/{scene['id']}/image"
                image = BytesIO()
                Image.new('RGB', (32, 24), 'teal').save(image, format='JPEG')
                headers = {'Content-Type': 'image/jpeg'}
                for path, field in [(portrait_path, 'portrait'), (scene_path, 'image')]:
                    response = client.put(path, content=image.getvalue(), headers=headers)
                    self.assertEqual(response.status_code, 200, response.text)
                    url = response.json()[field]
                    before = client.get(url).content
                    self.assertEqual(Image.open(BytesIO(before)).format, 'PNG')
                    self.assertEqual(client.put(path, content=b'bad', headers=headers).status_code, 400)
                    self.assertEqual(client.get(url).content, before)
                    self.assertEqual(client.put(path.replace('/local/', '/' + 'a' * 64 + '/'),
                                                content=image.getvalue(), headers=headers).status_code, 404)
                saved_role = client.get('/api/characters/local').json()[0]
                self.assertIsNone(saved_role['portraits']['full'])
                role_path = f"/api/characters/local/{role['id']}"
                response = client.put(f'{role_path}/portrait-upload?view=side', content=image.getvalue(), headers=headers)
                side_url = response.json()['portraits']['side']
                side_bytes = client.get(side_url).content
                self.assertEqual(client.delete(f'{role_path}/portraits/missing').status_code, 400)
                manager.return_value.busy.return_value = True
                self.assertEqual(client.delete(f'{role_path}/portraits/half').status_code, 409)
                manager.return_value.busy.return_value = False
                after_delete = client.delete(f'{role_path}/portraits/half').json()
                self.assertIsNone(after_delete['portrait'])
                self.assertIsNone(after_delete['portraits']['half'])
                self.assertEqual(after_delete['portraits']['side'], side_url)
                self.assertEqual(client.get(side_url).content, side_bytes)
                manager.return_value.submit.assert_not_called()

    def test_project_snapshots_require_own_assets_and_update_only_on_sync(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(assets, 'ROOT', Path(directory)):
            scene = assets.save('local', 'scenes', {'name': 'Street', 'description': 'Rainy street'})
            voice = assets.save('local', 'voices', {'name': 'Narrator', 'voice': 'Vivian', 'emotion': 'calm'})
            shot = {'image': 'Vertical film still', 'scene_id': scene['id'], 'voice_id': voice['id']}
            board = {'shots': [shot]}
            with self.assertRaises(projects.NotFound):
                assets.resolve_bindings('a' * 64, board)
            assets.resolve_bindings('local', board)
            self.assertEqual(render_prompt(shot, {}), 'Vertical film still\nSetting: Rainy street')
            self.assertEqual((shot['voice'], shot['emotion']), ('Vivian', 'calm'))
            assets.save('local', 'scenes', {'name': 'Street', 'description': 'Sunny street'}, scene['id'])
            self.assertIn('Rainy street', render_prompt(shot, {}))
            assets.resolve_bindings('local', board)
            self.assertIn('Sunny street', render_prompt(shot, {}))
            del shot['scene_id']
            assets.resolve_bindings('local', board)
            self.assertEqual(render_prompt(shot, {}), 'Vertical film still')

    def test_voice_uses_the_same_synthesis_as_character_samples(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(assets, 'ROOT', Path(directory)):
            voice = assets.save('local', 'voices', {'name': 'Narrator', 'voice': 'Vivian', 'emotion': 'calm'})
            assets.prepare_sample('local', voice['id'], 'Hello')
            with patch('studio.tts.Voice') as synth:
                synth.return_value.say.side_effect = lambda text, path, **kwargs: path.write_bytes(b'sample')
                assets.generate_sample({'tts': {}}, 'local', voice['id'])
                args, kwargs = synth.return_value.say.call_args
                self.assertEqual(args[0], 'Hello')
                self.assertEqual(kwargs, {'voice': 'Vivian', 'instruct': 'calm'})
            path = assets.folder('local', 'voices', voice['id'])
            self.assertEqual((path / 'sample.wav').read_bytes(), b'sample')
            self.assertFalse((path / 'sample-input.json').exists())

    @unittest.skipUnless(shutil.which('ffmpeg'), 'requires FFmpeg')
    def test_clone_voice_upload_design_sample_and_character_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            wav_src = root / 'source.wav'
            subprocess.run([
                'ffmpeg', '-v', 'error', '-y',
                '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
                '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', str(wav_src),
            ], check=True)
            wav_bytes = wav_src.read_bytes()

            with (patch.object(app, 'ROOT', root), patch.object(assets, 'ROOT', root),
                  patch.object(characters, 'ROOT', root), patch.object(projects, 'OUTPUT', root / 'output'),
                  patch.object(app, 'manager') as manager):
                manager.return_value.busy.return_value = False
                manager.return_value.submit.return_value = type('Job', (), {'id': 'job-1', 'status': 'queued'})()
                client = TestClient(app.create_app())

                created = client.post('/api/assets/local/voices', json={
                    'name': '冷面总裁', 'mode': 'clone', 'design_prompt': '低沉男声', 'ref_text': '参考样句',
                })
                self.assertEqual(created.status_code, 201, created.text)
                voice_id = created.json()['id']

                upload_path = f'/api/assets/local/voices/{voice_id}/reference'
                uploaded = client.put(upload_path, content=wav_bytes, headers={'Content-Type': 'audio/wav'})
                self.assertEqual(uploaded.status_code, 200, uploaded.text)
                ref_url = uploaded.json()['ref_audio']
                self.assertTrue(ref_url)
                with wave.open(BytesIO(client.get(ref_url).content), 'rb') as w:
                    self.assertEqual((w.getnchannels(), w.getframerate()), (1, 24000))

                # 非法音频与跨 scope 不破坏已有 ref.wav
                before = (assets.folder('local', 'voices', voice_id) / 'ref.wav').read_bytes()
                self.assertEqual(client.put(upload_path, content=b'bad-audio', headers={'Content-Type': 'audio/wav'}).status_code, 400)
                self.assertEqual((assets.folder('local', 'voices', voice_id) / 'ref.wav').read_bytes(), before)
                self.assertEqual(client.put(upload_path.replace('/local/', '/' + 'a' * 64 + '/'),
                                            content=wav_bytes, headers={'Content-Type': 'audio/wav'}).status_code, 404)

                # VoiceDesign 准备与执行
                design_res = client.post(f'/api/assets/local/voices/{voice_id}/design', json={
                    'design_prompt': '沉稳叙事男声', 'ref_text': '新参考样句', 'lang_code': 'chinese',
                })
                self.assertEqual(design_res.status_code, 201)
                with patch('studio.tts.Voice') as synth:
                    synth.return_value.design.side_effect = lambda text, out, **kw: out.write_bytes(wav_bytes)
                    assets.generate_design({'tts': {}}, 'local', voice_id)
                updated_voice = assets.profile('local', 'voices', voice_id)
                self.assertEqual(updated_voice['ref_text'], '新参考样句')
                self.assertEqual(updated_voice['design_prompt'], '沉稳叙事男声')

                # 克隆音色试听
                assets.prepare_sample('local', voice_id, '试听新台词')
                with patch('studio.tts.Voice') as synth:
                    synth.return_value.say.side_effect = lambda text, out, **kw: out.write_bytes(b'clone-sample')
                    assets.generate_sample({'tts': {}}, 'local', voice_id)
                    args, kwargs = synth.return_value.say.call_args
                    self.assertEqual(args[0], '试听新台词')
                    self.assertEqual(kwargs['ref_text'], '新参考样句')
                    self.assertTrue(Path(kwargs['ref_audio']).is_file())

                # 分镜引用 voice_id 与移除后的清理
                shot = {'image': 'Still', 'voice_id': voice_id, 'emotion': '旧语气'}
                board = {'shots': [shot]}
                assets.resolve_bindings('local', board)
                self.assertEqual(shot['voice'], '冷面总裁')
                self.assertEqual(shot['voice_ref_text'], '新参考样句')
                self.assertTrue(shot['voice_ref'].startswith(f'output/_assets/local/voices/{voice_id}/ref-'))
                self.assertNotIn('emotion', shot)
                del shot['voice_id']
                assets.resolve_bindings('local', board)
                self.assertNotIn('voice_ref', shot)
                self.assertNotIn('voice_ref_text', shot)

                # 角色绑定克隆音色
                role = client.post('/api/characters/local', json={
                    'name': '男主', 'look': 'Dark suit', 'voice_id': voice_id,
                }).json()
                self.assertEqual(role['voice_mode'], 'clone')
                self.assertEqual(role['voice_ref_text'], '新参考样句')
                characters.prepare_sample('local', role['id'], '角色试听')
                with patch('studio.tts.Voice') as synth:
                    synth.return_value.say.side_effect = lambda text, out, **kw: out.write_bytes(b'role-sample')
                    characters.generate_sample({'tts': {}}, characters.folder('local', role['id']))
                    self.assertEqual(synth.return_value.say.call_args.kwargs['ref_text'], '新参考样句')
                role_key = f"role_{role['id']}"
                role_shot = {'image': 'Still', 'speaker': role_key}
                role_board = {'characters': {role_key: {'library_id': role['id'], 'look': 'Dark suit'}}, 'shots': [role_shot]}
                characters.resolve_bindings('local', role_board)
                assets.resolve_bindings('local', role_board)
                self.assertEqual(role_shot['voice'], '冷面总裁')
                self.assertTrue(role_shot['voice_ref'].startswith(f'output/_assets/local/voices/{voice_id}/ref-'))

                builtin_voice = client.post('/api/assets/local/voices', json={
                    'name': '温柔女声资产', 'mode': 'builtin', 'voice': 'Serena', 'emotion': 'warm',
                }).json()
                overridden_role = client.post('/api/characters/local', json={
                    'name': '切换音色角色', 'look': 'Dark hair', 'voice': 'Vivian', 'voice_id': builtin_voice['id'],
                }).json()
                self.assertEqual(overridden_role['voice'], 'Serena')

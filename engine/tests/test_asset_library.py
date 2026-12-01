import tempfile
import unittest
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
                  patch.object(assets, 'ComfyClient') as comfy):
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

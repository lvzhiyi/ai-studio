import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from studio.storyboard import render_prompt
from studio.web import assets, projects


class AssetLibraryTest(unittest.TestCase):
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

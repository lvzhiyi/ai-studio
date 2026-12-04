import json
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from studio.web import characters, jobs, projects


class ProjectCharacterLifecycle(unittest.TestCase):
    def test_fill_missing_views_completes_ten_standard_views_and_keeps_legacy_photos(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(characters, 'ROOT', root), patch.object(projects, 'OUTPUT', root / 'output'):
                role = characters.save('local', {'name': 'Actor', 'look': 'Blue coat'})
                folder = characters.folder('local', role['id'])
                half = folder / 'portrait.png'
                half.write_bytes(b'legacy half')
                legacy = {'portrait-full.png': b'legacy full', 'portrait-side.png': b'legacy side',
                          'portrait-close.png': b'legacy close'}
                for filename, contents in legacy.items():
                    (folder / filename).write_bytes(contents)
                with patch('studio.comfy.make_editor') as editor:
                    generate = editor.return_value.generate
                    generate.side_effect = lambda prompt, target, **options: target.write_bytes(b'new portrait')
                    characters.generate({'comfy': {}}, 'local', role['id'], 'portrait', 'missing')
                    self.assertEqual(generate.call_count, 7)
                    for call in generate.call_args_list:
                        self.assertEqual(call.kwargs['ref_image'], half)
                    characters.generate({'comfy': {}}, 'local', role['id'], 'portrait', 'missing')
                    self.assertEqual(generate.call_count, 7)
                saved = characters.profile('local', role['id'])
                self.assertEqual(set(saved['portraits']), {'half', 'full', 'side', 'close', 'slight-left',
                                                         'three-quarter-left', 'three-quarter-right', 'profile-right',
                                                         'full-side-left', 'full-side-right', 'full-back'})
                self.assertTrue(all(saved['portraits'].values()))
                self.assertEqual(saved['portrait'], saved['portraits']['half'])
                self.assertEqual(half.read_bytes(), b'legacy half')
                for filename, contents in legacy.items():
                    self.assertEqual((folder / filename).read_bytes(), contents)

    def test_reference_portrait_uses_edit_workflow_and_consumes_normalized_image(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as directory, patch.object(characters, 'ROOT', Path(directory)):
            role = characters.save('local', {'name': 'Actor', 'look': 'Blue coat'})
            ref = characters.pending_reference('local', role['id'])
            self.assertFalse(ref.is_relative_to(Path(directory) / 'output'))
            with self.assertRaises(ValueError):
                characters.save_reference(ref, b'not an image', 'image/png')
            encoded = BytesIO()
            Image.new('RGB', (1800, 900), 'blue').save(encoded, 'JPEG')
            characters.save_reference(ref, encoded.getvalue(), 'image/jpeg')
            with Image.open(ref) as image:
                self.assertEqual((image.format, image.size), ('PNG', (1536, 768)))
            with patch('studio.comfy.make_editor') as editor:
                editor.return_value.generate.side_effect = lambda prompt, path, **opts: path.write_bytes(b'portrait')
                characters.generate({'comfy': {}}, 'local', role['id'], 'portrait-reference')
                args, kwargs = editor.return_value.generate.call_args
                self.assertIn('same person', args[0])
                self.assertEqual(kwargs['ref_image'], ref)
            self.assertFalse(ref.exists())
            self.assertEqual((characters.folder('local', role['id']) / 'portrait.png').read_bytes(), b'portrait')

    def test_shared_portrait_and_voice_survive_project_deletion(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output = root / 'output'
            boards = root / 'storyboards'
            boards.mkdir()
            with patch.multiple(projects, SB_DIR=boards, OUTPUT=output), patch.object(characters, 'ROOT', root):
                profile = characters.save('local', {'name': 'Narrator', 'look': 'Short hair', 'voice': 'Vivian', 'emotion': 'calm'})
                ident = profile['id']
                path = characters.folder('local', ident)
                (path / 'portrait.png').write_bytes(b'original portrait')
                alias = f'role_{ident}'
                draft = {'characters': {alias: {'library_id': ident}}, 'shots': [{'id': 1, 'image': f'{{{alias}}}', 'speaker': alias}]}
                for invalid_scope in ['a' * 64]:
                    with self.assertRaises(projects.NotFound):
                        characters.resolve_bindings(invalid_scope, draft)
                characters.resolve_bindings('local', draft)
                self.assertEqual(draft['shots'][0]['voice'], 'Vivian')
                self.assertEqual(draft['shots'][0]['emotion'], 'calm')
                reference = root / draft['characters'][alias]['ref']
                (path / 'portrait.png').write_bytes(b'revised portrait')
                self.assertEqual(reference.read_bytes(), b'original portrait')

                stem = 'agent-run-11111111-1111-4111-8111-111111111111'
                file = f'{stem}.json'
                (boards / file).write_text(json.dumps(draft))
                project_assets = output / 'agent' / stem
                (project_assets / '_history').mkdir(parents=True)
                (project_assets / '_history' / 'preview.mp4').touch()
                (output / 'runs.csv').write_text(f'project,command\nSame,studio run storyboards/{file}\nSame,studio run storyboards/other.json\n')
                with patch.object(jobs, 'JOBS_DIR', output / 'jobs'), patch.object(jobs.threading, 'Thread'):
                    queue = jobs.JobManager()
                    job = queue.submit('run', ['run', f'storyboards/{file}'], 'Project', file)
                    with self.assertRaises(jobs.ProjectBusy):
                        queue.delete_project(file, lambda: projects.delete_project(file))
                    queue.cancel(job.id)
                    queue.delete_project(file, lambda: projects.delete_project(file))
                    queue.delete_project(file, lambda: projects.delete_project(file))
                    self.assertFalse(list(jobs.JOBS_DIR.glob(f'{job.id}.*')))
                self.assertFalse((boards / file).exists())
                self.assertFalse(project_assets.exists())
                self.assertTrue(reference.exists())
                self.assertNotIn(file, (output / 'runs.csv').read_text())
                self.assertIn('other.json', (output / 'runs.csv').read_text())

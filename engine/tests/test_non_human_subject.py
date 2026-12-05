import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from PIL import Image
from starlette.testclient import TestClient

from studio import qa
from studio.storyboard import render_prompt
from studio.web import app, assets, characters, projects


class NonHumanSubjectTest(unittest.TestCase):
    def test_character_subject_type_persistence_validation_and_defaults(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with (patch.object(app, 'ROOT', root), patch.object(assets, 'ROOT', root),
                  patch.object(characters, 'ROOT', root), patch.object(projects, 'OUTPUT', root / 'output'),
                  patch.object(app, 'manager') as manager):
                manager.return_value.busy.return_value = False
                client = TestClient(app.create_app())

                human = client.post('/api/characters/local', json={'name': 'Alex', 'look': 'Short black hair'}).json()
                self.assertEqual(human['subject_type'], 'human')

                cat = client.post('/api/characters/local', json={
                    'name': '橘座',
                    'look': 'chubby orange tabby cat with a green collar',
                    'subject_type': 'animal',
                })
                self.assertEqual(cat.status_code, 201, cat.text)
                cat_data = cat.json()
                self.assertEqual(cat_data['subject_type'], 'animal')

                updated = client.put(f"/api/characters/local/{cat_data['id']}", json={
                    'name': '橘座',
                    'look': 'chubby orange tabby cat with a red scarf',
                })
                self.assertEqual(updated.status_code, 200)
                self.assertEqual(updated.json()['subject_type'], 'animal')

                bad = client.post('/api/characters/local', json={
                    'name': 'Bad',
                    'look': 'something',
                    'subject_type': 'alien',
                })
                self.assertEqual(bad.status_code, 400)

                board = {
                    'characters': {'role_' + cat_data['id']: {'library_id': cat_data['id']}},
                    'shots': [{'id': 1, 'image': '{role_' + cat_data['id'] + '} naps by window', 'characters': []}],
                }
                characters.resolve_bindings('local', board)
                bound = board['characters']['role_' + cat_data['id']]
                self.assertEqual(bound['subject_type'], 'animal')

    def test_animal_and_object_portrait_prompts_and_render_prompt(self):
        with (tempfile.TemporaryDirectory() as directory,
              patch.object(characters, 'ROOT', Path(directory)),
              patch.object(projects, 'OUTPUT', Path(directory) / 'output')):
            cat = characters.save('local', {
                'name': 'Milo',
                'look': 'orange tabby cat with white paws',
                'subject_type': 'animal',
            })
            cup = characters.save('local', {
                'name': '小蓝杯',
                'look': 'matte blue ceramic coffee mug with smiling eyes',
                'subject_type': 'object',
            })

            cat_folder = characters.folder('local', cat['id'])
            (cat_folder / 'portrait.png').write_bytes(b'front-cat')

            with patch('studio.comfy.make_image') as make_image, patch('studio.comfy.make_editor') as make_editor:
                prompts = []
                make_image.return_value.generate.side_effect = lambda p, out, ref_image=None: (
                    prompts.append(('t2i', p)), out.write_bytes(b'img')
                )
                make_editor.return_value.generate.side_effect = lambda p, out, ref_image=None: (
                    prompts.append(('edit', p)), out.write_bytes(b'img')
                )

                characters.generate({'comfy': {}}, 'local', cat['id'], 'portrait', 'side')
                characters.generate({'comfy': {}}, 'local', cup['id'], 'portrait', 'half')

            self.assertEqual(prompts[0][0], 'edit')
            self.assertIn('exact same animal', prompts[0][1])
            self.assertNotIn('person', prompts[0][1])
            self.assertNotIn('shoes', prompts[0][1])

            self.assertEqual(prompts[1][0], 't2i')
            self.assertIn('Subject appearance', prompts[1][1])
            self.assertNotIn('person', prompts[1][1])

        chars = {
            'h': {'look': 'woman in coat', 'subject_type': 'human'},
            'c': {'look': 'orange tabby cat', 'subject_type': 'animal'},
            'o': {'look': 'blue ceramic mug', 'subject_type': 'object'},
        }
        self.assertIn('the same person from the reference image', render_prompt({'image': '{h}'}, chars, ref_char='h'))
        self.assertIn('the same animal from the reference image', render_prompt({'image': '{c}'}, chars, ref_char='c'))
        self.assertIn('the same subject from the reference image', render_prompt({'image': '{o}'}, chars, ref_char='o'))

    def test_qa_skips_face_matching_and_passes_reference_to_vision_for_animals(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root / 'out'
            (out / 'cast').mkdir(parents=True)
            (out / 'images').mkdir(parents=True)

            shot_img = out / 'images' / '01.png'
            Image.new('RGB', (64, 64), 'orange').save(shot_img)

            comfy = MagicMock()
            comfy.generate.side_effect = lambda prompt, path, seed=None, ref_image=None: (
                path.parent.mkdir(parents=True, exist_ok=True),
                Image.new('RGB', (64, 64), 'gold').save(path),
            )
            faces = MagicMock()
            faces.features.return_value = []  # An animal portrait has no human face.

            sb = {
                'title': 'Cat Vlog',
                'characters': {
                    'host': {'name': '橘座', 'look': 'orange tabby cat', 'subject_type': 'animal'},
                },
                'shots': [
                    {'id': 1, 'image': '{host} stretches on sofa', 'characters': ['host']},
                ],
            }
            with patch.object(qa, 'ROOT', root):
                refs = qa.ensure_cast(sb, out, comfy, faces)
                self.assertIn('host', refs)
                faces.features.assert_not_called()

                angle_refs = qa.cast_angles(sb, out, refs, comfy, faces=faces)
                self.assertEqual(len(angle_refs['host']), 3)
                faces.features.assert_not_called()

                with patch('studio.llm.available', return_value=True):
                    inspector = qa.Inspector({'lmstudio': {}, 'qa': {}}, sb, angle_refs, faces, use_vision=True)
                with patch('studio.vision.review') as review:
                    review.return_value = {
                        'match_score': 5,
                        'defects': [],
                        'summary': '一只橘猫在沙发上伸懒腰',
                        'extreme_expression': True,
                    }
                    res = inspector.inspect(sb['shots'][0], shot_img)

                self.assertTrue(res['passed'])
                self.assertEqual(res['face'], {})
                self.assertFalse(res.get('review', False))
                review.assert_called_once()
                self.assertEqual(review.call_args.kwargs['ref_images'], [('橘座', refs['host'])])
                self.assertEqual(qa.cross_consistency(sb, out, faces), {})

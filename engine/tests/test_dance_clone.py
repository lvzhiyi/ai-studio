import io
import os
import shutil
import subprocess
import tempfile
import unittest
import uuid
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from PIL import Image

from studio import comfy, dance_clone, dance_outfits, remote_media
from studio.web import projects as web_projects


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
class DanceCloneTest(unittest.TestCase):
    def _make_solid_clip(self, path: Path, color: str, duration: float, with_audio: bool = False) -> None:
        cmd = [
            'ffmpeg', '-v', 'error', '-y',
            '-f', 'lavfi', '-i', f'color=c={color}:s=720x1280:r=30:d={duration}',
        ]
        if with_audio:
            cmd += ['-f', 'lavfi', '-i', f'sine=frequency=440:duration={duration}', '-shortest']
        cmd += ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']
        if with_audio:
            cmd += ['-c:a', 'aac']
        cmd.append(str(path))
        subprocess.run(cmd, check=True, capture_output=True)

    def test_dark_flash_warning_steady_vs_bimodal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            steady = root / 'steady.mp4'
            self._make_solid_clip(steady, 'white', 2.0)
            self.assertEqual(dance_clone._check_dark_flash_warning(steady), [])

            a = root / 'a.mp4'
            b = root / 'b.mp4'
            flash = root / 'flash.mp4'
            self._make_solid_clip(a, '0xeeeeee', 1.2)
            self._make_solid_clip(b, '0x101010', 1.2)
            lst = root / 'list.txt'
            lst.write_text(f"file '{a}'\nfile '{b}'\nfile '{a}'\n", encoding='utf-8')
            subprocess.run(
                ['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', str(lst), '-c', 'copy', str(flash)],
                check=True,
                capture_output=True,
            )
            warnings = dance_clone._check_dark_flash_warning(flash)
            self.assertEqual(len(warnings), 1)
            self.assertIn('较暗剪影', warnings[0])

    def test_save_analyze_and_compose_single_track(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            ident = str(uuid.uuid4())
            with mock.patch.object(dance_clone, 'ROOT', fake_root), mock.patch.object(dance_clone.C, 'ROOT', fake_root):
                src = fake_root / 'src.mp4'
                self._make_solid_clip(src, '0xdddddd', 3.0, with_audio=True)

                analysis = dance_clone.save_and_analyze_reference('local', ident, src.read_bytes(), 'video/mp4')
                self.assertTrue(analysis['hasAudio'])
                self.assertEqual(analysis['warnings'], [])
                self.assertEqual((analysis['width'], analysis['height']), (720, 1280))
                work = dance_clone.folder('local', ident)
                self.assertTrue((work / 'reference.mp4').is_file())
                self.assertTrue((work / 'reference_first.png').is_file())

                shutil.copyfile(work / 'reference_first.png', work / 'frame_a.png')
                self._make_solid_clip(work / 'track_a.mp4', '0xcccccc', 3.0)

                dance_clone.prepare_compose_request('local', ident, {
                    'keepAudio': 'reference',
                    'title': '单轨测试',
                    'coverTitle': '单轨舞蹈测试',
                    'coverSubtitle': 'EP.01',
                })
                dance_clone.compose_dance_video({}, 'local', ident)
                final = work / 'final.mp4'
                cover = work / 'cover.png'
                self.assertTrue(final.is_file())
                self.assertTrue(cover.is_file())
                meta = dance_clone._probe_video(final)
                self.assertEqual((meta['width'], meta['height']), (720, 1280))
                self.assertTrue(meta['hasAudio'])

    def test_run_motion_control_warns_when_duration_truncated(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            ident = str(uuid.uuid4())
            with mock.patch.object(dance_clone, 'ROOT', fake_root), mock.patch.object(dance_clone.C, 'ROOT', fake_root):
                work = dance_clone.folder('local', ident)
                work.mkdir(parents=True, exist_ok=True)
                self._make_solid_clip(work / 'reference.mp4', 'white', 4.0)
                (work / 'frame_a.png').write_bytes(b'\x89PNG\r\n\x1a\n' + b'\x00' * 32)
                dance_clone.prepare_motion_request('local', ident, 'a', {
                    'model': 'fal-ai/kling-video/v2.6/pro/motion-control',
                    'characterOrientation': 'video',
                })

                short_mp4 = fake_root / 'short_out.mp4'
                self._make_solid_clip(short_mp4, 'blue', 1.5)

                def fake_generate(_self, _img, _vid, out, **_kwargs):
                    shutil.copyfile(short_mp4, out)
                    return {'sec': 1.2}

                buf = io.StringIO()
                with mock.patch.dict(os.environ, {'STUDIO_VIDEO_GRANT': 'abc.def'}), \
                        mock.patch.object(dance_clone.RemoteMotionControl, 'generate', fake_generate), \
                        redirect_stdout(buf):
                    dance_clone.run_motion_control({}, 'local', ident, 'a')

                self.assertTrue((work / 'track_a.mp4').is_file())
                self.assertIn('偏差较大', buf.getvalue())

    def test_dance_outfits_listing_thumbnail_and_security(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            outfits_dir = fake_root / 'output' / '_outfits'
            (outfits_dir / '春').mkdir(parents=True)
            (outfits_dir / '夏').mkdir(parents=True)
            for name, color in (('SPR-001.png', (230, 120, 120)), ('SPR-002.png', (120, 230, 120))):
                Image.new('RGB', (400, 600), color).save(outfits_dir / '春' / name)
            Image.new('RGB', (400, 600), (120, 120, 230)).save(outfits_dir / '夏' / 'SUM-001.png')

            with mock.patch.object(dance_outfits, 'ROOT', fake_root):
                all_res = dance_outfits.list_outfits(limit=2)
                self.assertEqual(all_res['total'], 3)
                self.assertEqual(len(all_res['items']), 2)
                self.assertEqual([c['name'] for c in all_res['categories']], ['春', '夏'])
                self.assertEqual(all_res['categories'][0]['count'], 2)

                filtered = dance_outfits.list_outfits(category='夏', query='SUM')
                self.assertEqual(filtered['total'], 1)
                self.assertEqual(filtered['items'][0]['id'], '夏/SUM-001.png')

                thumb = dance_outfits.outfit_thumbnail('夏/SUM-001.png', max_side=120)
                self.assertTrue(thumb.is_file())
                with Image.open(thumb) as im:
                    self.assertLessEqual(max(im.size), 120)

                for bad_id in ('../secret.png', '春/../../etc/passwd', '春/.hidden.png', '春/not_image.txt', '春/missing.png'):
                    with self.assertRaises(ValueError):
                        dance_outfits.resolve_outfit(bad_id)

    def test_multi_reference_frame_generation(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            ident = str(uuid.uuid4())
            char_id = 'a' * 32
            scene_id = 'b' * 32
            outfits_dir = fake_root / 'output' / '_outfits' / '春'
            outfits_dir.mkdir(parents=True)
            Image.new('RGB', (64, 96), (255, 200, 200)).save(outfits_dir / 'SPR-009.png')

            with mock.patch.object(dance_clone, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone.A, 'ROOT', fake_root), \
                    mock.patch.object(web_projects, 'OUTPUT', fake_root / 'output'), \
                    mock.patch.object(dance_outfits, 'ROOT', fake_root):
                char_dir = dance_clone.C.folder('local', char_id)
                char_dir.mkdir(parents=True)
                (char_dir / 'profile.json').write_text('{"name": "姜玲", "look": "Black wavy hair"}', encoding='utf-8')
                Image.new('RGB', (64, 96), (10, 20, 30)).save(char_dir / 'portrait.png')

                scene_dir = dance_clone.A.folder('local', 'scenes', scene_id)
                scene_dir.mkdir(parents=True)
                (scene_dir / 'profile.json').write_text('{"name": "练舞房", "description": "Bright studio"}', encoding='utf-8')
                Image.new('RGB', (64, 96), (200, 220, 240)).save(scene_dir / 'image.png')

                work = dance_clone.folder('local', ident)
                work.mkdir(parents=True)
                Image.new('RGB', (64, 96), (50, 60, 70)).save(work / 'reference_first.png')

                # All 4 options false and empty prompt must fail
                with self.assertRaises(ValueError):
                    dance_clone.prepare_frame_request('local', ident, 'a', {
                        'characterId': char_id,
                        'sceneId': scene_id,
                        'prompt': '',
                        'useReferenceFirst': False,
                        'usePortrait': False,
                        'useScene': False,
                        'outfitId': '',
                    })

                # Missing outfit must fail early
                with self.assertRaises(ValueError):
                    dance_clone.prepare_frame_request('local', ident, 'a', {
                        'characterId': char_id,
                        'usePortrait': True,
                        'outfitId': '春/nonexistent.png',
                    })

                dance_clone.prepare_frame_request('local', ident, 'a', {
                    'characterId': char_id,
                    'sceneId': scene_id,
                    'prompt': '',
                    'useReferenceFirst': True,
                    'usePortrait': True,
                    'useScene': True,
                    'outfitId': '春/SPR-009.png',
                })

                captured: dict = {}

                def fake_remote_gen(_self, prompt, out_path, **_kwargs):
                    captured['prompt'] = prompt
                    captured['ref_images'] = _kwargs.get('ref_images')
                    Image.new('RGB', (64, 96), (255, 255, 255)).save(out_path)
                    return out_path

                with mock.patch.dict(os.environ, {'STUDIO_IMAGE_GRANT': 'img.token'}), \
                        mock.patch.object(dance_clone.RemoteImage, 'generate', fake_remote_gen):
                    dance_clone.generate_dance_frame({}, 'local', ident, 'a')

                self.assertTrue((work / 'frame_a.png').is_file())
                self.assertEqual(len(captured['ref_images']), 4)
                self.assertEqual(captured['ref_images'][0].name, 'reference_first.png')
                self.assertEqual(captured['ref_images'][1].name, 'portrait.png')
                self.assertEqual(captured['ref_images'][2].name, 'SPR-009.png')
                self.assertEqual(captured['ref_images'][3].name, 'image.png')
                self.assertIn('Image 1 is the dance reference opening frame', captured['prompt'])
                self.assertIn('Image 2 is the target character portrait', captured['prompt'])
                self.assertIn('Image 3 is the outfit reference', captured['prompt'])
                self.assertIn('Image 4 is the background scene reference', captured['prompt'])

                # Verify local ComfyUI edit mode receives all 4 ref_images and 768x1344 size
                dance_clone.prepare_frame_request('local', ident, 'a', {
                    'characterId': char_id,
                    'sceneId': scene_id,
                    'prompt': '',
                    'useReferenceFirst': True,
                    'usePortrait': True,
                    'useScene': True,
                    'outfitId': '春/SPR-009.png',
                })
                local_captured: dict = {}

                class FakeLocalEditor:
                    def generate(self, prompt, out_path, **kwargs):
                        local_captured['prompt'] = prompt
                        local_captured['ref_images'] = kwargs.get('ref_images')
                        local_captured['size'] = kwargs.get('size')
                        Image.new('RGB', (64, 96), (255, 255, 255)).save(out_path)
                        return out_path

                    def free(self):
                        pass

                env_without_grant = {k: v for k, v in os.environ.items() if k != 'STUDIO_IMAGE_GRANT'}
                with mock.patch.dict(os.environ, env_without_grant, clear=True), \
                        mock.patch.object(dance_clone, 'make_editor', return_value=FakeLocalEditor()):
                    dance_clone.generate_dance_frame({'comfy': {'edit': {'enabled': True}}}, 'local', ident, 'a')

                self.assertEqual(len(local_captured['ref_images']), 4)
                self.assertEqual(local_captured['size'], (768, 1344))

    def test_comfy_client_multi_reference_chains_reference_latents(self):
        cfg = {
            'url': 'http://127.0.0.1:8188',
            'edit': {
                'enabled': True,
                'workflow': 'workflows/klein_edit_api.json',
                'prompt_node': '75:74',
                'seed_node': '75:73',
                'save_node': '9',
                'image_node': '76',
            },
        }
        client = comfy.ComfyClient(cfg, profile='edit')

        single = client._build('single ref', seed=7, ref_name='only.png')
        self.assertEqual(single['76']['inputs']['image'], 'only.png')
        self.assertFalse(any(k.startswith('multi_') for k in single))
        self.assertEqual(single['75:66']['inputs']['width'], ['75:99', 0])

        multi = client._build('multi ref', seed=42, ref_names=['r1.png', 'r2.png', 'r3.png', 'r4.png'], size=(768, 1344))
        self.assertEqual(multi['76']['inputs']['image'], 'r1.png')
        self.assertEqual(multi['multi_load_2']['inputs']['image'], 'r2.png')
        self.assertEqual(multi['multi_load_3']['inputs']['image'], 'r3.png')
        self.assertEqual(multi['multi_load_4']['inputs']['image'], 'r4.png')

        # Positive ReferenceLatent chain: 75:123 -> multi_ref_75:123_2 -> _3 -> _4 -> 75:63.positive
        self.assertEqual(multi['75:63']['inputs']['positive'], ['multi_ref_75:123_4', 0])
        self.assertEqual(multi['multi_ref_75:123_4']['inputs']['conditioning'], ['multi_ref_75:123_3', 0])
        self.assertEqual(multi['multi_ref_75:123_4']['inputs']['latent'], ['multi_vae_4', 0])
        self.assertEqual(multi['multi_ref_75:123_3']['inputs']['conditioning'], ['multi_ref_75:123_2', 0])
        self.assertEqual(multi['multi_ref_75:123_2']['inputs']['conditioning'], ['75:123', 0])

        # Negative ReferenceLatent chain: 75:121 -> multi_ref_75:121_2 -> _3 -> _4 -> 75:63.negative
        self.assertEqual(multi['75:63']['inputs']['negative'], ['multi_ref_75:121_4', 0])
        self.assertEqual(multi['multi_ref_75:121_4']['inputs']['conditioning'], ['multi_ref_75:121_3', 0])
        self.assertEqual(multi['multi_ref_75:121_2']['inputs']['conditioning'], ['75:121', 0])

        # Forced 9:16 768x1344 output size
        self.assertEqual((multi['75:66']['inputs']['width'], multi['75:66']['inputs']['height']), (768, 1344))
        self.assertEqual((multi['75:62']['inputs']['width'], multi['75:62']['inputs']['height']), (768, 1344))

    def test_remote_media_normalizes_jpeg_to_png_under_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            jpeg_path = root / 'sample.png'
            Image.new('RGB', (120, 160), (220, 140, 80)).save(jpeg_path, format='JPEG')
            self.assertFalse(jpeg_path.read_bytes().startswith(remote_media.PNG_MAGIC))

            remote_media._normalize_downloaded_image(jpeg_path)
            raw = jpeg_path.read_bytes()
            self.assertTrue(raw.startswith(remote_media.PNG_MAGIC))
            with Image.open(jpeg_path) as im:
                self.assertEqual(im.format, 'PNG')
                self.assertEqual(im.size, (120, 160))

            png_path = root / 'already.png'
            Image.new('RGB', (32, 32), (10, 20, 30)).save(png_path, format='PNG')
            before = png_path.read_bytes()
            remote_media._normalize_downloaded_image(png_path)
            self.assertEqual(png_path.read_bytes(), before)

    def test_build_frame_brief_resolves_paths_and_prompt(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            ident = str(uuid.uuid4())
            char_id = 'c' * 32
            scene_id = 'd' * 32
            outfit_dir = fake_root / 'output' / '_outfits' / '春'
            outfit_dir.mkdir(parents=True)
            Image.new('RGB', (64, 96), (120, 80, 90)).save(outfit_dir / 'SPR-010.png')

            with mock.patch.object(dance_clone, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone.A, 'ROOT', fake_root), \
                    mock.patch.object(web_projects, 'OUTPUT', fake_root / 'output'), \
                    mock.patch.object(dance_outfits, 'ROOT', fake_root):
                char_dir = dance_clone.C.folder('local', char_id)
                char_dir.mkdir(parents=True)
                (char_dir / 'profile.json').write_text('{"name": "姜玲", "look": "Black wavy hair"}', encoding='utf-8')
                Image.new('RGB', (64, 96), (10, 20, 30)).save(char_dir / 'portrait.png')

                scene_dir = dance_clone.A.folder('local', 'scenes', scene_id)
                scene_dir.mkdir(parents=True)
                (scene_dir / 'profile.json').write_text('{"name": "练舞角", "description": "Warm gray wall"}', encoding='utf-8')
                Image.new('RGB', (64, 96), (200, 220, 240)).save(scene_dir / 'image.png')

                work = dance_clone.folder('local', ident)
                work.mkdir(parents=True)
                Image.new('RGB', (64, 96), (50, 60, 70)).save(work / 'reference_first.png')

                brief = dance_clone.build_frame_brief('local', ident, 'a', {
                    'characterId': char_id,
                    'sceneId': scene_id,
                    'prompt': 'soft studio lighting',
                    'useReferenceFirst': True,
                    'usePortrait': True,
                    'useScene': True,
                    'outfitId': '春/SPR-010.png',
                })
                self.assertEqual(brief['track'], 'a')
                self.assertEqual(brief['targetPath'], str((work / 'frame_a.png').resolve()))
                self.assertEqual([r['key'] for r in brief['references']], ['reference_first', 'portrait', 'outfit', 'scene'])
                self.assertEqual([r['index'] for r in brief['references']], [1, 2, 3, 4])
                self.assertEqual(brief['references'][0]['localPath'], str((work / 'reference_first.png').resolve()))
                self.assertEqual(brief['references'][1]['localPath'], str((char_dir / 'portrait.png').resolve()))
                self.assertEqual(brief['references'][2]['localPath'], str((outfit_dir / 'SPR-010.png').resolve()))
                self.assertEqual(brief['references'][3]['localPath'], str((scene_dir / 'image.png').resolve()))
                self.assertIn('Image 1 is the dance reference opening frame', brief['prompt'])
                self.assertIn('Image 4 is the background scene reference', brief['prompt'])
                self.assertIn('soft studio lighting', brief['prompt'])

                # Missing optional files should be skipped gracefully without error
                (work / 'reference_first.png').unlink()
                partial = dance_clone.build_frame_brief('local', ident, 'a', {
                    'characterId': char_id,
                    'sceneId': scene_id,
                    'prompt': '',
                    'useReferenceFirst': True,
                    'usePortrait': True,
                    'useScene': False,
                    'outfitId': '春/missing.png',
                })
                self.assertEqual([r['key'] for r in partial['references']], ['portrait'])
                self.assertEqual(partial['references'][0]['index'], 1)

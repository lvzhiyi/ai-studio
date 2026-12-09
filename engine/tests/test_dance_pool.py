import shutil
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock

from studio import dance_clone, dance_pool


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
class DancePoolTest(unittest.TestCase):
    def _make_clip(self, path: Path, size: str, color: str, duration: float, with_audio: bool = False) -> None:
        cmd = [
            'ffmpeg', '-v', 'error', '-y',
            '-f', 'lavfi', '-i', f'color=c={color}:s={size}:r=30:d={duration}',
        ]
        if with_audio:
            cmd += ['-f', 'lavfi', '-i', f'sine=frequency=440:duration={duration}', '-shortest']
        cmd += ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']
        if with_audio:
            cmd += ['-c:a', 'aac']
        cmd.append(str(path))
        subprocess.run(cmd, check=True, capture_output=True)

    def test_validate_source_url_allowlist_and_canonicalize(self):
        self.assertEqual(
            dance_pool.validate_source_url('https://www.instagram.com/reel/ABC123/?igsh=xyz&utm_source=ig'),
            'https://www.instagram.com/reel/ABC123',
        )
        self.assertEqual(
            dance_pool.validate_source_url('https://www.tiktok.com/@dancer/video/12345?is_from_webapp=1&lang=en'),
            'https://www.tiktok.com/@dancer/video/12345?lang=en',
        )
        for bad in (
            'http://www.instagram.com/reel/ABC123/',
            'https://127.0.0.1/reel/ABC123/',
            'https://evil.example.com/reel/ABC123/',
            'https://www.instagram.com/some_profile/',
            'https://user:pass@www.instagram.com/reel/ABC123/',
        ):
            with self.assertRaises(ValueError):
                dance_pool.validate_source_url(bad)

    def test_ingest_and_promote_preserve_audio_separately(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            item_id = str(uuid.uuid4())
            proj_id = str(uuid.uuid4())
            with mock.patch.object(dance_pool, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone, 'ROOT', fake_root), \
                    mock.patch.object(dance_pool.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_pool.face, 'MODEL_DIR', fake_root / 'missing_models'):
                src = fake_root / 'good.mp4'
                self._make_clip(src, '720x1280', '0xeeeeee', 4.0, with_audio=True)

                res = dance_pool.save_and_analyze_upload('local', item_id, src.read_bytes(), 'video/mp4', '测试好片')
                self.assertEqual(res['verdict'], 'pass')
                self.assertEqual(res['score'], 100)
                self.assertEqual(res['metrics']['sceneCuts'], 0)
                self.assertFalse(res['metrics']['faceChecked'])
                self.assertTrue(res['metrics']['sourceHasAudio'])

                pool_dir = dance_pool.pool_folder('local', item_id)
                norm = pool_dir / 'normalized.mp4'
                self.assertTrue(norm.is_file())
                self.assertTrue((pool_dir / 'preview.png').is_file())
                self.assertTrue((pool_dir / 'contact.png').is_file())
                # Compliant normalization strips audio
                self.assertFalse(dance_clone._probe_video(norm)['hasAudio'])
                pool_audio = pool_dir / dance_pool.POOL_AUDIO_FILENAME
                streams = subprocess.check_output([
                    'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type',
                    '-of', 'csv=p=0', str(pool_audio),
                ], text=True).splitlines()
                self.assertEqual(streams, ['audio'])

                promoted = dance_pool.copy_to_dance_project('local', item_id, proj_id)
                self.assertTrue(promoted['hasAudio'])
                dst_dir = dance_clone.folder('local', proj_id)
                self.assertFalse(dance_clone._probe_video(dst_dir / 'reference.mp4')['hasAudio'])
                self.assertTrue((dst_dir / 'reference_first.png').is_file())
                project_audio = dst_dir / dance_clone.REFERENCE_AUDIO_FILENAME
                self.assertEqual(project_audio.read_bytes(), pool_audio.read_bytes())

                # Older pool items can report original audio even when only the silent copy remains.
                pool_audio.unlink()
                promoted = dance_pool.copy_to_dance_project('local', item_id, proj_id)
                self.assertFalse(promoted['hasAudio'])
                self.assertFalse(project_audio.exists())

    def test_pool_preview_and_project_reference_use_the_opening_frame(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with mock.patch.object(dance_pool, 'ROOT', root), \
                    mock.patch.object(dance_clone, 'ROOT', root), \
                    mock.patch.object(dance_pool.C, 'ROOT', root), \
                    mock.patch.object(dance_pool.face, 'MODEL_DIR', root / 'missing_models'):
                source = root / 'moving.mp4'
                subprocess.run([
                    'ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=180x320:rate=30',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', str(source),
                ], check=True, capture_output=True)
                item_id, project_id = str(uuid.uuid4()), str(uuid.uuid4())
                dance_pool.analyze_and_ingest_file('local', item_id, source)
                pool = dance_pool.pool_folder('local', item_id)
                video = pool / 'normalized.mp4'
                preview = pool / 'preview.png'
                opening = subprocess.check_output([
                    'ffmpeg', '-v', 'error', '-i', str(video), '-frames:v', '1',
                    '-f', 'image2pipe', '-c:v', 'png', '-',
                ])
                legacy_preview = subprocess.check_output([
                    'ffmpeg', '-v', 'error', '-ss', '0.5', '-i', str(video), '-frames:v', '1',
                    '-f', 'image2pipe', '-c:v', 'png', '-',
                ])
                self.assertNotEqual(opening, legacy_preview)
                with self.subTest(step='pool preview'):
                    self.assertTrue(preview.read_bytes() == opening, '预览图必须是视频开头的画面')

                preview.write_bytes(legacy_preview)
                dance_pool.copy_to_dance_project('local', item_id, project_id)
                reference = dance_clone.folder('local', project_id) / 'reference_first.png'
                with self.subTest(step='promoting an old pool item'):
                    self.assertTrue(reference.read_bytes() == opening, '项目首帧必须匹配视频开头')

    def test_reject_horizontal_and_multicut_dark_flash(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            with mock.patch.object(dance_pool, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone, 'ROOT', fake_root), \
                    mock.patch.object(dance_pool.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_pool.face, 'MODEL_DIR', fake_root / 'missing_models'):
                horiz = fake_root / 'horiz.mp4'
                self._make_clip(horiz, '1280x720', '0xeeeeee', 4.0)
                res_h = dance_pool.save_and_analyze_upload('local', str(uuid.uuid4()), horiz.read_bytes(), 'video/mp4')
                self.assertEqual(res_h['verdict'], 'reject')
                self.assertTrue(any('非竖屏' in w for w in res_h['warnings']))

                w_clip = fake_root / 'w.mp4'
                b_clip = fake_root / 'b.mp4'
                self._make_clip(w_clip, '720x1280', '0xf0f0f0', 1.0)
                self._make_clip(b_clip, '720x1280', '0x080808', 1.0)
                lst = fake_root / 'concat.txt'
                lst.write_text(f"file '{w_clip}'\nfile '{b_clip}'\nfile '{w_clip}'\nfile '{b_clip}'\n", encoding='utf-8')
                cuts_clip = fake_root / 'cuts.mp4'
                subprocess.run(
                    ['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', str(lst), '-c', 'copy', str(cuts_clip)],
                    check=True,
                    capture_output=True,
                )
                res_c = dance_pool.save_and_analyze_upload('local', str(uuid.uuid4()), cuts_clip.read_bytes(), 'video/mp4')
                self.assertEqual(res_c['verdict'], 'reject')
                self.assertGreaterEqual(res_c['metrics']['sceneCuts'], 3)
                self.assertTrue(res_c['metrics']['hasDarkFlash'])

    def test_url_batch_import_rate_limit_aborts_remaining(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            batch_id = str(uuid.uuid4())
            id1, id2 = str(uuid.uuid4()), str(uuid.uuid4())
            with mock.patch.object(dance_pool, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone, 'ROOT', fake_root), \
                    mock.patch.object(dance_pool.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_clone.C, 'ROOT', fake_root), \
                    mock.patch.object(dance_pool.face, 'MODEL_DIR', fake_root / 'missing_models'):
                sample = fake_root / 'reel1.mp4'
                self._make_clip(sample, '720x1280', '0xdddddd', 4.0, with_audio=True)

                def fake_download(url, dst_dir, **_kwargs):
                    if 'Reel1' in url:
                        out = dst_dir / 'video.mp4'
                        shutil.copyfile(sample, out)
                        return out, 'IG Reel 1'
                    raise RuntimeError('触发平台频率限制，请稍后再试（已自动停止后续请求以保护网络与账号）')

                id3 = str(uuid.uuid4())
                dance_pool.prepare_url_import_batch('local', batch_id, [
                    {'id': id1, 'url': 'https://www.instagram.com/reel/Reel1/'},
                    {'id': id2, 'url': 'https://www.instagram.com/reel/Reel2/'},
                    {'id': id3, 'url': 'https://www.instagram.com/reel/Reel3/'},
                ])
                with mock.patch.object(dance_pool, 'download_reel_video', fake_download):
                    dance_pool.run_url_import_batch('local', batch_id, delay_sec=0.0)

                batch = dance_pool.read_url_import_batch('local', batch_id)
                self.assertEqual(batch['items'][0]['status'], 'ready')
                self.assertEqual(batch['items'][0]['analysis']['verdict'], 'pass')
                self.assertTrue((dance_pool.pool_folder('local', id1) / dance_pool.POOL_AUDIO_FILENAME).is_file())
                self.assertEqual(batch['items'][1]['status'], 'failed')
                self.assertEqual(batch['items'][2]['status'], 'failed')
                self.assertIn('中止本批剩余下载', batch['items'][2]['error'])

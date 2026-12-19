from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import httpx
import numpy as np
import soundfile as sf

from studio import explainer_sync as sync


class ExplainerSyncTests(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.timeline = {
            "frames": 48,
            "subtitles": [[1, 23, "Hello."], [24, 45, "Look."]],
            "cut": [
                dict(key="host", file="host.mp4", src=0, start=0, length=24, host=True),
                dict(key="demo", file="demo.mp4", src=12, start=24, length=24, host=False),
            ],
        }
        self.zh = ["你好。", "看这里。"]

    def test_one_missing_translation_does_not_block_another_project(self):
        (self.root / "Bilingual").mkdir()
        outcomes = [FileNotFoundError(2, "missing", "01.zh.json"), ({"id": "b"}, self.root)]
        with patch("sys.argv", ["sync", str(self.root), "01", "02", "02"]), \
             patch("sys.stdout", new_callable=StringIO), patch("sys.stderr", new_callable=StringIO) as err, \
             patch.object(sync, "prepare", side_effect=outcomes), \
             patch.object(sync, "register", return_value={"id": "b", "created": True}) as register:
            with self.assertRaisesRegex(SystemExit, "01$"):
                sync.main()
        self.assertIn("01.zh.json", err.getvalue())
        register.assert_called_once()
        self.assertEqual(sync.read(self.root / "Bilingual/02.receipt.json")["id"], "b")

    def test_absolute_srt_and_segment_times_keep_gaps(self):
        first, second = sync.split_cues(self.timeline, self.zh)
        self.assertEqual(first[0]["startSec"], 1 / 24)
        self.assertEqual(second, [dict(startSec=0, endSec=21 / 24, en="Look.", zh="看这里。")])
        text = sync.bilingual_srt(self.timeline, self.zh)
        self.assertIn("00:00:01,000 --> 00:00:01,875\n看这里。\nLook.", text)
        self.assertIn("00:00:00,042 --> 00:00:00,958", text)

    def test_long_opening_label_fails_before_staging_media(self):
        wav = self.root / 'master.wav'
        sf.write(wav, np.zeros(2 * sync.RATE), sync.RATE, subtype="PCM_24")
        parts = sync.split_cues(self.timeline, self.zh)
        sources = [(self.root / 'unused.mp4', None)] * 2
        for label in ('题' * 31, '题' * 29 + '🎤', '第一行\n第二行'):
            with self.subTest(label=label), self.assertRaisesRegex(ValueError, '第 1 段标签'):
                sync._segments(self.root, self.timeline, parts, sources, wav, {'host': label})
        self.assertEqual(sync._checked_line('题' * 28 + '🎤', 30, '标签'), '题' * 28 + '🎤')
        self.assertFalse(list(self.root.glob('seg_*')))

    def test_rejects_misaligned_text_or_timing(self):
        for zh in ([], ["你好。"], ["你好。", " "], ["a\nb", "c"]):
            with self.assertRaises(ValueError):
                sync.split_cues(self.timeline, zh)
        self.timeline["subtitles"][0][1] = 25
        with self.assertRaises(ValueError):
            sync.split_cues(self.timeline, self.zh)
        self.timeline["subtitles"][0][1] = 23
        self.timeline["cut"][1]["start"] = 25
        with self.assertRaises(ValueError):
            sync.split_cues(self.timeline, self.zh)

    def test_no_outside_media_including_symlinks(self):
        master = self.root / "master"
        master.mkdir()
        outside = self.root / "private.mp4"
        outside.touch()
        (master / "host.mp4").symlink_to(outside)
        with self.assertRaises(ValueError):
            sync._asset_paths(self.timeline, master, master)

    def test_mixed_track_sources_are_separate_and_restricted(self):
        master = self.root / "master"
        master.mkdir()
        (master / "host.mp4").write_bytes(b"host")
        (master / "demo.mp4").write_bytes(b"demo")
        (self.root / "outside.mp4").touch()
        (master / "escape.mp4").symlink_to(self.root / "outside.mp4")
        cut = self.timeline["cut"][0]
        for name, start in (("escape.mp4", 0), ("host.mp4", 0), ("demo.mp4", -1), ("demo.mp4", False)):
            with self.subTest(name=name, start=start), self.assertRaises(ValueError):
                cut.update(flowLayout="pip", broll=dict(file=name, src=start))
                sync._asset_paths(self.timeline, master, master)
        del cut["broll"]
        with self.assertRaises(ValueError):
            sync._asset_paths(self.timeline, master, master)
        cut["broll"] = dict(file="demo.mp4", src=7)
        wav = master / "01master.wav"
        sf.write(wav, np.zeros(2 * sync.RATE), sync.RATE, subtype="PCM_24")
        pieces = sync.split_cues(self.timeline, self.zh)
        for layout in ("auto", "pip", "split", "demo", "presenter"):
            cut["flowLayout"] = layout
            sources = sync._asset_paths(self.timeline, master, master)
            with patch.object(sync, "video_info", return_value={"nb_frames": "30"}), \
                 patch.object(sync, "slice_picture") as trim:
                rows = sync._segments(self.root, self.timeline, pieces, sources, wav, {})
            self.assertEqual(rows[0]["flowLayout"], layout)
            self.assertTrue(rows[0]["hasBroll"])
            self.assertTrue(rows[0]["host"])
            self.assertEqual(rows[1]["flowLayout"], "demo")
            self.assertEqual(trim.call_args_list[0].args, (
                master / "demo.mp4", 7, 24, self.root / "seg_shot_01_broll.mp4",
            ))
            self.assertEqual((self.root / "seg_shot_01_flow_s1.mp4").read_bytes(), b"host")

    def test_mixed_track_readback_requires_both_assets_and_matching_layout(self):
        row = dict(id="shot_01", label="双轨", narration="Demo", subtitles=[{"zh": "演示"}],
                   durationSec=1, host=True, hasBroll=True, flowLayout="pip")
        body = dict(id="id", revision="v", sourceKey="k", segments=[row])
        saved = dict(**row, recordingDurationSec=1, recordingAsset="seg_shot_01_rec.wav",
                     brollAsset="seg_shot_01_broll.mp4", flowClips=[{"asset": "seg_shot_01_flow_s1.mp4"}])
        project = dict(id="id", delivery=dict(revision="v", sourceKey="k"), previewAsset="flow_studio.mp4",
                       segments=[saved])
        with patch.object(sync.httpx, "Client") as ctor:
            client = ctor.return_value.__enter__.return_value
            request = httpx.Request("POST", "http://localhost")
            for change in ({}, {"flowLayout": "demo"}, {"flowClips": []}, {"brollAsset": None},
                           {"brollAsset": "seg_shot_02_broll.mp4"}):
                project["segments"] = [{**saved, **change}]
                client.post.return_value = httpx.Response(201, json=dict(project=project, created=True), request=request)
                client.get.return_value = httpx.Response(200, json=dict(project=project), request=request)
                if change:
                    with self.subTest(change=change), self.assertRaises(RuntimeError):
                        sync.register(body, "http://localhost")
                else:
                    self.assertTrue(sync.register(body, "http://localhost")["created"])

    def test_retry_reuses_media_and_preserves_workshop_edits(self):
        master, films, out = (self.root / name for name in ("master", "Films", "Bilingual"))
        for folder in (master, films, out):
            folder.mkdir()
        (master / "01-timeline.json").write_text(json.dumps(self.timeline))
        (out / "01.zh.json").write_text(json.dumps(self.zh))
        movie = films / "01-film-EN.mp4"
        movie.write_bytes(b"unmodified")
        editorial = master / "01-editorial.json"
        for bad_id in ("../other", "", None, 3):
            editorial.write_text(json.dumps({"voiceId": bad_id}))
            with self.assertRaisesRegex(ValueError, "旁白音色"):
                sync.prepare(self.root, "01")
        editorial.write_text(json.dumps({"voiceId": "a" * 32}))
        (master / "host.mp4").write_bytes(b"host")
        (master / "demo.mp4").write_bytes(b"demo")
        samples = np.array([0.125] * sync.RATE + [-0.125] * sync.RATE)
        sf.write(master / "01master.wav", samples, sync.RATE, subtype="PCM_24")

        def overlay(source, dest, timeline, zh):
            dest.write_bytes(b"dual")

        def clip(source, src, count, dest):
            self.assertEqual((src, count), (12, 24))
            dest.write_bytes(b"clip")

        with patch.object(sync.explainer.config, "ROOT", self.root), \
             patch.object(sync, "video_info", return_value={"nb_frames": "30"}), \
             patch.object(sync, "add_chinese", side_effect=overlay) as encode, \
             patch.object(sync, "slice_picture", side_effect=clip) as trim:
            payload, path = sync.prepare(self.root, "01")
            self.assertEqual(payload["voiceId"], "a" * 32)
            self.assertEqual(payload["segments"][0]["sourceDurationSec"], 1.25)
            self.assertEqual((path / "seg_shot_01_flow_s1.mp4").read_bytes(), b"host")
            for i in range(2):
                wav, rate = sf.read(path / f"seg_shot_{i+1:02d}_rec.wav")
                self.assertEqual(rate, sync.RATE)
                np.testing.assert_array_equal(wav, samples[i*rate:(i+1)*rate])
            preview = path / "chatcut_pack" / "flow_studio.mp4"
            preview.write_bytes(b"user edit")
            self.assertEqual(sync.prepare(self.root, "01"), (payload, path))
            self.assertEqual(preview.read_bytes(), b"user edit")
            encode.assert_called_once()
            trim.assert_called_once()
            (master / "host.mp4").write_bytes(b"new host")
            with self.assertRaises(FileExistsError):
                sync.prepare(self.root, "01")
            srt = next(out.glob("*.srt"))
            srt.write_text("manual edit")
            with self.assertRaises(FileExistsError):
                sync.prepare(self.root, "01")
            self.assertEqual(srt.read_text(), "manual edit")
            self.assertEqual(movie.read_bytes(), b"unmodified")

    def test_local_only_registration_and_readback(self):
        for url in ("https://example.org", "http://localhost@host.invalid", "http://127.0.0.1/proxy"):
            with self.assertRaises(ValueError):
                sync.register({}, url)
        row = dict(id="shot_01", label="示例", narration="Demo", subtitles=[{"zh": "示例"}],
                   durationSec=1, host=False)
        body = dict(id="id", revision="v", sourceKey="k", segments=[row])
        project = dict(id="id", delivery=dict(revision="v", sourceKey="k"), previewAsset="flow_studio.mp4",
                       segments=[dict(**row, recordingDurationSec=1, recordingAsset="a.wav", brollAsset="b.mp4")])
        with patch.object(sync.httpx, "Client") as ctor:
            client = ctor.return_value.__enter__.return_value
            request = httpx.Request("POST", "http://localhost")
            client.post.return_value = httpx.Response(201, json=dict(project=project, created=True), request=request)
            client.get.return_value = httpx.Response(200, json=dict(project=project), request=request)
            self.assertTrue(sync.register(body, "http://localhost")["created"])
            self.assertFalse(ctor.call_args.kwargs["trust_env"])
            with self.assertRaisesRegex(RuntimeError, "旁白音色"):
                sync.register({**body, "voiceId": "a" * 32}, "http://localhost")
            project["segments"] = []
            client.get.return_value = httpx.Response(200, json=dict(project=project), request=request)
            with self.assertRaises(RuntimeError):
                sync.register(body, "http://localhost")

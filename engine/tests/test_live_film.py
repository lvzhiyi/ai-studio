import io
import shutil
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock

from PIL import Image
from starlette.testclient import TestClient

from studio import config, explainer, live_film as film, live_take
from studio.web import app as web_app


class LiveFilmTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.enterContext(mock.patch.object(config, "ROOT", Path(temp.name)))
        ident = str(uuid.uuid4())
        self.url = "/api/explainer/local/" + ident
        self.root = explainer.folder("local", ident)
        self.root.mkdir(parents=True)
        self.client = TestClient(web_app.create_app())
        self.addCleanup(self.client.close)

    def test_reject_invalid_request_and_out_of_scope_media(self):
        post = self.client.post
        self.assertEqual(post(self.url + "/live/run", json={}).status_code, 404)
        self.assertEqual(post(self.url + "/live/process", json=[]).status_code, 400)
        self.assertEqual(post(self.url + "/live/process", json={"sourceAsset": "../a.mov"}).status_code, 400)
        self.assertEqual(post(self.url + "/live/render", json={"takes": []}).status_code, 400)
        with mock.patch.object(film, "LIMIT", 3):
            self.assertEqual(self.client.put(self.url + "/live/source", content=b"not a video").status_code, 413)
        self.assertEqual(self.client.put(self.url + "/live/source", content=b"#EXTM3U").status_code, 400)
        self.assertIsNone(film.media_type("live_edit_" + "4"*32 + ".webm"))
        for ext in ["webm", "mov", "mp4"]:
            name = "live_raw_" + "a"*32 + "." + ext
            self.assertTrue(film.media_type(name))
            self.assertIsNone(film.media_type("../" + name))
            path = self.root / name
            path.symlink_to(Path(__file__).resolve())
            with self.assertRaises(ValueError):
                film.process(self.root, {"sourceAsset": name})
            self.assertEqual(self.client.get(self.url + "/media/" + name).status_code, 404)

    def test_failed_edit_is_atomic_and_original_can_be_retried(self):
        def broken(src, dest, **kwargs):
            dest.write_bytes(b"incomplete")
            self.assertTrue(film.busy(self.root))
            with self.assertRaises(ValueError):
                film.run(self.root, film.render, {})
            raise RuntimeError("private data")
        src = self.root / ("live_raw_" + "a"*32 + ".mp4")
        src.write_bytes(b"original")
        with mock.patch.object(live_take, "process_take", side_effect=broken):
            res = self.client.post(self.url + "/live/process", json={"sourceAsset": src.name})
        self.assertEqual(res.status_code, 400)
        self.assertNotIn("private data", res.text)
        self.assertEqual(src.read_bytes(), b"original")
        self.assertEqual(list(self.root.iterdir()), [src])
        self.assertFalse(film.busy(self.root))

    def test_reject_invalid_cues(self):
        for event in [None, {}, {"startSec": 0, "endSec": 2, "text": ""},
                      {"startSec": -1, "endSec": 2}, {"startSec": 0, "endSec": float("nan")},
                      {"startSec": 4, "endSec": 5}]:
            with self.assertRaises((ValueError, KeyError)):
                film._events([event], 3)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_end_to_end_first_subtitle_cutaway_and_return_to_camera(self):
        clip = self.root / "test.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=320x180:r=30:d=1.2",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-c:v", "libx264",
                        "-c:a", "aac", str(clip)], check=True)
        source = self.client.put(self.url + "/live/source", content=clip.read_bytes(),
                                 headers={"content-type": "video/mp4"}).json()
        self.assertEqual((self.root / source["sourceAsset"]).read_bytes(), clip.read_bytes())
        # 只替代离线模型，实际执行音视频清剪、两段拼接、PNG 插入和字幕合成。
        with mock.patch.object(live_take, "_transcribe", return_value=[dict(start=0, end=.8, text="看这里")]):
            edit = self.client.post(self.url + "/live/process", json={**source, "beauty": False,
                                    "cleanup": False, "denoise": False}).json()
        self.assertEqual(edit["transcript"], "看这里")
        broll = self.root / "seg_intro_broll.png"
        Image.new("RGB", (320, 180), "red").save(broll)
        take = {"asset": edit["asset"], "cues": edit["cues"], "matches": [
            dict(startSec=.1, endSec=.6, label="演示", brollAsset=broll.name),
            dict(startSec=.7, endSec=1, label="重点"),
        ]}
        res = self.client.post(self.url + "/live/render", json={"aspectRatio": "16:9", "takes": [take, take]})
        self.assertEqual(res.status_code, 200, res.text)
        asset = res.json()["filmAsset"]
        self.assertAlmostEqual(res.json()["filmDurationSec"], 2.4, delta=.07)
        dst = self.root / asset
        has_video, has_audio, seconds = explainer._probe_streams(dst)
        self.assertTrue(has_video and has_audio)
        self.assertAlmostEqual(seconds, 2.4, delta=.07)
        partial = self.client.get(self.url + "/media/" + asset, headers={"Range": "bytes=0-15"})
        self.assertEqual(partial.status_code, 206)
        self.assertEqual(partial.content, dst.read_bytes()[:16])

        def frame(time):
            data = subprocess.check_output(["ffmpeg", "-v", "error", "-ss", str(time), "-i", str(dst),
                                            "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "-"])
            return Image.open(io.BytesIO(data)).convert("RGB")

        insert = frame(.3)
        self.assertEqual(insert.size, (1920, 1080))
        self.assertGreater(insert.getpixel((960, 540))[0], 220)
        self.assertGreater(insert.crop((680, 920, 1240, 1020)).getextrema()[1][1], 180)
        self.assertGreater(frame(.9).getpixel((960, 540))[2], 220)
        self.assertGreater(frame(1.5).getpixel((960, 540))[0], 220)

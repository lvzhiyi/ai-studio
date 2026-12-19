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

from studio import config, explainer, live_film as film, live_studio, live_take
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

    def test_studio_rejects_missing_frames_overlap_and_nonlocal_requests(self):
        for spans in [[], [(0, .4), (.5, 1)], [(0, .6), (.5, 1)], [(0, .999), (.999, 1)], [(0, .8)]]:
            with self.assertRaises(ValueError):
                live_studio.validate_visuals([(a, b, "出镜", None) for a, b in spans], 30, 30)
        with self.assertRaisesRegex(ValueError, "模板"):
            live_studio.prepare(self.root)
        body = {"takes": [{}], "aspectRatio": "16:9", "studio": True}
        with mock.patch.object(film, "render") as renderer:
            url = self.url.replace("/local/", "/" + "a"*64 + "/")
            self.assertEqual(self.client.post(url + "/live/render", json=body).status_code, 400)
            renderer.assert_not_called()
        with self.assertRaisesRegex(ValueError, "16:9"):
            film.render(self.root, {**body, "aspectRatio": "9:16"})

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_studio_uses_only_explicit_visuals_and_preserves_audio_across_batches(self):
        camera = self.root / ("live_edit_" + "2"*32 + ".mp4")
        stage = self.root / "stage.mp4"
        for color, path in [("blue", camera), ("lime", stage)]:
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color={color}:s=160x90:r=30:d=1",
                            "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "libx264",
                            "-c:a", "aac", str(path)], check=True)
        demo = "seg_slide_broll.png"
        Image.new("RGB", (80, 60), "red").save(self.root / demo)
        shots = [dict(label="镜头", startSec=i/10, endSec=(i+1)/10,
                      **({"brollAsset": demo} if i % 2 else {})) for i in range(10)]
        body = {"aspectRatio": "16:9", "studio": True,
                "takes": [{"asset": camera.name, "cues": [], "matches": shots}]}
        with mock.patch.object(live_studio, "prepare") as prepare, \
                mock.patch.object(live_studio, "render_shot", return_value=stage) as render:
            result = film.render(self.root, body)
            prepare.assert_called_once()
            self.assertEqual(render.call_count, 5)
            self.assertTrue(result["studio"])
            self.assertEqual(result["studioShots"], 5)
            output = self.root / result["filmAsset"]
            self.assertTrue(explainer._probe_streams(output)[1])
            rgb = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(output), "-vf",
                                           "crop=8:8,scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
            self.assertEqual(len(rgb), 30*3)
            for i in range(30):
                self.assertGreater(rgb[i*3 + (0 if i//3 % 2 else 1)], 170)
            render.side_effect = ValueError("人像跟踪中断")
            with self.assertRaisesRegex(ValueError, "跟踪中断"):
                film.render(self.root, body)
            self.assertEqual(list(self.root.glob("live_film_*.mp4")), [output])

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

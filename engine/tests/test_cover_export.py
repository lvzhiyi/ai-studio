"""口播封面 HTTP、素材包与预览一致性回归。"""
import io
import json
import shutil
import subprocess
import tempfile
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest import mock

from PIL import Image
from starlette.testclient import TestClient

from studio import config, cover, explainer, face
from studio.web import app as web_app


FORMATS = {
    "16:9": ("cover_16_9.png", (1920, 1080)),
    "6:7": ("cover_6_7.png", (1080, 1260)),
    "9:16": ("cover.png", (1080, 1920)),
    "3:4": ("cover_3_4.png", (1080, 1440)),
}
ALL_RATIOS = {
    **FORMATS,
    "4:3": ("cover_4_3.png", (1200, 900)),
}


class CoverExportTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for module in (config, explainer.C, web_app):
            self.enterContext(mock.patch.object(module, "ROOT", root))
        self.enterContext(mock.patch.object(face, "MODEL_DIR", root))
        self.client = TestClient(web_app.create_app())
        self.addCleanup(self.client.close)
        ident = str(uuid.uuid4())
        self.url = f"/api/explainer/local/{ident}"
        self.work = explainer.folder("local", ident)
        self.work.mkdir(parents=True)
        self.legacy = {"title": "旧项目", "segments": [{"id": "main", "narration": "第一段口播"}]}

    def _post(self, route, payload):
        response = self.client.post(f"{self.url}/{route}", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def _upload(self, color, size=(120, 90)):
        buf = io.BytesIO()
        Image.new("RGBA", size, color).save(buf, format="PNG")
        response = self.client.put(f"{self.url}/cover-source", content=buf.getvalue(),
                                   headers={"content-type": "image/png"})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_publish_covers_have_separate_cache_and_sources(self):
        self._upload("red")
        ident = str(uuid.uuid4())
        payload = {"title": "发布专用", "coverDesign": {"source": "upload"}, "publishId": ident}
        result = self._post("covers", payload)
        folder = config.ROOT / "output" / "_publish" / ident / "covers"
        images = [folder / name for item in result["candidates"] for name in item["assets"].values()]
        self.assertEqual(len(images), 15)
        self.assertTrue(all(p.is_file() for p in images))
        self.assertFalse(any(cover.ASSET_RE.fullmatch(p.name) for p in self.work.iterdir()))
        original = images[0].read_bytes()
        other = str(uuid.uuid4())
        upload = explainer.folder("local", other)
        upload.mkdir(parents=True)
        Image.new("RGB", (120, 90), "blue").save(upload / "cover_source.png")
        changed = self._post("covers", {**payload, "publishUploadId": other})
        self.assertNotEqual(changed["version"], result["version"])
        self.assertEqual(images[0].read_bytes(), original)
        self.assertEqual(self._post("covers", payload)["version"], result["version"])
        choice = {"packId": ident, "version": changed["version"], "template": "metric"}
        exported = self._post("export-pack", {**self.legacy, "publishCover": choice})
        with zipfile.ZipFile(self.work / exported["zipAsset"]) as archive:
            for ratio, (name, _) in FORMATS.items():
                asset = changed["candidates"][2]["assets"][ratio]
                self.assertEqual(archive.read(name), (folder / asset).read_bytes())
        for key in ("packId", "version", "template"):
            response = self.client.post(f"{self.url}/export-pack", json={
                **self.legacy, "publishCover": {**choice, key: "../bad"},
            })
            self.assertEqual(response.status_code, 400)
        for key in ("publishId", "publishUploadId"):
            bad = self.client.post(f"{self.url}/covers", json={**payload, key: "../bad"})
            self.assertEqual(bad.status_code, 400)

    def test_upload_validation_and_media_whitelist(self):
        uploaded = self._upload("red", size=(2560, 320))
        self.assertEqual(uploaded, {"asset": "cover_source.png", "width": 2048, "height": 256})
        url = f"{self.url}/media/cover_source.png"
        original = self.client.get(url)
        self.assertEqual(original.status_code, 200)
        self.assertEqual(original.headers["content-type"], "image/png")
        with Image.open(io.BytesIO(original.content)) as image:
            self.assertEqual(image.mode, "RGB")
        for mime, data in (("image/png", b""), ("image/png", b"bad"), ("video/mp4", original.content)):
            with self.subTest(mime=mime, size=len(data)):
                response = self.client.put(f"{self.url}/cover-source", content=data, headers={"content-type": mime})
                self.assertEqual(response.status_code, 400)
        with mock.patch.object(explainer, "MAX_AVATAR_IMAGE_BYTES", 32):
            response = self.client.put(f"{self.url}/cover-source", content=original.content,
                                       headers={"content-type": "image/png"})
            self.assertEqual(response.status_code, 413)
        self.assertEqual(self.client.get(url).content, original.content)
        for name in (".cover_recording.png", "cover_bad_portrait_9_16.png", "cover_" + "a" * 32 + "_portrait_9_16.png"):
            # 即使项目内部有文件，预览路由也不应读取未知文件名或符号链接。
            path = self.work / name
            if cover.ASSET_RE.fullmatch(name):
                path.symlink_to(self.work / "cover_source.png")
            else:
                path.write_bytes(original.content)
            self.assertEqual(self.client.get(f"{self.url}/media/{name}").status_code, 404)

    def test_invalid_preview_requests_never_write_candidates(self):
        for payload in (
            [], {"segments": {}}, {"coverDesign": None}, {"coverDesign": {"template": "unknown"}},
            {"coverDesign": {"source": "broll:../old"}}, {"coverDesign": {"source": "upload"}},
            {"coverDesign": {"focalPoint": {"x": 0.5, "y": 1.1}}},
            {"coverDesign": {"focalPoint": {"x": True, "y": 0}}},
            {"coverTitle": "长" * 81}, {"coverSubtitle": "字" * 41}, {"coverDesign": {"highlight": "词" * 25}},
        ):
            with self.subTest(payload=payload):
                response = self.client.post(f"{self.url}/covers", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertTrue(response.json()["error"])
        self.assertFalse(list(self.work.glob("cover*.png")))

    def test_old_exports_are_replaced_and_selected_preview_is_identical_in_zip(self):
        for name, _ in FORMATS.values():
            Image.new("RGB", (8, 8), "red").save(self.work / name)
        first = self._post("export-pack", self.legacy)
        self.assertEqual(first["coverTemplate"], "portrait")
        old = (self.work / "cover.png").read_bytes()
        with Image.open(io.BytesIO(old)) as image:
            self.assertEqual(image.size, FORMATS["9:16"][1])

        updated = {**self.legacy, "coverTitle": "3 步剪好口播", "coverSubtitle": "剪辑教程"}
        preview = self._post("covers", updated)
        self.assertNotEqual(preview["version"], first["coverVersion"])
        self.assertEqual((self.work / "cover.png").read_bytes(), old)
        candidates = {item["template"]: item for item in preview["candidates"]}
        self.assertEqual(set(candidates), {"portrait", "product", "metric"})
        for item in candidates.values():
            self.assertEqual(item["source"], "text")
            self.assertEqual(set(item["assets"]), set(ALL_RATIOS))
            for ratio, asset in item["assets"].items():
                with Image.open(self.work / asset) as image:
                    self.assertEqual(image.size, ALL_RATIOS[ratio][1])
        self.assertNotEqual((self.work / candidates["portrait"]["assets"]["9:16"]).read_bytes(), old)

        selected = {**updated, "coverDesign": {"template": "metric", "locked": True}}
        with mock.patch.object(cover, "render", side_effect=AssertionError("切换模板应复用候选图")):
            result = self._post("export-pack", selected)
        self.assertEqual(result["coverTemplate"], "metric")
        self.assertEqual(result["coverVersion"], preview["version"])
        with zipfile.ZipFile(self.work / result["zipAsset"]) as archive:
            manifest = json.loads(archive.read("manifest.json"))
            self.assertEqual(manifest["coverVersion"], preview["version"])
            self.assertEqual(manifest["coverTemplate"], "metric")
            self.assertEqual({n for n in archive.namelist() if n.startswith("cover")}, {v[0] for v in ALL_RATIOS.values()})
            for ratio, (name, _) in FORMATS.items():
                asset = candidates["metric"]["assets"][ratio]
                response = self.client.get(f"{self.url}/media/{asset}")
                self.assertEqual(response.status_code, 200)
                self.assertEqual(archive.read(name), response.content)
                self.assertEqual(self.client.get(f"{self.url}/media/{name}").content, response.content)
                field = f"cover{ratio.replace(':', 'x')}Path"
                self.assertEqual(Path(result[field]).read_bytes(), response.content)
                self.assertEqual(result[field], manifest[field])

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_audio_only_project_includes_all_covers_without_video(self):
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.8",
            "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", str(self.work / "seg_main_rec.wav"),
        ], check=True, capture_output=True)
        result = self._post("export-pack", self.legacy)
        self.assertEqual(result["recordedCount"], 1)
        self.assertIsNone(result["arollAsset"])
        with zipfile.ZipFile(self.work / result["zipAsset"]) as archive:
            self.assertIn("clips/01_main.wav", archive.namelist())
            for name, size in FORMATS.values():
                with Image.open(io.BytesIO(archive.read(name))) as image:
                    self.assertEqual(image.size, size)

    def test_replacing_upload_or_changing_source_invalidates_cache(self):
        payload = {**self.legacy, "coverDesign": {"source": "upload"}}
        self._upload("red")
        # 此处只测缓存，缩小画布，降低多轮候选生成开销。
        sizes = {key: (w // 4, h // 4) for key, (_, (w, h)) in ALL_RATIOS.items()}
        with mock.patch.object(cover, "COVER_RATIOS", sizes):
            initial = self._post("covers", payload)
            with mock.patch.object(cover, "render", side_effect=AssertionError("相同输入不应重绘")):
                self.assertEqual(self._post("covers", payload), initial)
            self._upload("blue")
            replaced = self._post("covers", payload)
            self.assertNotEqual(replaced["version"], initial["version"])
            self.assertTrue(all(item["source"] == "upload" for item in replaced["candidates"]))
            changed = self._post("covers", self.legacy)
            self.assertNotEqual(changed["version"], replaced["version"])
            self.assertTrue(all(item["source"] == "text" for item in changed["candidates"]))
            self._post("covers", {**payload, "themeAccent": "cyan"})
            self.assertLessEqual(sum(bool(cover.ASSET_RE.fullmatch(p.name)) for p in self.work.iterdir()), 3 * 15)
            self.assertTrue((self.work / "cover_source.png").is_file())

import base64
import json
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import MagicMock, patch

from PIL import Image
from starlette.testclient import TestClient

from studio import face, lab, llm, remote_media, tts, vision
from studio.web import app, assets, characters, jobs, projects


def _png_bytes(color: str = "navy") -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, format="PNG")
    return buf.getvalue()


def _png_data_url(color: str = "navy") -> str:
    return "data:image/png;base64," + base64.b64encode(_png_bytes(color)).decode("ascii")


class LabModuleTest(unittest.TestCase):
    def test_next_quick_path_avoids_same_second_collision(self):
        with tempfile.TemporaryDirectory() as directory:
            quick_dir = Path(directory) / "_quick"
            with patch.object(lab, "QUICK_DIR", quick_dir), patch.object(lab.time, "strftime", return_value="20261214-120000"):
                first = lab.next_quick_path("png")
                self.assertEqual(first.name, "20261214-120000.png")
                first.write_bytes(b"1")
                second = lab.next_quick_path("png")
                self.assertEqual(second.name, "20261214-120000-2.png")
                second.write_bytes(b"2")
                third = lab.next_quick_path("png")
                self.assertEqual(third.name, "20261214-120000-3.png")

    def test_prepare_job_validation_and_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            quick_dir = root / "output" / "_quick"
            spec_root = root / "tmp" / "lab-jobs"
            quick_dir.mkdir(parents=True)
            sample_png = quick_dir / "20261214-120000.png"
            sample_png.write_bytes(_png_bytes())

            with (
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(lab, "SPEC_ROOT", spec_root),
                patch.object(assets, "ROOT", root),
                patch.object(characters, "ROOT", root),
                patch.object(projects, "OUTPUT", root / "output"),
            ):
                # Video: character_reference without image fails and leaves no leftover spec dir
                with self.assertRaises(ValueError):
                    lab.prepare_job("video", {"prompt": "girl smiles", "character_reference": True})
                self.assertEqual(list(spec_root.glob("*")), [])

                # Video: path traversal rejected
                with self.assertRaises(ValueError):
                    lab.prepare_job("video", {"prompt": "walk", "quick_image": "../evil.png"})

                # Video: valid inline upload saves ref.png inside spec dir and cleans up
                token, argv, title, has_upload = lab.prepare_job("video", {
                    "prompt": "camera pans slowly",
                    "duration": 6,
                    "seed": 123,
                    "reference": _png_data_url(),
                })
                self.assertTrue(has_upload)
                self.assertEqual(argv, ["video", "--lab-spec", token])
                self.assertIn("图生视频", title)
                self.assertTrue((spec_root / token / "ref.png").is_file())
                lab.cleanup_spec(token)
                self.assertFalse((spec_root / token).exists())

                # TTS: asset clone missing ref audio rejected
                voice = assets.save("local", "voices", {"name": "CloneA", "mode": "clone", "ref_text": ""})
                with self.assertRaises(ValueError):
                    lab.prepare_job("tts", {"text": "你好", "mode": "asset", "voice_asset_id": voice["id"]})

                # TTS: builtin succeeds
                token_tts, argv_tts, title_tts, has_upload_tts = lab.prepare_job("tts", {
                    "text": "你好世界",
                    "mode": "builtin",
                    "voice": "Vivian",
                    "instruct": "温柔慢速",
                })
                self.assertFalse(has_upload_tts)
                self.assertEqual(argv_tts, ["tts", "--lab-spec", token_tts])
                self.assertEqual(title_tts, "实验室 · 试一段配音")
                lab.cleanup_spec(token_tts)

                # QA: character without portraits rejected
                role = characters.save("local", {"name": "主角", "look": "短发", "voice": "Vivian", "emotion": ""})
                with self.assertRaises(ValueError):
                    lab.prepare_job("qa-check", {"candidate_quick": "20261214-120000.png", "character_id": role["id"]})

                # QA: add portrait & prepare with_vision
                (characters.folder("local", role["id"]) / "portrait.png").write_bytes(_png_bytes("teal"))
                token_qa, argv_qa, title_qa, has_upload_qa = lab.prepare_job("qa-check", {
                    "candidate_quick": "20261214-120000.png",
                    "character_id": role["id"],
                    "with_vision": True,
                    "description": "近景人像",
                })
                self.assertFalse(has_upload_qa)
                self.assertEqual(argv_qa, ["qa-check", "--lab-spec", token_qa, "--with-vision"])
                self.assertIn("看图", title_qa)
                lab.cleanup_spec(token_qa)

    def test_run_video_remote_character_ref_and_sidecar(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            quick_dir = root / "output" / "_quick"
            quick_dir.mkdir(parents=True)
            ref_img = root / "portrait.png"
            ref_img.write_bytes(_png_bytes())

            fake_remote = MagicMock(spec=remote_media.RemoteVideo)
            fake_remote.check.return_value = []
            fake_remote.generate.side_effect = lambda image, prompt, frames, out, seed, **kw: (
                Path(out).write_bytes(b"\x00\x00\x00\x18ftypmp42"),
                {"sec": 12.3, "peak_gb": None},
            )[1]

            with (
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(lab.i2v, "make_engine", return_value=fake_remote),
                patch.object(lab.remote_media, "supports_reference", return_value=True),
            ):
                out = lab.run_video(
                    {"i2v": {"fps": 24}},
                    prompt="she turns and smiles",
                    image=ref_img,
                    duration=5.0,
                    seed=77,
                    character_reference=True,
                    source_label="角色：林夏（正面半身）",
                )
                self.assertTrue(out.is_file())
                call_kwargs = fake_remote.generate.call_args.kwargs
                self.assertTrue(call_kwargs["character_reference"])
                self.assertEqual(call_kwargs["seed"], 77)
                prompt_sent = fake_remote.generate.call_args.args[1]
                self.assertIn("@Image1", prompt_sent)

                items = lab.list_items()
                self.assertEqual(len(items["videos"]), 1)
                self.assertEqual(items["videos"][0]["mode"], "ref")
                self.assertEqual(items["videos"][0]["seed"], 77)
                self.assertEqual(items["videos"][0]["source_label"], "角色：林夏（正面半身）")

            # Character reference fails clearly when video model is local LTX
            fake_local = MagicMock()
            fake_local.check.return_value = []
            with (
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(lab.i2v, "make_engine", return_value=fake_local),
            ):
                with self.assertRaises(ValueError):
                    lab.run_video({"i2v": {}}, prompt="smile", image=ref_img, character_reference=True)

    def test_run_tts_writes_wav_and_duration_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            quick_dir = Path(directory) / "_quick"
            with (
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(tts.Voice, "say", side_effect=lambda text, out_path, **kw: Path(out_path).write_bytes(b"RIFF")),
                patch.object(tts, "duration", return_value=3.42),
            ):
                out = lab.run_tts({"tts": {}}, text="测试台词", mode="builtin", voice="Vivian", instruct="自然")
                self.assertTrue(out.is_file())
                items = lab.list_items()
                self.assertEqual(len(items["audios"]), 1)
                self.assertEqual(items["audios"][0]["duration"], 3.42)
                self.assertEqual(items["audios"][0]["text"], "测试台词")

    def test_run_qa_check_human_and_non_human_reports(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            quick_dir = root / "output" / "_quick"
            quick_dir.mkdir(parents=True)
            cand = quick_dir / "20261214-120000.png"
            cand.write_bytes(_png_bytes())
            portrait = root / "portrait.png"
            portrait.write_bytes(_png_bytes("teal"))
            upload_cand = root / "upload.png"
            upload_cand.write_bytes(_png_bytes("red"))

            matcher = MagicMock()
            matcher.features.side_effect = [
                [{"feature": "cand-vec", "box": [1, 2, 30, 40], "det_score": 0.96, "face_h": 0.32, "yaw": -0.05}],
                [{"feature": "ref-vec", "box": [0, 0, 30, 40], "det_score": 0.99, "face_h": 0.4, "yaw": 0.0}],
            ]
            matcher.similarity.return_value = 0.6123

            with (
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(face, "FaceMatcher", return_value=matcher),
                patch.object(llm, "available", return_value=True),
                patch.object(vision, "review", return_value={
                    "match_score": 5, "defects": [], "summary": "人物清晰", "extreme_expression": False,
                }),
                patch.object(lab.time, "strftime", return_value="20261214-120000"),
            ):
                report_path = lab.run_qa_check(
                    {"qa": {"face_threshold": 0.4}, "lmstudio": {}},
                    candidate=cand,
                    candidate_label="实验室图片：20261214-120000.png",
                    ref_type="character",
                    character_id="a" * 32,
                    character_name="林夏",
                    subject_type="human",
                    character_portraits=[("正面半身", str(portrait))],
                    with_vision=True,
                    description="室内微笑",
                )
                self.assertTrue(report_path.is_file())
                reports = lab.list_items()["qa_reports"]
                self.assertEqual(len(reports), 1)
                self.assertEqual(reports[0]["best_similarity"], 0.612)
                self.assertEqual(reports[0]["best_ref_label"], "正面半身")
                self.assertEqual(reports[0]["vision"]["match_score"], 5)

            # Non-human + uploaded candidate copies snapshot into qa dir and forwards ref_images to vision
            matcher2 = MagicMock()
            matcher2.features.return_value = []
            with (
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(face, "FaceMatcher", return_value=matcher2),
                patch.object(llm, "available", return_value=True),
                patch.object(vision, "review", return_value={
                    "match_score": 4, "defects": ["轻微反光"], "summary": "猫咪一致", "extreme_expression": False,
                }) as mock_review,
                patch.object(lab.time, "strftime", return_value="20261214-120001"),
            ):
                lab.run_qa_check(
                    {"qa": {"face_threshold": 0.4}, "lmstudio": {}},
                    candidate=upload_cand,
                    candidate_label="本地上传待测图",
                    candidate_is_upload=True,
                    ref_type="character",
                    character_id="b" * 32,
                    character_name="橘猫",
                    subject_type="animal",
                    character_portraits=[("正面肖像", str(portrait))],
                    with_vision=True,
                    description="",
                )
                self.assertIsNotNone(mock_review.call_args.kwargs["ref_images"])
                reports = lab.list_items()["qa_reports"]
                self.assertEqual(len(reports), 2)
                self.assertEqual(reports[0]["candidate_url"], "/files/_quick/qa/20261214-120001-candidate.png")

    def test_queue_classification_and_http_endpoints(self):
        self.assertEqual(jobs.classify_job_queue("video", ["video", "--lab-spec", "x"], {}), "local")
        self.assertEqual(jobs.classify_job_queue("video", ["video", "--lab-spec", "x"], {"STUDIO_VIDEO_GRANT": "g"}), "remote")
        self.assertEqual(jobs.classify_job_queue("tts", ["tts", "--lab-spec", "x"], {"STUDIO_VIDEO_GRANT": "g"}), "local")
        self.assertEqual(jobs.classify_job_queue("qa-check", ["qa-check", "--lab-spec", "x"], {}), "remote")
        self.assertEqual(jobs.classify_job_queue("qa-check", ["qa-check", "--lab-spec", "x", "--with-vision"], {}), "local")
        self.assertEqual(jobs.classify_job_queue("qa-check", ["qa-check", "--lab-spec", "x", "--with-vision"], {"STUDIO_TEXT_GRANT": "g"}), "remote")

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            quick_dir = root / "output" / "_quick"
            spec_root = root / "tmp" / "lab-jobs"
            jobs_dir = root / "output" / "_web" / "jobs"
            quick_dir.mkdir(parents=True)
            (quick_dir / "20261214-120000-2.png").write_bytes(_png_bytes())
            (quick_dir / "20261214-120000.mp4").write_bytes(b"mp4data")
            (quick_dir / "20261214-120000.wav").write_bytes(b"wavdata")
            with (
                patch.object(app, "ROOT", root),
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(lab, "SPEC_ROOT", spec_root),
                patch.object(jobs, "JOBS_DIR", jobs_dir),
            ):
                with patch.object(jobs.threading.Thread, "start"):
                    mgr = jobs.JobManager()
                with patch.object(app, "manager", return_value=mgr):
                    client = TestClient(app.create_app())
                    res_items = client.get("/api/lab/items")
                    self.assertEqual(res_items.status_code, 200)
                    payload = res_items.json()
                    self.assertEqual(payload["images"], ["20261214-120000-2.png"])
                    self.assertEqual(payload["videos"][0]["name"], "20261214-120000.mp4")
                    self.assertEqual(payload["audios"][0]["name"], "20261214-120000.wav")

                    self.assertEqual(client.get("/api/quick-images").json()["filenames"], ["20261214-120000-2.png"])
                    self.assertEqual(client.get("/api/lab/download/20261214-120000.mp4").status_code, 200)
                    self.assertEqual(client.get("/api/lab/download/../bad.mp4").status_code, 404)

                    post_res = client.post("/api/jobs", json={
                        "kind": "video",
                        "options": {"prompt": "wind blows", "quick_image": "20261214-120000-2.png", "duration": 5},
                    })
                    self.assertEqual(post_res.status_code, 201, post_res.text)
                    job_id = post_res.json()["id"]
                    token = lab.extract_spec_token(post_res.json()["argv"])
                    self.assertIsNotNone(token)
                    self.assertTrue((spec_root / token / "spec.json").is_file())
                    mgr.cancel(job_id)
                    self.assertFalse((spec_root / token).exists())

    def test_delete_lab_items_and_security_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            quick_dir = root / "output" / "_quick"
            qa_dir = quick_dir / "qa"
            jobs_dir = root / "output" / "_web" / "jobs"
            qa_dir.mkdir(parents=True)

            img_keep = quick_dir / "20261214-120000.png"
            img_del = quick_dir / "20261214-120001.png"
            img_keep.write_bytes(_png_bytes("navy"))
            img_del.write_bytes(_png_bytes("teal"))
            (quick_dir / "20261214-120001.png.json").write_text('{"seed": 1}', encoding="utf-8")

            vid = quick_dir / "20261214-120000.mp4"
            vid.write_bytes(b"mp4data")
            (quick_dir / "20261214-120000.mp4.json").write_text('{"prompt": "hi"}', encoding="utf-8")

            aud = quick_dir / "20261214-120000.wav"
            aud.write_bytes(b"wavdata")
            (quick_dir / "20261214-120000.wav.json").write_text('{"text": "hi"}', encoding="utf-8")

            qa_json = qa_dir / "20261214-120000.json"
            qa_cand = qa_dir / "20261214-120000-candidate.png"
            qa_ref = qa_dir / "20261214-120000-ref.png"
            qa_json.write_text('{"id": "20261214-120000"}', encoding="utf-8")
            qa_cand.write_bytes(_png_bytes("red"))
            qa_ref.write_bytes(_png_bytes("green"))

            outside = root / "outside.png"
            outside.write_bytes(_png_bytes("black"))
            symlink_img = quick_dir / "20261214-120009.png"
            symlink_img.symlink_to(outside)

            with (
                patch.object(app, "ROOT", root),
                patch.object(lab, "QUICK_DIR", quick_dir),
                patch.object(jobs, "JOBS_DIR", jobs_dir),
            ):
                with self.assertRaises(ValueError):
                    lab.delete_item("unknown", "20261214-120000.png")

                with self.assertRaises(projects.NotFound):
                    lab.delete_item("image", "../outside.png")
                with self.assertRaises(projects.NotFound):
                    lab.delete_item("image", "20261214-120009.png")
                self.assertTrue(outside.is_file())

                client = TestClient(app.create_app())

                self.assertEqual(client.delete("/api/lab/items/badkind/20261214-120000.png").status_code, 400)
                self.assertEqual(client.delete("/api/lab/items/image/not-valid.png").status_code, 404)
                self.assertEqual(client.delete("/api/lab/items/image/20261214-120009.png").status_code, 404)

                res_img = client.delete("/api/lab/items/image/20261214-120001.png")
                self.assertEqual(res_img.status_code, 200)
                self.assertFalse(img_del.exists())
                self.assertFalse((quick_dir / "20261214-120001.png.json").exists())

                res_vid = client.delete("/api/lab/items/video/20261214-120000.mp4")
                self.assertEqual(res_vid.status_code, 200)
                self.assertFalse(vid.exists())
                self.assertFalse((quick_dir / "20261214-120000.mp4.json").exists())

                res_aud = client.delete("/api/lab/items/audio/20261214-120000.wav")
                self.assertEqual(res_aud.status_code, 200)
                self.assertFalse(aud.exists())
                self.assertFalse((quick_dir / "20261214-120000.wav.json").exists())

                res_qa = client.delete("/api/lab/items/qa/20261214-120000")
                self.assertEqual(res_qa.status_code, 200)
                self.assertFalse(qa_json.exists())
                self.assertFalse(qa_cand.exists())
                self.assertFalse(qa_ref.exists())
                self.assertTrue(img_keep.is_file())

                payload = client.get("/api/lab/items").json()
                self.assertEqual(payload["images"], ["20261214-120000.png"])
                self.assertEqual(payload["videos"], [])
                self.assertEqual(payload["audios"], [])
                self.assertEqual(payload["qa_reports"], [])
                self.assertEqual(client.get("/api/quick-images").json()["filenames"], ["20261214-120000.png"])

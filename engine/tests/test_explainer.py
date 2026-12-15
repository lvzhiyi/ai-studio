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

from studio import config, explainer
from studio.web import app as web_app


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
class ExplainerPipelineTest(unittest.TestCase):
    def _make_av_clip(self, path: Path, duration: float = 1.6) -> bytes:
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y",
                "-f", "lavfi", "-i", f"testsrc2=s=640x480:r=30:d={duration}",
                "-f", "lavfi", "-i", f"sine=frequency=520:duration={duration}",
                "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                str(path),
            ],
            check=True,
            capture_output=True,
        )
        return path.read_bytes()

    def _count_video_frames(self, path: Path) -> int:
        res = subprocess.run(
            [
                "ffprobe", "-v", "error",
                "-select_streams", "v:0",
                "-count_packets",
                "-show_entries", "stream=nb_read_packets",
                "-of", "csv=p=0",
                str(path),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        return int(res.stdout.strip().splitlines()[0])

    def _make_wav(self, path: Path, duration: float = 1.2) -> None:
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y",
                "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}",
                "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le",
                str(path),
            ],
            check=True,
            capture_output=True,
        )

    def test_path_and_seg_id_validation(self):
        ident = str(uuid.uuid4())
        p = explainer.folder("local", ident)
        self.assertTrue(str(p).endswith(f"_explainer/local/{ident}"))
        with self.assertRaises(ValueError):
            explainer.folder("local", "../evil")
        with self.assertRaises(ValueError):
            explainer.validate_seg_id("bad/id")
        with self.assertRaises(FileNotFoundError):
            explainer.media_file_path("local", ident, "../secret.txt")

    def test_silence_parsing_and_keep_ranges(self):
        stderr = (
            "[silencedetect @ 0x1] silence_start: 0.0\n"
            "[silencedetect @ 0x1] silence_end: 0.8 | silence_duration: 0.8\n"
            "[silencedetect @ 0x1] silence_start: 2.1\n"
            "[silencedetect @ 0x1] silence_end: 3.0 | silence_duration: 0.9\n"
        )
        intervals = explainer.parse_silence_intervals(stderr)
        self.assertEqual(intervals, [(0.0, 0.8), (2.1, 3.0)])
        keeps = explainer.compute_keep_ranges(4.5, intervals, pad=0.05, min_gap=0.40)
        self.assertEqual(len(keeps), 2)
        self.assertAlmostEqual(keeps[0][0], 0.75, places=2)
        self.assertAlmostEqual(keeps[0][1], 2.15, places=2)
        self.assertAlmostEqual(keeps[1][0], 2.95, places=2)
        self.assertAlmostEqual(keeps[1][1], 4.5, places=2)

    def test_render_four_info_card_templates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for idx, kind in enumerate(["metric", "bullets", "compare", "pitfalls"]):
                out_png = root / f"card_{idx}.png"
                explainer.render_info_card(
                    {
                        "id": f"s{idx}",
                        "cardKind": kind,
                        "cardTitle": f"测试信息卡 {kind}",
                        "cardMetric": "+5,200 ⭐",
                        "cardItems": ["适合快速验证原型", "支持本地部署与 API 切换", "需要注意显存占用"],
                        "callout": "GitHub 周榜",
                    },
                    out_png,
                )
                self.assertTrue(out_png.is_file())
                with Image.open(out_png) as im:
                    self.assertEqual(im.size, (1080, 1920))

    def test_full_compose_with_recording_broll_pip_and_tts_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident = str(uuid.uuid4())
            with mock.patch.object(config, "ROOT", root), mock.patch.object(explainer.C, "ROOT", root):
                # 1. 保存录制视频片段到 seg 1 与 seg 2
                av_bytes = self._make_av_clip(root / "src_rec.mp4", duration=1.4)
                rec_res = explainer.save_segment_recording("local", ident, "s1", av_bytes, "video/mp4")
                self.assertTrue(rec_res["hasVideo"])
                self.assertEqual(rec_res["asset"], "seg_s1_rec.mp4")

                explainer.save_segment_recording("local", ident, "s2", av_bytes, "video/mp4")

                # 2. 保存横屏截图 B-Roll 到 seg 2
                buf = io.BytesIO()
                Image.new("RGB", (1280, 720), (40, 90, 160)).save(buf, format="PNG")
                broll_res = explainer.save_segment_broll("local", ident, "s2", buf.getvalue(), "image/png")
                self.assertEqual(broll_res, {"asset": "seg_s2_broll.png", "kind": "image"})

                # 3. seg 3 使用 TTS 兜底 + metric 信息卡
                payload = {
                    "title": "GitHub 爆火的 AI 工具实测",
                    "coverTitle": "真能平替吗",
                    "coverSubtitle": "开源新项目实测",
                    "trimSilence": True,
                    "packaging": {"hardSubtitles": True, "subtitleStyle": "highlight", "bgmPreset": "none"},
                    "segments": [
                        {
                            "id": "s1",
                            "role": "hook",
                            "label": "3秒钩子",
                            "narration": "一夜涨了五千星的工具，真能用吗？",
                            "visualType": "talking_head",
                            "callout": "实测结论",
                            "cardKind": "metric",
                            "cardTitle": "热度信号",
                            "cardItems": ["开源免费"],
                        },
                        {
                            "id": "s2",
                            "role": "demo",
                            "label": "核心玩法",
                            "narration": "安装只要一行命令，界面干净直观。",
                            "visualType": "screen_demo",
                            "pipCamera": True,
                            "callout": "操作界面",
                            "cardKind": "bullets",
                            "cardTitle": "用法",
                            "cardItems": ["一行启动"],
                        },
                        {
                            "id": "s3",
                            "role": "pitfall",
                            "label": "局限避坑",
                            "narration": "但它目前不支持复杂多模态长文档。",
                            "visualType": "info_card",
                            "cardKind": "pitfalls",
                            "cardTitle": "实测避坑",
                            "cardItems": ["适合单人脚本", "不适合超长文档"],
                        },
                    ],
                }
                explainer.prepare_compose_request("local", ident, payload)

                class FakeVoice:
                    def __init__(self, _cfg):
                        pass

                    def say(self, _text, out_path, **_kwargs):
                        self._make(Path(out_path))

                    def _make(self, out_path: Path):
                        subprocess.run(
                            [
                                "ffmpeg", "-v", "error", "-y",
                                "-f", "lavfi", "-i", "sine=frequency=440:duration=1.1",
                                "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le",
                                str(out_path),
                            ],
                            check=True,
                            capture_output=True,
                        )

                with mock.patch("studio.tts.Voice", FakeVoice):
                    result = explainer.compose({"tts": {}}, "local", ident)

                self.assertEqual(result["segmentCount"], 3)
                work = explainer.folder("local", ident)
                self.assertTrue((work / "final.mp4").is_file())
                self.assertTrue((work / "cover.png").is_file())
                self.assertTrue((work / "cover_6_7.png").is_file())
                self.assertTrue((work / "subtitles.srt").is_file())
                # 回归断言：确认 talking_head + callout 不会因静态 PNG shortest=1 在首帧截断静止
                frame_count = self._count_video_frames(work / "final.mp4")
                self.assertGreaterEqual(frame_count, int(result["durationSec"] * 24))
                with Image.open(work / "cover_6_7.png") as cov:
                    self.assertEqual(cov.size, (1080, 1260))

                # 删除 s2 演示素材
                explainer.delete_segment_media("local", ident, "s2", "broll")
                self.assertFalse((work / "seg_s2_broll.png").exists())

    def test_recording_without_container_duration_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident = str(uuid.uuid4())
            av_bytes = self._make_av_clip(root / "clip.mp4", duration=1.2)
            real_probe = explainer._probe_streams
            call_count = 0

            def fake_probe(path: Path):
                nonlocal call_count
                call_count += 1
                has_v, has_a, dur = real_probe(path)
                # 模拟浏览器 MediaRecorder 上传的原始流无容器 duration 头（返回 0.0）
                if call_count == 1:
                    return has_v, has_a, 0.0
                return has_v, has_a, dur

            with (
                mock.patch.object(config, "ROOT", root),
                mock.patch.object(explainer.C, "ROOT", root),
                mock.patch.object(explainer, "_probe_streams", side_effect=fake_probe),
            ):
                res = explainer.save_segment_recording("local", ident, "hook", av_bytes, "video/mp4")
                self.assertTrue(res["hasVideo"])
                self.assertGreaterEqual(res["durationSec"], 1.0)

    def test_export_chatcut_pack(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident = str(uuid.uuid4())
            with mock.patch.object(config, "ROOT", root), mock.patch.object(explainer.C, "ROOT", root):
                av_bytes = self._make_av_clip(root / "src_rec.mp4", duration=1.5)
                explainer.save_segment_recording("local", ident, "s1", av_bytes, "video/mp4")
                explainer.save_segment_recording("local", ident, "s2", av_bytes, "video/mp4")

                buf = io.BytesIO()
                Image.new("RGB", (1280, 720), (40, 90, 160)).save(buf, format="PNG")
                explainer.save_segment_broll("local", ident, "s2", buf.getvalue(), "image/png")

                payload = {
                    "title": "ChatCut 路线A 测试",
                    "topic": "AI 剪辑联动实测",
                    "coverTitle": "真能一键剪",
                    "coverSubtitle": "ChatCut 联动",
                    "personalTake": "导出干净素材再精剪顺很多。",
                    "trimSilence": True,
                    "sourceUrls": [{"title": "ChatCut", "url": "https://chatcut.io/desktop", "platform": "官网"}],
                    "segments": [
                        {
                            "id": "s1",
                            "role": "hook",
                            "label": "3 秒钩子",
                            "narration": "直接导出干净口播素材，不用硬贴卡片。",
                            "visualType": "talking_head",
                            "callout": "路线 A",
                            "cardTitle": "效率对比",
                            "cardMetric": "5x",
                            "cardItems": ["干净 A-roll"],
                        },
                        {
                            "id": "s2",
                            "role": "demo",
                            "label": "核心玩法",
                            "narration": "画面和演示截图自动分轨放好。",
                            "visualType": "screen_demo",
                            "pipCamera": True,
                            "callout": "自动分轨",
                            "cardTitle": "工作流",
                            "cardItems": ["导入素材包", "粘贴提示词"],
                        },
                    ],
                }
                res = explainer.export_chatcut_pack("local", ident, payload)
                work = explainer.folder("local", ident)
                pack_dir = work / "chatcut_pack"

                self.assertEqual(res["zipAsset"], "chatcut_pack.zip")
                self.assertEqual(res["arollAsset"], "aroll_merged.mp4")
                self.assertEqual(res["recordedCount"], 2)
                self.assertGreater(res["totalDurationSec"], 2.0)
                self.assertIn("语音剪辑", res["prompt"])
                self.assertIn("MG 动画", res["prompt"])

                self.assertTrue((pack_dir / "clips" / "01_s1.mp4").is_file())
                self.assertTrue((pack_dir / "clips" / "02_s2.mp4").is_file())
                self.assertTrue((pack_dir / "broll" / "02_s2_broll.png").is_file())
                self.assertTrue((pack_dir / "aroll_merged.mp4").is_file())
                self.assertTrue((work / "aroll_merged.mp4").is_file())
                self.assertTrue((pack_dir / "subtitles.srt").is_file())
                self.assertTrue((pack_dir / "script.md").is_file())
                self.assertTrue((pack_dir / "chatcut_prompt.txt").is_file())
                self.assertTrue((pack_dir / "cover_6_7.png").is_file())
                self.assertTrue((pack_dir / "manifest.json").is_file())
                self.assertTrue((work / "chatcut_pack.zip").is_file())

                merged_frames = self._count_video_frames(work / "aroll_merged.mp4")
                self.assertGreaterEqual(merged_frames, int(res["totalDurationSec"] * 24))

                with zipfile.ZipFile(work / "chatcut_pack.zip", "r") as zf:
                    names = set(zf.namelist())
                    self.assertIn("clips/01_s1.mp4", names)
                    self.assertIn("broll/02_s2_broll.png", names)
                    self.assertIn("aroll_merged.mp4", names)
                    self.assertIn("chatcut_prompt.txt", names)
                    self.assertIn("script.md", names)
                    self.assertIn("subtitles.srt", names)
                    self.assertIn("manifest.json", names)

    def test_synthesize_segment_local_tts_and_web_route(self):
        self.assertEqual(explainer.STATIC_MEDIA_ASSETS.get("cover_16_9.png"), "image/png")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident = str(uuid.uuid4())
            ref_wav = root / "ref_clone.wav"
            self._make_wav(ref_wav, duration=1.5)
            calls: list[dict] = []

            class FakeVoice:
                def __init__(self, _cfg):
                    pass

                def say(self, text, out_path, **kwargs):
                    calls.append({"text": text, **kwargs})
                    subprocess.run(
                        [
                            "ffmpeg", "-v", "error", "-y",
                            "-f", "lavfi", "-i", "sine=frequency=440:duration=1.1",
                            "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le",
                            str(out_path),
                        ],
                        check=True,
                        capture_output=True,
                    )

            with (
                mock.patch.object(config, "ROOT", root),
                mock.patch.object(explainer.C, "ROOT", root),
                mock.patch.object(explainer.A, "ROOT", root, create=True),
                mock.patch("studio.tts.Voice", FakeVoice),
            ):
                work = explainer.folder("local", ident)
                work.mkdir(parents=True, exist_ok=True)
                # 先放置同名 mp4 录像，验证本地 TTS 会清理旧 mp4 避免混淆
                (work / "seg_s1_rec.mp4").write_bytes(b"stale")

                res_builtin = explainer.synthesize_segment_local_tts(
                    {"tts": {}},
                    "local",
                    ident,
                    "s1",
                    {"narration": "第一段使用内置音色配音。", "builtinVoice": "Serena"},
                )
                self.assertEqual(res_builtin["asset"], "seg_s1_rec.wav")
                self.assertFalse(res_builtin["hasVideo"])
                self.assertEqual(res_builtin["provider"], "local")
                self.assertGreaterEqual(res_builtin["durationSec"], 0.8)
                self.assertFalse((work / "seg_s1_rec.mp4").exists())
                self.assertTrue((work / "seg_s1_rec.wav").is_file())
                self.assertEqual(calls[-1]["voice"], "Serena")

                # 测试 clone 音色快照分支
                fake_snap = {
                    "mode": "clone",
                    "voice": "我的分身",
                    "emotion": "",
                    "ref_path": ref_wav,
                    "ref_text": "参考文本样句",
                }
                with mock.patch.object(explainer.A, "voice_snapshot", return_value=fake_snap):
                    res_clone = explainer.synthesize_segment_local_tts(
                        {"tts": {}},
                        "local",
                        ident,
                        "s2",
                        {"narration": "第二段使用本地克隆音色。", "voiceId": "a" * 32},
                    )
                self.assertEqual(res_clone["asset"], "seg_s2_rec.wav")
                self.assertEqual(calls[-1]["ref_audio"], ref_wav)
                self.assertEqual(calls[-1]["ref_text"], "参考文本样句")

                # 测试 Starlette Web 路由与忙状态 409
                with mock.patch.object(web_app, "load_config", return_value={"tts": {}}):
                    client = TestClient(web_app.create_app())
                    resp = client.post(
                        f"/api/explainer/local/{ident}/segments/s3/tts",
                        json={"narration": "通过 HTTP 接口触发本地配音。", "builtinVoice": "Vivian"},
                    )
                    self.assertEqual(resp.status_code, 200)
                    body = resp.json()
                    self.assertEqual(body["asset"], "seg_s3_rec.wav")
                    self.assertEqual(body["provider"], "local")

                    with mock.patch.object(web_app.manager(), "busy", return_value=True):
                        busy_resp = client.post(
                            f"/api/explainer/local/{ident}/segments/s3/tts",
                            json={"narration": "忙时拒绝"},
                        )
                        self.assertEqual(busy_resp.status_code, 409)

    def test_full_compose_and_export_pack_16_9_tutorial(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident = str(uuid.uuid4())
            with mock.patch.object(config, "ROOT", root), mock.patch.object(explainer.C, "ROOT", root):
                av_bytes = self._make_av_clip(root / "src_rec.mp4", duration=1.2)
                explainer.save_segment_recording("local", ident, "s1", av_bytes, "video/mp4")
                explainer.save_segment_recording("local", ident, "s2", av_bytes, "video/mp4")
                explainer.save_segment_recording("local", ident, "s5", av_bytes, "video/mp4")

                # 静音操作录屏（无音轨 mp4）给 s5
                screen_mp4 = root / "screen_silent.mp4"
                subprocess.run(
                    [
                        "ffmpeg", "-v", "error", "-y",
                        "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=1.8",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        str(screen_mp4),
                    ],
                    check=True,
                    capture_output=True,
                )
                explainer.save_segment_broll("local", ident, "s5", screen_mp4.read_bytes(), "video/mp4")

                # 概念图给 s6
                buf = io.BytesIO()
                Image.new("RGB", (1280, 720), (38, 96, 175)).save(buf, format="PNG")
                explainer.save_segment_broll("local", ident, "s6", buf.getvalue(), "image/png")

                chapters = [
                    {"id": "ch1", "badge": "步骤 1", "title": "原理图谱", "items": ["对比拆解"]},
                    {"id": "ch2", "badge": "步骤 2", "title": "实操演示", "items": ["录屏高亮"]},
                ]
                payload = {
                    "title": "秋芝风 16:9 深度教程实测",
                    "topic": "16:9 教程工作流",
                    "coverTitle": "三分钟搭好",
                    "coverSubtitle": "秋芝风教程引擎",
                    "aspectRatio": "16:9",
                    "themeAccent": "cyan",
                    "trimSilence": False,
                    "chapters": chapters,
                    "packaging": {"hardSubtitles": True, "subtitleStyle": "pill", "bgmPreset": "none"},
                    "segments": [
                        {
                            "id": "s1",
                            "role": "hook",
                            "label": "开场钩子",
                            "narration": "一条完整教程不需要逐帧手动画动效。",
                            "visualType": "talking_full",
                            "chapterId": "ch1",
                        },
                        {
                            "id": "s2",
                            "role": "value",
                            "label": "今日大纲",
                            "narration": "今天我们用两步把结构、录屏和音效全部串联起来。",
                            "visualType": "split_agenda",
                            "cardTitle": "今日收获",
                            "cardItems": ["知识图谱结构", "录屏变速对齐"],
                        },
                        {
                            "id": "s3",
                            "role": "value",
                            "label": "核心图谱",
                            "narration": "自动化图谱会把要点和连线依次弹入。",
                            "visualType": "knowledge_graph",
                            "chapterId": "ch1",
                            "graphLayout": "flow",
                            "graphNodes": [
                                {"title": "分段文案", "subtitle": "TTS 或直录", "badges": ["A1"]},
                                {"title": "动态原语", "subtitle": "1080p@30", "badges": ["V1"]},
                            ],
                        },
                        {
                            "id": "s4",
                            "role": "demo",
                            "label": "章节过场",
                            "narration": "进入第二步，实操演示环节。",
                            "visualType": "chapter_bumper",
                            "chapterId": "ch2",
                        },
                        {
                            "id": "s5",
                            "role": "demo",
                            "label": "操作录屏",
                            "narration": "上传静音录屏后系统会自动对齐语速并加上高亮框。",
                            "visualType": "screen_walkthrough",
                            "chapterId": "ch2",
                            "callout": "关键参数",
                            "calloutBox": {"x": 0.3, "y": 0.25, "w": 0.35, "h": 0.25, "label": "配置项"},
                        },
                        {
                            "id": "s6",
                            "role": "cta",
                            "label": "概念总结",
                            "narration": "最后保留左下角圆头像完成整条课程。",
                            "visualType": "concept_visual",
                            "chapterId": "ch2",
                            "callout": "总结图",
                        },
                    ],
                }

                class FakeVoice:
                    def __init__(self, _cfg):
                        pass

                    def say(self, _text, out_path, **_kwargs):
                        subprocess.run(
                            [
                                "ffmpeg", "-v", "error", "-y",
                                "-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
                                "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le",
                                str(out_path),
                            ],
                            check=True,
                            capture_output=True,
                        )

                explainer.prepare_compose_request("local", ident, payload)
                with mock.patch("studio.tts.Voice", FakeVoice):
                    comp_res = explainer.compose({"tts": {}}, "local", ident)

                self.assertEqual(comp_res["aspectRatio"], "16:9")
                self.assertEqual(comp_res["segmentCount"], 6)
                work = explainer.folder("local", ident)
                self.assertTrue((work / "final.mp4").is_file())
                self.assertTrue((work / "cover_16_9.png").is_file())
                self.assertTrue((work / "cover.png").is_file())
                with Image.open(work / "cover_16_9.png") as c169:
                    self.assertEqual(c169.size, (1920, 1080))

                probe = subprocess.run(
                    [
                        "ffprobe", "-v", "error",
                        "-select_streams", "v:0",
                        "-show_entries", "stream=width,height",
                        "-of", "csv=p=0",
                        str(work / "final.mp4"),
                    ],
                    check=True,
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(probe.stdout.strip(), "1920,1080")
                frame_count = self._count_video_frames(work / "final.mp4")
                self.assertGreaterEqual(frame_count, int(comp_res["durationSec"] * 24))

                # 验证 16:9 export_chatcut_pack 输出所有 6 轨资源
                pack_res = explainer.export_chatcut_pack("local", ident, payload)
                self.assertEqual(pack_res["aspectRatio"], "16:9")
                self.assertEqual(pack_res["canvasWidth"], 1920)
                self.assertEqual(pack_res["canvasHeight"], 1080)
                self.assertIsNotNone(pack_res["sfxPath"])
                self.assertTrue(Path(pack_res["sfxPath"]).is_file())
                self.assertIsNotNone(pack_res["cover16x9Path"])
                self.assertTrue(Path(pack_res["cover16x9Path"]).is_file())
                self.assertEqual(len(pack_res["chapters"]), 2)

                pack_dir = work / "chatcut_pack"
                self.assertTrue((pack_dir / "mg" / "02_s2.mp4").is_file())
                self.assertTrue((pack_dir / "mg" / "03_s3.mp4").is_file())
                self.assertTrue((pack_dir / "mg" / "04_s4.mp4").is_file())
                self.assertTrue((pack_dir / "mg" / "06_s6.mp4").is_file())
                self.assertTrue((pack_dir / "broll_fit" / "05_s5_screen.mp4").is_file())
                self.assertTrue((pack_dir / "overlays" / "nav_ch1.png").is_file())
                self.assertTrue((pack_dir / "overlays" / "nav_ch2.png").is_file())
                self.assertTrue((pack_dir / "overlays" / "callout_05_s5.png").is_file())
                self.assertTrue((pack_dir / "sfx" / "sfx_track.wav").is_file())
                self.assertTrue((pack_dir / "cover_16_9.png").is_file())

                clips_by_id = {c["segId"]: c for c in pack_res["clips"]}
                self.assertEqual(clips_by_id["s3"]["chapterId"], "ch1")
                self.assertIsNotNone(clips_by_id["s3"]["mgAssetPath"])
                self.assertIsNotNone(clips_by_id["s3"]["navOverlayPath"])
                self.assertIsNotNone(clips_by_id["s5"]["screenFitPath"])
                self.assertIsNotNone(clips_by_id["s5"]["calloutOverlayPath"])
                self.assertIsNotNone(clips_by_id["s5"]["navOverlayPath"])
                self.assertIsNone(clips_by_id["s1"]["mgAssetPath"])
                self.assertIsNone(clips_by_id["s1"]["navOverlayPath"])

                with zipfile.ZipFile(work / "chatcut_pack.zip", "r") as zf:
                    names = set(zf.namelist())
                    self.assertIn("mg/03_s3.mp4", names)
                    self.assertIn("broll_fit/05_s5_screen.mp4", names)
                    self.assertIn("overlays/nav_ch1.png", names)
                    self.assertIn("overlays/callout_05_s5.png", names)
                    self.assertIn("sfx/sfx_track.wav", names)
                    self.assertIn("cover_16_9.png", names)

    def test_16_9_export_pack_generates_mg_fallback_for_audio_only_talking_and_unuploaded_screen(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident = str(uuid.uuid4())
            with mock.patch.object(config, "ROOT", root), mock.patch.object(explainer.C, "ROOT", root):
                work = explainer.folder("local", ident)
                work.mkdir(parents=True, exist_ok=True)
                self._make_wav(work / "seg_hook_rec.wav", duration=1.2)
                self._make_wav(work / "seg_walk_rec.wav", duration=1.2)

                payload = {
                    "title": "纯配音与待录屏导出验证",
                    "topic": "16:9 防黑屏校验",
                    "aspectRatio": "16:9",
                    "themeAccent": "lime",
                    "trimSilence": False,
                    "chapters": [{"id": "ch1", "badge": "步骤 1", "title": "原理与演示"}],
                    "segments": [
                        {
                            "id": "hook",
                            "role": "hook",
                            "chapterId": "ch1",
                            "label": "开篇钩子",
                            "narration": "纯配音状态下开场也不能黑屏。",
                            "visualType": "talking_full",
                            "cardTitle": "开篇观点",
                        },
                        {
                            "id": "walk",
                            "role": "demo",
                            "chapterId": "ch1",
                            "label": "实操演示",
                            "narration": "未上传录屏时应渲染操作指引卡占位。",
                            "visualType": "screen_walkthrough",
                            "screenTask": "打开面板点击运行导出",
                            "cardTitle": "录屏指引",
                        },
                    ],
                }
                res = explainer.export_chatcut_pack("local", ident, payload)
                by_id = {c["segId"]: c for c in res["clips"]}
                self.assertIsNotNone(by_id["hook"]["mgAssetPath"])
                self.assertTrue(Path(by_id["hook"]["mgAssetPath"]).is_file())
                self.assertIsNotNone(by_id["walk"]["mgAssetPath"])
                self.assertTrue(Path(by_id["walk"]["mgAssetPath"]).is_file())
                self.assertIsNone(by_id["walk"]["calloutOverlayPath"])

    def test_avatar_portrait_and_segment_avatar_video_routes(self):
        self.assertEqual(explainer.STATIC_MEDIA_ASSETS.get("avatar_portrait.png"), "image/png")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident = str(uuid.uuid4())
            char_id = "b" * 32
            with (
                mock.patch.object(config, "ROOT", root),
                mock.patch.object(explainer.C, "ROOT", root),
            ):
                # 准备角色库定妆照
                c_dir = explainer.C.folder("local", char_id)
                c_dir.mkdir(parents=True, exist_ok=True)
                (c_dir / "profile.json").write_text(json.dumps({"name": "主理人", "look": "主播"}), encoding="utf-8")
                buf = io.BytesIO()
                Image.new("RGB", (2400, 1350), (42, 88, 160)).save(buf, format="PNG")
                (c_dir / "portrait.png").write_bytes(buf.getvalue())

                client = TestClient(web_app.create_app())

                # 1) 直接上传分身照（超 2048px 会等比缩放）
                r_put = client.put(
                    f"/api/explainer/local/{ident}/avatar-portrait",
                    content=buf.getvalue(),
                    headers={"content-type": "image/png"},
                )
                self.assertEqual(r_put.status_code, 200)
                self.assertEqual(r_put.json()["width"], 2048)

                # 2) 从角色库套用
                r_char = client.post(
                    f"/api/explainer/local/{ident}/avatar-portrait/character",
                    json={"characterId": char_id},
                )
                self.assertEqual(r_char.status_code, 200)
                self.assertEqual(r_char.json()["characterId"], char_id)

                # 3) 读取静态媒体 avatar_portrait.png
                r_media = client.get(f"/api/explainer/local/{ident}/media/avatar_portrait.png")
                self.assertEqual(r_media.status_code, 200)

                # 4) 保存数字分身视频并验证保留原有 seg_hook_rec.wav
                work = explainer.folder("local", ident)
                self._make_wav(work / "seg_hook_rec.wav", duration=1.3)
                av_bytes = self._make_av_clip(root / "avatar_out.mp4", duration=1.3)
                r_vid = client.put(
                    f"/api/explainer/local/{ident}/segments/hook/avatar-video",
                    content=av_bytes,
                    headers={"content-type": "video/mp4"},
                )
                self.assertEqual(r_vid.status_code, 200)
                v_body = r_vid.json()
                self.assertEqual(v_body["asset"], "seg_hook_rec.mp4")
                self.assertTrue(v_body["hasVideo"])
                self.assertTrue((work / "seg_hook_rec.wav").is_file())
                self.assertTrue((work / "seg_hook_rec.mp4").is_file())

                # 5) 导出 ChatCut 素材包优先识别为 video（可用于 V1/V4）
                pack = explainer.export_chatcut_pack(
                    "local",
                    ident,
                    {
                        "title": "数字分身口播测试",
                        "topic": "AI 数字人",
                        "aspectRatio": "16:9",
                        "trimSilence": False,
                        "segments": [
                            {
                                "id": "hook",
                                "role": "hook",
                                "label": "开篇",
                                "narration": "数字分身口播同步完成。",
                                "visualType": "talking_full",
                            }
                        ],
                    },
                )
                self.assertEqual(pack["clips"][0]["kind"], "video")

                # 6) 忙态 409 与删除头像
                with mock.patch.object(web_app.manager(), "busy", return_value=True):
                    r_busy = client.delete(f"/api/explainer/local/{ident}/avatar-portrait")
                    self.assertEqual(r_busy.status_code, 409)

                r_del = client.delete(f"/api/explainer/local/{ident}/avatar-portrait")
                self.assertEqual(r_del.status_code, 200)
                self.assertFalse((work / "avatar_portrait.png").is_file())

    def test_musetalk_mlx_shapes_and_avatar_local_helpers(self):
        import mlx.core as mx
        import numpy as np

        from studio import avatar_local
        from studio.musetalk_mlx.models.unet import UNet2DConditionModel
        from studio.musetalk_mlx.models.vae import AutoencoderKL
        from studio.musetalk_mlx.whisper.audio2feature import apply_pe, get_whisper_chunk
        from studio.musetalk_mlx.whisper.log_mel import log_mel_spectrogram
        from studio.musetalk_mlx.whisper.whisper_encoder import WhisperEncoder

        mel = log_mel_spectrogram(mx.zeros((16000,), dtype=mx.float32))
        self.assertEqual(mel.shape, (1, 80, 3000))
        enc = WhisperEncoder()
        stacked = enc(mel)
        self.assertEqual(stacked.shape, (1, 1500, 5, 384))
        chunks = get_whisper_chunk(stacked, 16000, fps=25)
        self.assertEqual(chunks.shape, (25, 50, 384))
        self.assertEqual(get_whisper_chunk(stacked, 30 * 16000, fps=avatar_local.BASE_VIDEO_FPS).shape[0], 750)
        self.assertEqual(apply_pe(chunks[:2]).shape, (2, 50, 384))

        # Mask & pingpong & seamless blend
        mask = avatar_local.build_oval_lower_mask(256, 200)
        self.assertEqual(mask.shape, (256, 200))
        self.assertEqual(float(mask[:120, :].max()), 0.0)
        self.assertGreater(float(mask[180, 100]), 0.5)
        self.assertLess(float(mask[180, 5]), 0.05)
        self.assertLess(float(mask[248, 15]), 0.05)
        self.assertEqual(avatar_local.pingpong_indices(1), [0])
        self.assertEqual(avatar_local.pingpong_indices(4), [0, 1, 2, 3, 2, 1])

        frame = np.full((360, 480, 3), 80, dtype=np.uint8)
        gen = np.full((256, 256, 3), 80, dtype=np.uint8)
        gen[160:220, 80:176] = 210
        cache: dict[tuple[int, int], np.ndarray] = {}
        blended = avatar_local.paste_face_seamless(frame, gen, (140, 60, 340, 300), cache)
        self.assertEqual(blended.shape, frame.shape)
        self.assertGreater(int(blended[220, 240, 0]), 120)
        self.assertEqual(int(blended[90, 240, 0]), 80)

        # Landmark-anchored mask + out-of-bounds bottom box (y2 > h) with Laplacian & LAB blend
        lm_mask = avatar_local.build_landmark_mouth_mask(300, 220, (0.50, 0.56, 0.48, 0.74, 0.36))
        self.assertEqual(lm_mask.shape, (300, 220))
        self.assertEqual(float(lm_mask[:160, :].max()), 0.0)
        self.assertLess(float(lm_mask[220, 5]), 0.05)
        self.assertGreater(float(lm_mask[222, 105]), 0.6)
        blended_oob = avatar_local.paste_face_seamless(
            frame,
            gen,
            (140, 180, 340, 420),
            cache,
            lm=np.array([240.0, 315.0, 200.0, 345.0, 280.0, 345.0], dtype=np.float32),
        )
        self.assertEqual(blended_oob.shape, frame.shape)
        self.assertEqual(int(blended_oob[100, 240, 0]), 80)
        self.assertGreater(int(blended_oob[340, 240, 0]), 120)

        self.assertTrue(hasattr(AutoencoderKL, "encode"))
        self.assertTrue(hasattr(UNet2DConditionModel, "__call__"))

    def test_musetalk_crop_keeps_mask_center_aligned_even_near_frame_edge(self):
        import numpy as np

        from studio import avatar_local

        detector = mock.Mock()
        # 检测框下沿超出画面时仍保留对称裁切，避免嘴和下巴在模型输入中被挤压。
        detector.detect.return_value = (None, np.array([
            [80, 70, 120, 158, 115, 120, 185, 120, 150, 156, 123, 185, 177, 185, 0.99]
        ]))
        frame = np.zeros((220, 320, 3), dtype=np.uint8)
        box, _ = avatar_local.detect_face_features(frame, "", detector=detector)
        self.assertEqual((box[0], box[2]), (80, 200))
        self.assertAlmostEqual((box[1] + box[3]) / 2, 120 + 0.65 * (156 - 120))
        self.assertEqual(box[3], 228)

    def test_musetalk_uses_up_to_60s_of_base_before_reversing(self):
        from contextlib import ExitStack

        from studio import avatar_local

        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(config, "ROOT", Path(tmp)),
            mock.patch.object(avatar_local, "validate_face_in_video", return_value=True),
        ):
            for seconds in (30, 31, 60, 61):
                with self.subTest(seconds=seconds):
                    kept = min(seconds, 60)
                    count = kept * 25
                    ident = str(uuid.uuid4())
                    src = Path(tmp) / f"input-{seconds}.mp4"
                    # 24fps 转 25fps。保留段的最后十秒为白色，超长部分恢复为黑色。
                    subprocess.run([
                        "ffmpeg", "-v", "error", "-f", "lavfi",
                        "-i", f"color=black:s=160x90:r=24:d={seconds}",
                        "-vf", f"drawbox=color=white:t=fill:enable='gte(t,{kept - 10})*lt(t,{kept})'",
                        "-c:v", "libx264", str(src),
                    ], check=True, capture_output=True)
                    info = explainer.save_avatar_base_video("local", ident, src.read_bytes(), "video/mp4")
                    base = explainer.folder("local", ident) / info["asset"]
                    self.assertEqual(info["durationSec"], kept)
                    self.assertEqual(self._count_video_frames(base), count)
                    frames = avatar_local._read_video_frames(base)
                    self.assertEqual(len(frames), count)
                    self.assertLess(frames[count - 251].mean(), 10)
                    self.assertGreater(frames[count - 250].mean(), 245)
                    self.assertGreater(frames[-1].mean(), 245)
                    cycle = avatar_local.pingpong_indices(len(frames))
                    self.assertEqual(cycle[:count], list(range(count)))
                    self.assertEqual(cycle[count], count - 2)
                    with ExitStack() as stack:
                        # 首次建缓存需反复从头解码。热缓存命中时短配音只需逐帧读取前缀。
                        stream = avatar_local._open_video_frames(base, count, stack)
                        self.assertNotIsInstance(stream, list)
                        for _ in range(2):
                            self.assertTrue(all((a == b).all() for a, b in zip(stream, frames, strict=True)))
                        self.assertTrue((stream[0] == frames[0]).all())
                        loop = avatar_local._open_video_frames(base, count + 1, stack)
                        self.assertEqual(len(loop), count)
                        self.assertTrue((loop[cycle[count]] == frames[count - 2]).all())

    def test_local_avatar_status_base_video_default_reuse_and_generation(self):
        self.assertEqual(explainer.STATIC_MEDIA_ASSETS.get("avatar_base.mp4"), "video/mp4")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ident1 = str(uuid.uuid4())
            ident2 = str(uuid.uuid4())
            with (
                mock.patch.object(config, "ROOT", root),
                mock.patch.object(explainer.C, "ROOT", root),
            ):
                client = TestClient(web_app.create_app())

                # 1) 本地状态探测
                latentsync_status = {
                    "available": False, "cached": False,
                    "modelRepo": "mlpupil/latentsync-1.6-mlx", "reason": "未安装本地 LatentSync",
                }
                with (
                    mock.patch.object(
                        explainer.avatar_local,
                        "local_avatar_status",
                        return_value={"available": True, "cached": False, "modelRepo": "mlx-community/MuseTalk-1.5-fp16", "reason": None},
                    ),
                    mock.patch.object(explainer.latentsync_local, "status", return_value=latentsync_status),
                ):
                    st = client.get("/api/explainer/local/avatar/local-status")
                    self.assertEqual(st.status_code, 200)
                    self.assertTrue(st.json()["available"])
                    self.assertEqual(st.json()["latentsync"], latentsync_status)
                    self.assertFalse(st.json()["hasDefaultBaseVideo"])

                # 2) 上传动态底片并同时保存全局默认（自动提取首帧人像照）
                av_bytes = self._make_av_clip(root / "base_src.mp4", duration=1.4)
                with mock.patch.object(explainer.avatar_local, "validate_face_in_video", return_value=True):
                    r_base = client.put(
                        f"/api/explainer/local/{ident1}/avatar-base-video?saveDefault=1",
                        content=av_bytes,
                        headers={"content-type": "video/mp4"},
                    )
                self.assertEqual(r_base.status_code, 200)
                base_json = r_base.json()
                self.assertEqual(base_json["asset"], "avatar_base.mp4")
                self.assertEqual(base_json["portraitAsset"], "avatar_portrait.png")
                self.assertTrue(base_json["hasDefaultBaseVideo"])

                work1 = explainer.folder("local", ident1)
                self.assertTrue((work1 / "avatar_base.mp4").is_file())
                self.assertTrue((work1 / "avatar_portrait.png").is_file())

                # 超限时不替换已有底片。用小上限模拟超限请求，避免分配大块测试数据。
                self.assertEqual(explainer.MAX_AVATAR_BASE_VIDEO_BYTES, 128 * 1024 * 1024)
                before = (work1 / "avatar_base.mp4").read_bytes()
                with mock.patch.object(explainer, "MAX_AVATAR_BASE_VIDEO_BYTES", 8):
                    rejected = client.put(
                        f"/api/explainer/local/{ident1}/avatar-base-video?saveDefault=1",
                        content=b"123456789", headers={"content-type": "video/mp4"},
                    )
                self.assertEqual(rejected.status_code, 413)
                self.assertEqual((work1 / "avatar_base.mp4").read_bytes(), before)

                # 3) 新项目一键套用全局默认分身
                r_apply = client.post(f"/api/explainer/local/{ident2}/avatar/apply-default")
                self.assertEqual(r_apply.status_code, 200)
                self.assertEqual(r_apply.json()["baseVideoAsset"], "avatar_base.mp4")
                self.assertEqual(r_apply.json()["portraitAsset"], "avatar_portrait.png")
                work2 = explainer.folder("local", ident2)
                self.assertTrue((work2 / "avatar_base.mp4").is_file())
                self.assertTrue((work2 / "avatar_portrait.png").is_file())

                # 4) 调用本地数字分身生成接口，优先使用 avatar_base.mp4 且保留 .wav
                self._make_wav(work2 / "seg_hook_rec.wav", duration=1.2)
                def _fake_gen(source_path, audio_wav, out_mp4, **_kwargs):
                    self.assertEqual(Path(source_path).name, "avatar_base.mp4")
                    Path(out_mp4).write_bytes(av_bytes)
                    return {"asset": Path(out_mp4).name, "hasVideo": True, "durationSec": 1.4, "sourceKind": "video"}

                with mock.patch.object(explainer.avatar_local, "generate_local_avatar_video", side_effect=_fake_gen):
                    r_gen = client.post(f"/api/explainer/local/{ident2}/segments/hook/local-avatar")
                self.assertEqual(r_gen.status_code, 200)
                self.assertEqual(r_gen.json()["asset"], "seg_hook_rec.mp4")
                self.assertTrue((work2 / "seg_hook_rec.wav").is_file())

                # 5) 无人脸底片视频拒绝保存
                with mock.patch.object(explainer.avatar_local, "validate_face_in_video", return_value=False):
                    r_noface = client.put(
                        f"/api/explainer/local/{ident2}/avatar-base-video",
                        content=av_bytes,
                        headers={"content-type": "video/mp4"},
                    )
                self.assertEqual(r_noface.status_code, 400)
                self.assertIn("正脸", r_noface.json()["error"])

                # 6) 删除底片视频
                r_del = client.delete(f"/api/explainer/local/{ident2}/avatar-base-video")
                self.assertEqual(r_del.status_code, 200)
                self.assertFalse((work2 / "avatar_base.mp4").is_file())


if __name__ == "__main__":
    unittest.main()

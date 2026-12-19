import json
import shutil
import subprocess
import tempfile
import unittest
import uuid
import zipfile
from io import BytesIO
from pathlib import Path
from unittest import mock
from urllib.parse import quote

import numpy as np
import soundfile as sf
from PIL import Image
from starlette.testclient import TestClient

from studio import config, explainer, flow_layout, flow_quality, flow_reference, flow_studio
from studio.web import app as web_app


def _make_speech_wav(
    path: Path,
    intervals: list[tuple[float, float]],
    total_dur: float,
    *,
    freq: float = 440.0,
    amp: float = 0.25,
    sr: int = 24000,
) -> Path:
    n = int(round(total_dur * sr))
    buf = np.zeros(n, dtype=np.float32)
    t = np.arange(n, dtype=np.float64) / sr
    fade = max(1, int(round(0.005 * sr)))
    for s, e in intervals:
        i0 = max(0, int(round(s * sr)))
        i1 = min(n, int(round(e * sr)))
        if i1 <= i0:
            continue
        seg = (amp * np.sin(2.0 * np.pi * freq * t[i0:i1])).astype(np.float32)
        if len(seg) > fade * 2:
            ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
            seg[:fade] *= ramp
            seg[-fade:] *= ramp[::-1]
        buf[i0:i1] = seg
    sf.write(path, buf, sr, subtype="PCM_16")
    return path


def _make_flow_mp4(
    path: Path,
    wav_path: Path | None,
    total_dur: float,
    *,
    color: str = "0x1848dc",
    width: int = 640,
    height: int = 360,
) -> Path:
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", f"color=c={color}:s={width}x{height}:r=30:d={total_dur:.3f}",
    ]
    if wav_path is not None:
        cmd += ["-i", str(wav_path), "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-ar", "48000", "-ac", "2"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-shortest", str(path)]
    subprocess.run(cmd, check=True, capture_output=True)
    return path


def _extract_frame(mp4: Path, t_sec: float) -> Image.Image:
    raw = subprocess.check_output([
        "ffmpeg", "-v", "error", "-ss", f"{t_sec:.3f}", "-i", str(mp4),
        "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-",
    ])
    return Image.open(BytesIO(raw)).convert("RGB")


def _fft_band_energy(mp4: Path, target_hz: float, band_hz: float = 40.0) -> float:
    raw = subprocess.check_output([
        "ffmpeg", "-v", "error", "-i", str(mp4),
        "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1",
    ])
    pcm = np.frombuffer(raw, dtype="<f4")
    if not pcm.size:
        return 0.0
    spec = np.abs(np.fft.rfft(pcm))
    freqs = np.fft.rfftfreq(len(pcm), d=1.0 / 16000.0)
    mask = (freqs >= target_hz - band_hz) & (freqs <= target_hz + band_hz)
    return float(np.sqrt(np.mean(spec[mask] ** 2))) if np.any(mask) else 0.0


class PlanFlowLayoutTest(unittest.TestCase):
    def test_native_english_captions_break_at_words_and_respect_original_time(self):
        words = "Can this tiny engine build a working scene before the timer stops?"
        captions = flow_studio.explainer_speech.native_captions([(1, 4, words)])
        self.assertGreater(len(captions), 1)
        self.assertEqual(" ".join(text for _, _, text in captions), words)
        self.assertEqual(captions[0][0], 1)
        self.assertAlmostEqual(captions[-1][1], 4)

    def test_count_only_visible_mixed_modes_after_frame_quantization(self):
        modes = ["presenter", "demo", "split", "left", "pip", "right"]
        plan, visible = flow_studio._timed_presenter([
            dict(mode=mode, startSec=i / 4, endSec=(i + 1) / 4) for i, mode in enumerate(modes)
        ], 45)
        self.assertEqual([s["mode"] for s in plan], modes)
        self.assertEqual(list(visible), [True] * 8 + [False] * 7 + [True] * 7 + [False] * 8 +
                         [True] * 8 + [False] * 7)

    def _assert_seamless(self, plan: list[dict], duration: float) -> None:
        self.assertTrue(plan)
        self.assertAlmostEqual(plan[0]["startSec"], 0.0, places=5)
        self.assertAlmostEqual(plan[-1]["endSec"], duration, places=5)
        for idx, step in enumerate(plan):
            self.assertIn(step["mode"], ("presenter", "left", "right", "demo", "pip", "split"))
            self.assertGreater(step["endSec"], step["startSec"])
            if idx > 0:
                self.assertAlmostEqual(step["startSec"], plan[idx - 1]["endSec"], places=5)
                self.assertNotEqual(step["mode"], plan[idx - 1]["mode"])

    def test_explicit_modes_and_graceful_fallback(self):
        cues = [{"startSec": 0.0, "endSec": 1.5, "tone": "explain", "text": "讲解内容"}]
        for mode in ("presenter", "left", "right", "demo", "split", "pip"):
            seg = {"flowLayout": mode, "brollAsset": "seg_a_broll.png"}
            plan = flow_studio.plan_flow_layout(seg, cues, 3.0, 0)
            self._assert_seamless(plan, 3.0)
            self.assertEqual([s["mode"] for s in plan], [mode])

        # 无 B-roll 且无卡片数据时，left / right 优雅降级为 presenter
        for mode in ("left", "right", "pip", "split"):
            plan = flow_studio.plan_flow_layout({"flowLayout": mode}, cues, 2.5, 0)
            self._assert_seamless(plan, 2.5)
            self.assertEqual([s["mode"] for s in plan], ["presenter"])

        # 无 B-roll 但有卡片数据时保留 left / right
        plan_card = flow_studio.plan_flow_layout(
            {"flowLayout": "right", "cardTitle": "核心结论", "cardItems": ["更稳"]},
            cues,
            2.5,
            0,
        )
        self._assert_seamless(plan_card, 2.5)
        self.assertEqual([s["mode"] for s in plan_card], ["right"])

        # demo 模式无 Flow 镜头时允许纯演示（降级信息卡）
        plan_pure_demo = flow_studio.plan_flow_layout({"flowLayout": "demo", "flowClips": []}, cues, 2.0, 0)
        self._assert_seamless(plan_pure_demo, 2.0)
        self.assertEqual([s["mode"] for s in plan_pure_demo], ["demo"])

    def test_auto_mode_switches_and_preserves_legacy_cards(self):
        cues = [
            {"startSec": 0.0, "endSec": 1.0, "tone": "question", "text": "怎么做？"},
            {"startSec": 1.2, "endSec": 2.2, "tone": "action", "text": "点击运行"},
            {"startSec": 3.2, "endSec": 4.2, "tone": "reaction", "text": "马上出结果"},
            {"startSec": 4.5, "endSec": 5.3, "tone": "emphasis", "text": "非常稳定"},
            {"startSec": 5.5, "endSec": 6.4, "tone": "closing", "text": "下期继续"},
        ]
        # 纯口播无演示素材 -> 全段 presenter
        plan_talk = flow_studio.plan_flow_layout(
            {"flowLayout": "auto", "visualType": "talking_full"}, cues, 6.6, 0,
        )
        self._assert_seamless(plan_talk, 6.6)
        self.assertEqual([s["mode"] for s in plan_talk], ["presenter"])

        # 有 B-roll 时不再根据奇偶交替卡片。reaction+emphasis 合并，action 含句后停顿全屏 demo。
        seg_demo = {"flowLayout": "auto", "visualType": "screen_walkthrough", "brollAsset": "seg_a_broll.png"}
        plan_even = flow_studio.plan_flow_layout(seg_demo, cues, 6.6, 0)
        self._assert_seamless(plan_even, 6.6)
        self.assertEqual([s["mode"] for s in plan_even], ["presenter", "demo", "split", "presenter"])
        # action(1.2..2.2) + 句后看结果停顿(2.2..3.2) 一并保持 demo 全屏
        self.assertAlmostEqual(plan_even[1]["startSec"], 1.2, places=3)
        self.assertAlmostEqual(plan_even[1]["endSec"], 3.2, places=3)

        plan_odd = flow_studio.plan_flow_layout(seg_demo, cues, 6.6, 1)
        self._assert_seamless(plan_odd, 6.6)
        self.assertEqual(plan_even, plan_odd)
        card = {"flowLayout": "auto", "visualType": "concept_visual", "cardTitle": "说明"}
        for i, side in enumerate(("right", "left")):
            self.assertEqual(flow_studio.plan_flow_layout(card, cues[2:3], 2, i)[0]["mode"], side)

        # concept_visual + reaction + B-roll 切 demo 全屏
        plan_concept = flow_studio.plan_flow_layout(
            {"flowLayout": "auto", "visualType": "concept_visual", "brollAsset": "seg_c_broll.png"},
            [
                {"startSec": 0.0, "endSec": 1.0, "tone": "explain", "text": "看这张图"},
                {"startSec": 1.2, "endSec": 2.4, "tone": "reaction", "text": "对比很明显"},
            ],
            2.8,
            0,
        )
        self._assert_seamless(plan_concept, 2.8)
        self.assertEqual([s["mode"] for s in plan_concept], ["split", "demo"])

    def test_auto_checks_motion_and_corner_safety_on_later_frames(self):
        samples = np.zeros((3, 180, 320, 3), dtype=np.uint8)
        self.assertEqual(flow_layout._measure(samples).corner, "bottom-right")
        samples[1, 105:110, 280:300] = 255
        result = flow_layout._measure(samples)
        self.assertEqual(result.corner, "bottom-left")
        pip = flow_layout.choose_layout("auto", "Did you notice the switch?", result, tone="question")
        self.assertEqual(pip["mode"], "pip")
        self.assertFalse(pip["reserved"])
        self.assertLess(pip["badgeX"], 320)
        self.assertLessEqual(pip["badgeY"] + 62, flow_layout.SAFE_BOTTOM)
        samples[2, 175:, :, :] = 255  # 演示底部有信息，不可铺在字幕背后
        self.assertTrue(flow_layout.choose_layout("pip", "", flow_layout._measure(samples))["reserved"])
        samples[1, :, ::2, :] = 255
        dense = flow_layout._measure(samples)
        self.assertTrue(dense.dense)
        self.assertEqual(flow_layout.choose_layout("auto", "Watch this", dense)["mode"], "demo")
        self.assertEqual(flow_layout.choose_layout("auto", "Can you see the difference?", result)["mode"], "split")
        self.assertEqual(flow_layout.choose_layout("auto", "点击左侧图标", result)["mode"], "demo")
        self.assertEqual(flow_layout.choose_layout("auto", "What would you do?", result)["mode"], "presenter")


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
class FlowStudioEngineTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch.object(config, "ROOT", root))
        self.ident = str(uuid.uuid4())
        self.work = explainer.folder("local", self.ident)
        self.work.mkdir(parents=True)
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.client = TestClient(web_app.create_app())

    def _put_shot(self, seg_id: str, shot_id: str, data: bytes, timing: dict | str, content_type: str = "video/mp4"):
        q = timing if isinstance(timing, str) else json.dumps(timing, separators=(",", ":"))
        url = f"/api/explainer/local/{self.ident}/segments/{seg_id}/flow-shots/{shot_id}?timing={quote(q)}"
        return self.client.put(url, content=data, headers={"content-type": content_type})

    def test_long_form_upload_checks_local_reference_before_replacing_old_shot(self):
        old = self.work / "seg_intro_flow_s1.mp4"
        old.write_bytes(b"old")
        wav = _make_speech_wav(self.tmp / "in.wav", [(0, 1)], 1)
        raw = _make_flow_mp4(self.tmp / "in.mp4", wav, 1).read_bytes()
        timing = dict(longForm=True, targetDurationSec=1, cues=[dict(startSec=0, endSec=1)])
        self.assertTrue(flow_studio.parse_flow_timing(json.dumps(timing))["longForm"])
        with self.assertRaisesRegex(ValueError, "longForm"):
            flow_studio.parse_flow_timing({**timing, "longForm": "false"})
        with mock.patch.object(flow_reference, "approved_frame", return_value=np.zeros((180, 320, 3), np.uint8)):
            response = self._put_shot("intro", "s1", raw, timing)
            self.assertEqual(response.status_code, 400)
            self.assertIn("首帧", response.text)
            self.assertEqual(old.read_bytes(), b"old")
        with mock.patch.object(flow_reference, "approved_frame", side_effect=AssertionError):
            flow_studio.save_segment_flow_shot(self.work, "intro", "s1", raw, "video/mp4", timing, local=False)
            self.assertEqual(self._put_shot("intro", "s1", raw, {**timing, "longForm": False}).status_code, 200)

    def test_long_form_does_not_trim_away_first_frame_when_aligning_speech(self):
        wav = _make_speech_wav(self.tmp / "in.wav", [(.3, 1.2)], 1.5)
        raw = self.tmp / "in.mp4"
        out = self.tmp / "out.mp4"
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30:d=1.5",
            "-i", str(wav), "-vf", "drawbox=0:0:iw:ih:red:t=fill:enable='eq(n,0)'",
            "-c:v", "libx264", "-c:a", "aac", str(raw),
        ], check=True)
        timing = dict(targetDurationSec=1, cues=[dict(startSec=0, endSec=.9)])
        audit = mock.Mock()
        flow_studio._render_aligned_flow_clip(raw, timing, 30, out, audit=audit, opening=True)
        self.assertEqual(audit.add.call_args.kwargs["pieces"][0][0], 0)
        self.assertGreater(_extract_frame(out, 0).getpixel((500, 500))[0], 190)
        self.assertGreater(_extract_frame(out, .1).getpixel((500, 500))[2], 190)

    def test_long_form_keeps_old_preview_and_aligns_native_24fps_to_rendered_timeline(self):
        old = self.work / "chatcut_pack" / "flow_studio.mp4"
        old.parent.mkdir()
        old.write_bytes(b"old")
        self.enterContext(mock.patch.object(flow_reference, "approved_frame", return_value=None))
        duration = 25 / 24
        for seg_id in ("h", "d"):
            _make_speech_wav(self.work / f"seg_{seg_id}_rec.wav", [(0, .8)], duration, sr=48000)
        host = self.work / "seg_h_flow_s1.mp4"
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=1.25",
            "-an", "-c:v", "libx264", str(host),
        ], check=True)
        _make_flow_mp4(self.work / "seg_d_broll.mp4", None, 1.25)
        common = dict(narration="Watch the test?", speechCues=[dict(text="Watch the test?", startSec=0, endSec=.8)])
        intro = dict(**common, id="h", flowLayout="auto", visualType="concept_visual", cardTitle="有资料卡但无演示轨",
                     flowClips=[dict(shotId="s1", beatStart=0, beatEnd=0, asset=host.name)])
        demo = dict(**common, id="d", flowLayout="demo", flowClips=[])
        payload = dict(aspectRatio="16:9", presentationStyle="guided", flowStudio=True, longForm=True,
                       preserveMix=True, segments=[demo, intro])
        with self.assertRaisesRegex(ValueError, "全屏出镜"):
            explainer.export_chatcut_pack("local", self.ident, payload)
        payload["segments"] = [intro, demo]
        self.enterContext(mock.patch.object(flow_quality, "_face_box", return_value=(slice(None), slice(None))))
        with self.assertRaisesRegex(ValueError, "180 秒"):
            explainer.export_chatcut_pack("local", self.ident, payload)
        self.assertEqual(old.read_bytes(), b"old")
        # 缩短测试时钟，真实走完解码、混音、视频帧检查与打包。
        with mock.patch.object(flow_quality, "MIN_FILM_SEC", 2), mock.patch.object(flow_quality, "MIN_PRESENTER_SEC", 1):
            pack = explainer.export_chatcut_pack("local", self.ident, payload)
        self.assertTrue(pack["longForm"])
        self.assertEqual(pack["clips"][0]["flowTimeline"][0]["mode"], "presenter")
        self.assertAlmostEqual(pack["presenterDurationSec"], 31 / 30, delta=.001)
        offset = 0.0
        for clip in pack["clips"]:
            self.assertAlmostEqual(clip["startSec"], offset)
            self.assertEqual(clip["flowTimeline"][-1]["endSec"], clip["durationSec"])
            offset += clip["durationSec"]
            self.assertAlmostEqual(clip["endSec"], offset)
        self.assertAlmostEqual(offset, round(2 * duration * 30) / 30)
        self.assertAlmostEqual(pack["totalDurationSec"], offset, delta=.005)

    def test_upload_single_multi_warning_preserves_rec_and_broll_and_deletes_cleanly(self):
        # 预先写入克隆音轨与 B-roll，验证导入 Flow 镜头绝不覆盖或删除它们
        rec_wav = _make_speech_wav(self.work / "seg_intro_rec.wav", [(0.0, 1.0)], 1.2, freq=440.0)
        broll_png = self.work / "seg_intro_broll.png"
        Image.new("RGB", (640, 360), (220, 30, 30)).save(broll_png)
        orig_wav_bytes = rec_wav.read_bytes()
        orig_broll_bytes = broll_png.read_bytes()

        # 1. 单句正常对齐 -> aligned
        w1 = _make_speech_wav(self.tmp / "s1.wav", [(0.15, 1.25)], 1.5, freq=1200.0)
        v1 = _make_flow_mp4(self.tmp / "s1.mp4", w1, 1.5)
        t1 = {"targetDurationSec": 1.3, "cues": [{"startSec": 0.0, "endSec": 1.1, "tone": "question"}]}
        res1 = self._put_shot("intro", "s1", v1.read_bytes(), t1)
        self.assertEqual(res1.status_code, 200, res1.text)
        body1 = res1.json()
        self.assertEqual(body1["asset"], "seg_intro_flow_s1.mp4")
        self.assertEqual((body1["width"], body1["height"]), (640, 360))
        self.assertEqual(body1["alignment"]["status"], "aligned")
        self.assertEqual(body1["alignment"]["matchedCues"], 1)
        self.assertEqual(body1["alignment"]["totalCues"], 1)
        self.assertAlmostEqual(body1["alignment"]["offsetSec"], 0.15, delta=0.05)
        self.assertTrue((self.work / "seg_intro_flow_s1.mp4").is_file())
        self.assertEqual(rec_wav.read_bytes(), orig_wav_bytes)
        self.assertEqual(broll_png.read_bytes(), orig_broll_bytes)

        # 2. 多句停顿对齐 -> aligned
        w2 = _make_speech_wav(self.tmp / "s2.wav", [(0.1, 0.95), (1.7, 2.55)], 2.8, freq=1200.0)
        v2 = _make_flow_mp4(self.tmp / "s2.mp4", w2, 2.8)
        t2 = {
            "targetDurationSec": 2.7,
            "cues": [
                {"startSec": 0.0, "endSec": 0.85, "tone": "action"},
                {"startSec": 1.55, "endSec": 2.4, "tone": "reaction"},
            ],
        }
        res2 = self._put_shot("intro", "s2", v2.read_bytes(), t2)
        self.assertEqual(res2.status_code, 200, res2.text)
        self.assertEqual(res2.json()["alignment"]["status"], "aligned")
        self.assertEqual(res2.json()["alignment"]["matchedCues"], 2)

        # 3. 停顿较弱但总体时长比例合理（[0.72, 1.38]）-> warning 且含中文提示
        w3 = _make_speech_wav(self.tmp / "s3.wav", [(0.05, 2.05)], 2.2, freq=1200.0)
        v3 = _make_flow_mp4(self.tmp / "s3.mp4", w3, 2.2)
        t3 = {
            "targetDurationSec": 2.1,
            "cues": [
                {"startSec": 0.0, "endSec": 0.85, "tone": "explain"},
                {"startSec": 1.15, "endSec": 2.0, "tone": "emphasis"},
            ],
        }
        res3 = self._put_shot("intro", "s3", v3.read_bytes(), t3)
        self.assertEqual(res3.status_code, 200, res3.text)
        align3 = res3.json()["alignment"]
        self.assertEqual(align3["status"], "warning")
        self.assertIn("message", align3)
        self.assertTrue(len(align3["message"]) > 4)

        # 4. 媒体路由可访问短镜头
        media_res = self.client.get(f"/api/explainer/local/{self.ident}/media/seg_intro_flow_s1.mp4")
        self.assertEqual(media_res.status_code, 200)
        self.assertEqual(media_res.headers["content-type"], "video/mp4")

        # 5. DELETE 删除单个短镜头，保留其它镜头与原音轨
        del_res = self.client.delete(f"/api/explainer/local/{self.ident}/segments/intro/flow-shots/s2")
        self.assertEqual(del_res.status_code, 200)
        self.assertEqual(del_res.json(), {"deleted": True})
        self.assertFalse((self.work / "seg_intro_flow_s2.mp4").exists())
        self.assertTrue((self.work / "seg_intro_flow_s1.mp4").is_file())

        # 6. 删除 recording 槽位时顺带清理全部 seg_intro_flow_*.mp4，但保留 broll
        explainer.delete_segment_media("local", self.ident, "intro", "recording")
        self.assertFalse(rec_wav.exists())
        self.assertFalse((self.work / "seg_intro_flow_s1.mp4").exists())
        self.assertFalse((self.work / "seg_intro_flow_s3.mp4").exists())
        self.assertTrue(broll_png.is_file())

    def test_rejects_bad_and_mismatched_videos_without_overwriting_existing(self):
        # 先导入一个有效镜头 s1
        good_wav = _make_speech_wav(self.tmp / "good.wav", [(0.05, 0.85), (1.55, 2.35)], 2.6, freq=1100.0)
        good_mp4 = _make_flow_mp4(self.tmp / "good.mp4", good_wav, 2.6)
        good_timing = {
            "targetDurationSec": 2.5,
            "cues": [
                {"startSec": 0.0, "endSec": 0.8, "tone": "action"},
                {"startSec": 1.5, "endSec": 2.3, "tone": "reaction"},
            ],
        }
        ok_res = self._put_shot("demo", "s1", good_mp4.read_bytes(), good_timing)
        self.assertEqual(ok_res.status_code, 200, ok_res.text)
        saved_path = self.work / "seg_demo_flow_s1.mp4"
        original_bytes = saved_path.read_bytes()

        # A. 无音轨视频
        no_audio = _make_flow_mp4(self.tmp / "no_audio.mp4", None, 2.5)
        self.assertEqual(self._put_shot("demo", "s1", no_audio.read_bytes(), good_timing).status_code, 400)

        # B. 全程静音视频
        silent_wav = _make_speech_wav(self.tmp / "silent.wav", [], 2.5)
        silent_mp4 = _make_flow_mp4(self.tmp / "silent.mp4", silent_wav, 2.5)
        self.assertEqual(self._put_shot("demo", "s1", silent_mp4.read_bytes(), good_timing).status_code, 400)

        # C. 有效发声 < 0.25s
        blip_wav = _make_speech_wav(self.tmp / "blip.wav", [(0.5, 0.65)], 2.5, freq=1000.0)
        blip_mp4 = _make_flow_mp4(self.tmp / "blip.mp4", blip_wav, 2.5)
        self.assertEqual(self._put_shot("demo", "s1", blip_mp4.read_bytes(), good_timing).status_code, 400)

        # D. 总体时长差距过大（span_ratio 严重超出 [0.55, 1.85]）
        short_wav = _make_speech_wav(self.tmp / "short.wav", [(0.0, 0.9)], 1.1, freq=1000.0)
        short_mp4 = _make_flow_mp4(self.tmp / "short.mp4", short_wav, 1.1)
        self.assertEqual(self._put_shot("demo", "s1", short_mp4.read_bytes(), good_timing).status_code, 400)

        # E. 多句停顿节奏严重错配（总跨度相同但短-长颠倒为长-短）
        swap_timing = {
            "targetDurationSec": 3.2,
            "cues": [
                {"startSec": 0.0, "endSec": 0.5, "tone": "action"},
                {"startSec": 1.1, "endSec": 3.1, "tone": "explain"},
            ],
        }
        swap_wav = _make_speech_wav(self.tmp / "swap.wav", [(0.0, 2.0), (2.6, 3.1)], 3.2, freq=1000.0)
        swap_mp4 = _make_flow_mp4(self.tmp / "swap.mp4", swap_wav, 3.2)
        swap_res = self._put_shot("demo", "s1", swap_mp4.read_bytes(), swap_timing)
        self.assertEqual(swap_res.status_code, 400, swap_res.text)

        # F. 克隆含明显停顿 (>=0.55s) 但 Flow 无停顿且总体时长比超出 [0.72, 1.38]
        no_pause_wav = _make_speech_wav(self.tmp / "nopause.wav", [(0.0, 1.45)], 1.6, freq=1000.0)
        no_pause_mp4 = _make_flow_mp4(self.tmp / "nopause.mp4", no_pause_wav, 1.6)
        self.assertEqual(self._put_shot("demo", "s1", no_pause_mp4.read_bytes(), good_timing).status_code, 400)

        # G. 低分辨率 / 非法魔数 / 非法 timing / 非法 shot_id
        tiny_mp4 = _make_flow_mp4(self.tmp / "tiny.mp4", good_wav, 2.6, width=160, height=90)
        self.assertEqual(self._put_shot("demo", "s1", tiny_mp4.read_bytes(), good_timing).status_code, 400)
        self.assertEqual(self._put_shot("demo", "s1", b"not-a-real-video-header", good_timing).status_code, 400)
        self.assertEqual(self._put_shot("demo", "s1", good_mp4.read_bytes(), "{").status_code, 400)
        self.assertEqual(self._put_shot("demo", "s0", good_mp4.read_bytes(), good_timing).status_code, 400)

        # 所有失败尝试均不得覆盖已保存的有效镜头！
        self.assertEqual(saved_path.read_bytes(), original_bytes)

    def test_end_to_end_export_flow_studio_audio_fingerprint_and_layouts(self):
        # 构造 4 个段落：
        # 1) seg_left: 显式 left（左侧红色截图卡 + 蓝色人物 + 2 个 Flow 短镜头 s1/s2 拼接）
        # 2) seg_right: 显式 right（右侧绿色 B-roll 视频卡 + 蓝色人物；B-roll 带 1800Hz 噪声原声必须被丢弃）
        # 3) seg_auto: auto（question->presenter, action+停顿->demo全屏红图, closing->presenter）
        # 4) seg_demo: 显式 demo 且无 Flow 镜头（纯演示绿图 + 克隆音轨）
        # 全部克隆音轨均使用 440Hz 纯音，全部 Flow 原声均使用 1200Hz 纯音，FFT 验证成片 100% 仅来自克隆音轨！

        # --- Segment 1: seg_left (2 cues, 2 separate Flow shots) ---
        seg1_cues = [
            {"text": "先看左边界面操作", "tone": "explain", "startSec": 0.0, "endSec": 0.8},
            {"text": "右侧人物保持清晰", "tone": "emphasis", "startSec": 1.3, "endSec": 2.1},
        ]
        _make_speech_wav(self.work / "seg_left_rec.wav", [(0.0, 0.8), (1.3, 2.1)], 2.4, freq=440.0)
        Image.new("RGB", (800, 600), (235, 30, 30)).save(self.work / "seg_left_broll.png")

        s1_wav = _make_speech_wav(self.tmp / "seg1_s1.wav", [(0.1, 0.95)], 1.35, freq=1200.0)
        s1_mp4 = _make_flow_mp4(self.tmp / "seg1_s1.mp4", s1_wav, 1.35, color="0x1440e0")
        r = self._put_shot("left", "s1", s1_mp4.read_bytes(), {
            "targetDurationSec": 1.3, "cues": [{"startSec": 0.0, "endSec": 0.8, "tone": "explain"}],
        })
        self.assertEqual(r.status_code, 200, r.text)

        s2_wav = _make_speech_wav(self.tmp / "seg1_s2.wav", [(0.05, 0.9)], 1.15, freq=1200.0)
        s2_mp4 = _make_flow_mp4(self.tmp / "seg1_s2.mp4", s2_wav, 1.15, color="0x1440e0")
        r = self._put_shot("left", "s2", s2_mp4.read_bytes(), {
            "targetDurationSec": 1.1, "cues": [{"startSec": 0.0, "endSec": 0.8, "tone": "emphasis"}],
        })
        self.assertEqual(r.status_code, 200, r.text)

        # --- Segment 2: seg_right (2 cues, 1 Flow shot + video B-roll with 1800Hz audio) ---
        seg2_cues = [
            {"text": "右边展示实时视频", "tone": "explain", "startSec": 0.0, "endSec": 0.7},
            {"text": "声音只用克隆配音", "tone": "reaction", "startSec": 1.2, "endSec": 1.9},
        ]
        _make_speech_wav(self.work / "seg_right_rec.wav", [(0.0, 0.7), (1.2, 1.9)], 2.2, freq=440.0)
        broll_noise = _make_speech_wav(self.tmp / "broll_1800.wav", [(0.0, 2.2)], 2.2, freq=1800.0, amp=0.35)
        _make_flow_mp4(self.work / "seg_right_broll.mp4", broll_noise, 2.2, color="0x18dc48")

        r2_wav = _make_speech_wav(self.tmp / "seg2_s1.wav", [(0.05, 0.8), (1.3, 2.0)], 2.25, freq=1200.0)
        r2_mp4 = _make_flow_mp4(self.tmp / "seg2_s1.mp4", r2_wav, 2.25, color="0x1440e0")
        r = self._put_shot("right", "s1", r2_mp4.read_bytes(), {
            "targetDurationSec": 2.2,
            "cues": [
                {"startSec": 0.0, "endSec": 0.7, "tone": "explain"},
                {"startSec": 1.2, "endSec": 1.9, "tone": "reaction"},
            ],
        })
        self.assertEqual(r.status_code, 200, r.text)

        # --- Segment 3: seg_auto (question -> action+pause -> closing) ---
        seg3_cues = [
            {"text": "这一步怎么点？", "tone": "question", "startSec": 0.0, "endSec": 0.7},
            {"text": "按下这个红色按钮", "tone": "action", "startSec": 0.9, "endSec": 1.5},
            {"text": "这样就完成了", "tone": "closing", "startSec": 2.2, "endSec": 2.8},
        ]
        _make_speech_wav(self.work / "seg_auto_rec.wav", [(0.0, 0.7), (0.9, 1.5), (2.2, 2.8)], 3.0, freq=440.0)
        Image.new("RGB", (960, 540), (235, 30, 30)).save(self.work / "seg_auto_broll.png")

        a3_wav = _make_speech_wav(self.tmp / "seg3_s1.wav", [(0.0, 0.72), (0.95, 1.58), (2.25, 2.88)], 3.05, freq=1200.0)
        a3_mp4 = _make_flow_mp4(self.tmp / "seg3_s1.mp4", a3_wav, 3.05, color="0x1440e0")
        r = self._put_shot("auto", "s1", a3_mp4.read_bytes(), {
            "targetDurationSec": 3.0,
            "cues": [
                {"startSec": 0.0, "endSec": 0.7, "tone": "question"},
                {"startSec": 0.9, "endSec": 1.5, "tone": "action"},
                {"startSec": 2.2, "endSec": 2.8, "tone": "closing"},
            ],
        })
        self.assertEqual(r.status_code, 200, r.text)

        # --- Segment 4: seg_demo (pure demo without flowClips) ---
        seg4_cues = [{"text": "纯演示模式直接看大屏", "tone": "explain", "startSec": 0.0, "endSec": 0.9}]
        _make_speech_wav(self.work / "seg_demo_rec.wav", [(0.0, 0.9)], 1.2, freq=440.0)
        Image.new("RGB", (960, 540), (24, 220, 72)).save(self.work / "seg_demo_broll.png")

        payload = {
            "title": "Flow 数字人实测",
            "aspectRatio": "16:9",
            "presentationStyle": "guided",
            "flowStudio": True,
            "segments": [
                {
                    "id": "left",
                    "label": "左侧卡片",
                    "narration": "先看左边界面操作右侧人物保持清晰",
                    "visualType": "screen_walkthrough",
                    "flowLayout": "left",
                    "recordingAsset": "seg_left_rec.wav",
                    "brollAsset": "seg_left_broll.png",
                    "speechCues": seg1_cues,
                    "flowClips": [
                        {"shotId": "s1", "shotIndex": 0, "beatStart": 0, "beatEnd": 0, "asset": "seg_left_flow_s1.mp4"},
                        {"shotId": "s2", "shotIndex": 1, "beatStart": 1, "beatEnd": 1, "asset": "seg_left_flow_s2.mp4"},
                    ],
                },
                {
                    "id": "right",
                    "label": "右侧卡片",
                    "narration": "右边展示实时视频声音只用克隆配音",
                    "visualType": "screen_walkthrough",
                    "flowLayout": "right",
                    "recordingAsset": "seg_right_rec.wav",
                    "brollAsset": "seg_right_broll.mp4",
                    "speechCues": seg2_cues,
                    "flowClips": [
                        {"shotId": "s1", "shotIndex": 0, "beatStart": 0, "beatEnd": 1, "asset": "seg_right_flow_s1.mp4"},
                    ],
                },
                {
                    "id": "auto",
                    "label": "自动切换",
                    "narration": "这一步怎么点？按下这个红色按钮这样就完成了",
                    "visualType": "screen_walkthrough",
                    "flowLayout": "auto",
                    "recordingAsset": "seg_auto_rec.wav",
                    "brollAsset": "seg_auto_broll.png",
                    "speechCues": seg3_cues,
                    "flowClips": [
                        {"shotId": "s1", "shotIndex": 0, "beatStart": 0, "beatEnd": 2, "asset": "seg_auto_flow_s1.mp4"},
                    ],
                },
                {
                    "id": "demo",
                    "label": "纯演示",
                    "narration": "纯演示模式直接看大屏",
                    "visualType": "screen_demo",
                    "flowLayout": "demo",
                    "recordingAsset": "seg_demo_rec.wav",
                    "brollAsset": "seg_demo_broll.png",
                    "speechCues": seg4_cues,
                    "flowClips": [],
                },
            ],
        }

        pack = explainer.export_chatcut_pack("local", self.ident, payload)
        self.assertTrue(pack["flowStudio"])
        self.assertEqual(pack["previewAsset"], "flow_studio.mp4")
        expected_total = 2.4 + 2.2 + 3.0 + 1.2
        self.assertAlmostEqual(pack["totalDurationSec"], expected_total, delta=0.06)

        # manifest 与 media_file_path 与 ZIP 均包含 flow_studio.mp4
        manifest = json.loads((Path(pack["packDir"]) / "manifest.json").read_text(encoding="utf-8"))
        self.assertTrue(manifest["flowStudio"])
        self.assertEqual(manifest["previewAsset"], "flow_studio.mp4")

        preview_path, mime = explainer.media_file_path("local", self.ident, "flow_studio.mp4")
        self.assertEqual(mime, "video/mp4")
        self.assertTrue(preview_path.is_file())
        with zipfile.ZipFile(self.work / pack["zipAsset"]) as zf:
            self.assertIn("flow_studio.mp4", zf.namelist())

        # 验证分辨率 1920x1080、30fps、AAC 48kHz stereo 与总时长
        probe = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_streams", "-of", "json", str(preview_path),
        ], text=True))
        v_stream = next(s for s in probe["streams"] if s["codec_type"] == "video")
        a_stream = next(s for s in probe["streams"] if s["codec_type"] == "audio")
        self.assertEqual((v_stream["width"], v_stream["height"]), (1920, 1080))
        self.assertEqual(v_stream["codec_name"], "h264")
        self.assertEqual(a_stream["codec_name"], "aac")
        self.assertEqual(int(a_stream["sample_rate"]), 48000)
        self.assertEqual(int(a_stream["channels"]), 2)
        self.assertAlmostEqual(float(v_stream["duration"]), expected_total, delta=0.06)
        self.assertAlmostEqual(float(a_stream["duration"]), expected_total, delta=0.06)

        # 关键验收：音频指纹验证成片与单段 clips 100% 来自 440Hz 克隆 WAV，完全不含 1200Hz Flow 原声或 1800Hz B-roll 声！
        for target_video in (
            preview_path,
            Path(pack["packDir"]) / "clips" / "01_left.mp4",
            Path(pack["packDir"]) / "clips" / "02_right.mp4",
        ):
            e440 = _fft_band_energy(target_video, 440.0)
            e1200 = _fft_band_energy(target_video, 1200.0)
            e1800 = _fft_band_energy(target_video, 1800.0)
            self.assertGreater(e440, 100.0, f"{target_video.name} 应包含强 440Hz 克隆音轨")
            self.assertGreater(e440, e1200 * 30.0, f"{target_video.name} 混入了 1200Hz Flow 原声！")
            self.assertGreater(e440, e1800 * 30.0, f"{target_video.name} 混入了 1800Hz B-roll 音频！")

        # 视觉版式验收：
        # Segment 1 (0..2.4s, left): 左侧演示卡中心(396, 480)偏红，右侧人物(1524, 480)偏蓝
        f_left = _extract_frame(preview_path, 0.4)
        left_card_px = f_left.getpixel((396, 480))
        right_pres_px = f_left.getpixel((1524, 480))
        self.assertGreater(left_card_px[0], 180)
        self.assertLess(left_card_px[2], 80)
        self.assertGreater(right_pres_px[2], 170)
        self.assertLess(right_pres_px[0], 80)
        # 字幕区在说话期间有亮白文字，在句间停顿(1.05s)无字幕条
        sub_area = (760, 924, 1160, 1040)
        self.assertGreater(f_left.crop(sub_area).getextrema()[0][1], 210)
        f_pause = _extract_frame(preview_path, 1.05)
        self.assertLess(f_pause.crop(sub_area).getextrema()[0][1], 90)

        # Segment 2 (2.4..4.6s, right): 右侧演示卡中心(1524, 480)偏绿，左侧人物(396, 480)偏蓝
        f_right = _extract_frame(preview_path, 2.8)
        left_pres_px = f_right.getpixel((396, 480))
        right_card_px = f_right.getpixel((1524, 480))
        self.assertGreater(left_pres_px[2], 170)
        self.assertLess(left_pres_px[1], 110)
        self.assertGreater(right_card_px[1], 170)
        self.assertLess(right_card_px[0], 80)

        # Segment 3 (4.6..7.6s, auto): question->蓝(主讲全屏), action+停顿->红(演示全屏), closing->蓝(主讲全屏)
        f_q = _extract_frame(preview_path, 4.95)
        self.assertGreater(f_q.getpixel((960, 450))[2], 170)
        f_act = _extract_frame(preview_path, 6.3)  # 落在 action 后看结果停顿内，仍保持演示全屏
        self.assertGreater(f_act.getpixel((960, 450))[0], 180)
        self.assertLess(f_act.getpixel((960, 450))[2], 80)
        f_close = _extract_frame(preview_path, 7.1)
        self.assertGreater(f_close.getpixel((960, 450))[2], 170)

        # Segment 4 (7.6..8.8s, pure demo): 居中偏绿
        f_demo = _extract_frame(preview_path, 8.0)
        self.assertGreater(f_demo.getpixel((960, 450))[1], 170)
        self.assertLess(f_demo.getpixel((960, 450))[0], 80)

    def test_bilingual_subtitles_reject_bad_rows_instead_of_falling_back(self):
        row = {"startSec": 0.0, "endSec": 0.8, "en": "Playback", "zh": "播放"}
        self.assertEqual(flow_studio.bilingual_subtitles(None, 1.0), [])
        self.assertEqual(flow_studio.bilingual_subtitles([], 1.0), [])
        for value in ("bad", [None], [row, row], [{**row, "en": "a\nb"}], [{**row, "zh": " "}],
                      [{**row, "startSec": -1}], [{**row, "endSec": float("nan")}],
                      [{**row, "endSec": 1.2}], [{**row, "endSec": True}]):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "双语字幕"):
                flow_studio.bilingual_subtitles(value, 1.0)

    def test_native_voice_joins_original_shots_by_frames_and_maps_bilingual_captions(self):
        original = _make_speech_wav(self.work / "seg_intro_rec.wav", [(0, 1.5)], 1.6, freq=320)
        saved = original.read_bytes()
        cues = [
            dict(startSec=0, endSec=.5, text="First?"),
            dict(startSec=.5, endSec=1., text="Second."),
            dict(startSec=1., endSec=1.5, text="Third."),
        ]
        rows = [dict(startSec=c["startSec"], endSec=c["endSec"], en=c["text"], zh=zh)
                for c, zh in zip(cues, ("第一句？", "第二句。", "第三句。"))]
        shots = []
        for i, (intervals, seconds, freq, color, size, beats) in enumerate([
            ([(.2, .9)], 1.1, 730, "red", (640, 360), (0, 0)),
            ([(.1, .5), (.8, 1.2)], 1.4, 1370, "blue", (320, 180), (1, 2)),
        ], 1):
            wav = _make_speech_wav(self.tmp / "in.wav", intervals, seconds, freq=freq)
            shot = _make_flow_mp4(self.work / f"seg_intro_flow_s{i}.mp4", wav, seconds,
                                  color=color, width=size[0], height=size[1])
            shots.append(dict(shotId=f"s{i}", asset=shot.name, beatStart=beats[0], beatEnd=beats[1]))
        _make_speech_wav(self.work / "seg_demo_rec.wav", [(0, .9)], 1, freq=550)
        screen_wav = _make_speech_wav(self.tmp / "screen.wav", [(0, 1.)], 1.1, freq=2200)
        screen = _make_flow_mp4(self.work / "seg_demo_broll.mp4", screen_wav, 1.1)
        payload = dict(aspectRatio="16:9", presentationStyle="guided", flowStudio=True, flowNativeVoice=True,
                       longForm=True, segments=[
                           dict(id="intro", narration="First? Second. Third.", flowLayout="presenter",
                                flowClips=shots[::-1], speechCues=cues, subtitles=rows),
                           dict(id="demo", narration="Demo", flowLayout="demo", brollAsset=screen.name,
                                flowClips=[], speechCues=[dict(text="Demo", startSec=0, endSec=.9)]),
                       ])
        audit = mock.Mock(reference=None)
        audit.validate.return_value = 2.5
        with mock.patch.object(flow_reference, "approved_frame", return_value=None), \
                mock.patch.object(flow_quality, "PresenterAudit", return_value=audit), \
                mock.patch.object(flow_quality, "MIN_FILM_SEC", 3), \
                mock.patch.object(flow_studio, "_render_aligned_flow_clip", side_effect=AssertionError), \
                mock.patch.object(flow_studio.flow_finishing, "music_mix", side_effect=AssertionError):
            pack = explainer.export_chatcut_pack("local", self.ident, payload)
        self.assertTrue(pack["flowNativeVoice"])
        self.assertNotIn("preserveMix", pack)
        self.assertEqual(pack["totalDurationSec"], 3.5)
        self.assertEqual(pack["presenterDurationSec"], 2.5)
        audit.validate.assert_called_once_with(105)
        self.assertEqual([(call.args[1], call.kwargs["opening"], int(call.kwargs["visible"].sum()))
                          for call in audit.add.call_args_list], [(33, True, 33), (42, False, 42)])
        first, demo = pack["clips"]
        self.assertEqual([first["audioSource"], demo["audioSource"]], ["flow", "recording"])
        self.assertEqual(first["durationSec"], 2.5)
        self.assertEqual(demo["startSec"], 2.5)
        self.assertEqual([x["alignment"]["speedFactor"] for x in first["clipAlignments"]], [1, 1])
        for i, (a, b) in enumerate([(.2, .9), (1.2, 1.6), (1.9, 2.3)]):
            row = first["subtitles"][i]
            self.assertEqual((row["zh"], row["en"]), (rows[i]["zh"], rows[i]["en"]))
            for key, value in (("startSec", a), ("endSec", b)):
                self.assertAlmostEqual(row[key], value, delta=.025)
                self.assertAlmostEqual(row[key], first["speechCues"][i][key])
        self.assertEqual(original.read_bytes(), saved)
        base = Path(pack["packDir"])
        self.assertTrue(json.loads((base / "manifest.json").read_text())["flowNativeVoice"])
        self.assertIn("00:00:02,500 --> 00:00:03,400", (base / "subtitles.srt").read_text())
        preview = base / pack["previewAsset"]
        self.assertGreater(_extract_frame(preview, 1.05).getpixel((600, 400))[0], 190)
        self.assertGreater(_extract_frame(preview, 1.12).getpixel((600, 400))[2], 190)
        pcm = flow_studio._extract_mono_pcm(preview, sr=16000)
        for t, hz in [(.35, 730), (1.28, 1370), (2., 1370), (2.7, 550)]:
            chunk = pcm[round(t * 16000):round((t + .2) * 16000)]
            self.assertAlmostEqual(np.argmax(abs(np.fft.rfft(chunk))) * 5, hz, delta=5)
        self.assertLess(np.max(abs(pcm[16000:18400])), .01)

    def test_native_voice_auto_counts_only_visible_frames_and_uses_clone_for_all_demo(self):
        host_wav = _make_speech_wav(self.tmp / "host.wav", [(.1, .65), (.9, 1.5), (1.8, 2.3)], 2.4, freq=730)
        host = _make_flow_mp4(self.work / "seg_a_flow_s1.mp4", host_wav, 2.4)
        screen = _make_flow_mp4(self.work / "seg_a_broll.mp4", None, 2.5, color="red")
        rec = _make_speech_wav(self.work / "seg_a_rec.wav", [(0, 1.5)], 1.5, freq=550)
        cues = [dict(text=t, startSec=i * .5, endSec=i * .5 + .5)
                for i, t in enumerate(("Compare both.", "Click here.", "Watch the readout."))]
        seg = dict(id="a", flowLayout="auto", speechCues=cues, recordingAsset=rec.name, brollAsset=screen.name,
                   flowClips=[dict(shotId="s1", asset=host.name, beatStart=0, beatEnd=2)])
        audit = mock.Mock()
        self.enterContext(mock.patch.object(flow_layout.selector, "_detector", return_value=(None, None)))

        def render(index):
            return flow_studio.render_flow_segment(
                self.work, seg, index, self.tmp, self.tmp / f"out{index}.mp4", native_voice=True,
                broll_img=None, broll_vid=screen, audit=audit,
            )

        result = render(1)
        plan = result["layoutPlan"]
        self.assertEqual([p["mode"] for p in plan], ["split", "demo", "pip"])
        self.assertEqual(result["frames"], 72)
        self.assertEqual(result["audioSource"], "flow")
        hidden = round((plan[1]["endSec"] - plan[1]["startSec"]) * 30)
        self.assertEqual(int(audit.add.call_args.kwargs["visible"].sum()), 72 - hidden)
        self.assertGreater(_fft_band_energy(result["audioPath"], 730),
                           20 * _fft_band_energy(result["audioPath"], 550))
        audit.reset_mock()
        seg["speechCues"] = [{**c, "tone": "action"} for c in cues]
        demo = render(2)
        self.assertEqual(demo["frames"], 45)
        self.assertEqual(demo["audioSource"], "recording")
        self.assertEqual(demo["layoutPlan"], [dict(mode="demo", startSec=0, endSec=1.5)])
        self.assertGreater(_fft_band_energy(demo["audioPath"], 550),
                           20 * _fft_band_energy(demo["audioPath"], 730))
        audit.add.assert_not_called()

    def test_native_voice_upload_and_render_reject_unsafe_media_without_replacing_audio(self):
        timing = dict(targetDurationSec=.3, cues=[dict(startSec=0, endSec=.3)], flowNativeVoice=True)
        source = _make_speech_wav(self.tmp / "speech.wav", [(.05, .95)], 1)
        data = _make_flow_mp4(self.tmp / "input.mp4", source, 1).read_bytes()
        response = self._put_shot("a", "s1", data, timing)
        self.assertEqual(response.status_code, 200, response.text)
        meta = response.json()["alignment"]
        self.assertEqual(meta["speedFactor"], 1)
        self.assertNotIn("变速", meta.get("message", ""))
        host = self.work / "seg_a_flow_s1.mp4"
        previous = host.read_bytes()
        silent = _make_speech_wav(self.tmp / "silent.wav", [], 1)
        for wav in (None, silent):
            bad = _make_flow_mp4(self.tmp / "bad.mp4", wav, 1)
            self.assertEqual(self._put_shot("a", "s1", bad.read_bytes(), timing).status_code, 400)
            self.assertEqual(host.read_bytes(), previous)
        with self.assertRaisesRegex(ValueError, "布尔"):
            flow_studio.parse_flow_timing({**timing, "flowNativeVoice": "false"})
        with self.assertRaisesRegex(ValueError, "本机"):
            flow_studio.save_segment_flow_shot(self.work, "a", "s1", data, "video/mp4", timing)

        seg = dict(id="a", flowLayout="split", speechCues=[dict(text="Test", startSec=0, endSec=.3)],
                   flowClips=[dict(shotId="s1", asset=host.name, beatStart=0, beatEnd=0)])

        def render(screen=None):
            return flow_studio.render_flow_segment(
                self.work, seg, 0, self.tmp, self.tmp / "out.mp4", native_voice=True,
                broll_img=None, broll_vid=screen,
            )

        with self.assertRaisesRegex(ValueError, "缺少已绑定的演示"):
            render()
        with self.assertRaisesRegex(ValueError, "演示视频不足"):
            render(_make_flow_mp4(self.tmp / "short.mp4", None, .5))
        seg["flowLayout"] = "presenter"
        _make_flow_mp4(host, None, 1.)
        with self.assertRaisesRegex(ValueError, "原声音轨"):
            render()
        _make_flow_mp4(host, silent, 1.)
        with self.assertRaisesRegex(ValueError, "静音"):
            render()
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=s=320x180:r=30:d=1.5",
            "-i", str(source), "-c:v", "libx264", "-c:a", "aac", str(host),
        ], check=True)
        with self.assertRaisesRegex(ValueError, "音画起点或时长"):
            render()
        seg["flowClips"] = []
        with self.assertRaisesRegex(ValueError, "缺少原声出镜短镜头"):
            render()
        seg["flowLayout"] = "demo"
        with self.assertRaisesRegex(ValueError, "缺少演示素材"):
            render()
        _make_speech_wav(self.work / "seg_a_rec.wav", [], 1.)
        with self.assertRaisesRegex(ValueError, "静音"):
            render(self.tmp / "short.mp4")

    def test_imported_flow_uses_bilingual_cues_preserves_mix_and_native_speed(self):
        # 连续的 24fps 音轨，各段都不满整数个 30fps 帧，逐段补静音会多出两帧。
        duration = 25 / 24
        rows = [
            {"startSec": 0.0, "endSec": 0.3, "zh": "能比播放还快吗？", "en": "Can it be faster than playback?"},
            {"startSec": 0.7, "endSec": 1.0, "zh": "听一下。", "en": "Let's listen."},
        ]
        for seg_id in ("p", "d"):
            _make_speech_wav(self.work / f"seg_{seg_id}_rec.wav", [(0.0, duration)], duration)
        _make_flow_mp4(self.work / "seg_p_flow_s1.mp4", None, 1.2)
        _make_flow_mp4(self.work / "seg_d_broll.mp4", None, 1.2)
        narration = "This long narration must not create another layer of captions."
        common = {"narration": narration, "subtitles": rows,
                  "speechCues": [{"text": narration, "tone": "explain", "startSec": 0.0, "endSec": 1.0}]}
        payload = {
            "title": "原声回填", "aspectRatio": "16:9", "presentationStyle": "guided",
            "flowStudio": True, "preserveMix": True,
            "segments": [
                {**common, "id": "p", "flowLayout": "presenter", "recordingAsset": "seg_p_rec.wav",
                 "flowClips": [{"shotId": "s1", "shotIndex": 0, "beatStart": 0, "beatEnd": 0,
                                "asset": "seg_p_flow_s1.mp4"}]},
                {**common, "id": "d", "flowLayout": "demo", "recordingAsset": "seg_d_rec.wav",
                 "brollAsset": "seg_d_broll.mp4", "flowClips": []},
            ],
        }
        with mock.patch.object(flow_studio, "_render_aligned_flow_clip", side_effect=AssertionError), \
             mock.patch.object(flow_studio.flow_finishing, "music_mix", side_effect=AssertionError):
            pack = explainer.export_chatcut_pack("local", self.ident, payload)
        base = Path(pack["packDir"])
        manifest = json.loads((base / "manifest.json").read_text(encoding="utf-8"))
        self.assertTrue(manifest["preserveMix"])
        self.assertEqual([clip["subtitles"] for clip in manifest["clips"]], [rows, rows])
        srt = (base / "subtitles.srt").read_text(encoding="utf-8")
        self.assertEqual(srt.count("-->"), 4)
        self.assertNotIn(narration, srt)
        self.assertIn("1\n00:00:00,000 --> 00:00:00,300\n能比播放还快吗？\nCan it be faster than playback?", srt)
        self.assertIn("4\n00:00:01,742 --> 00:00:02,042\n听一下。\nLet's listen.", srt)
        preview = base / pack["previewAsset"]
        probe = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_streams", "-of", "json", str(preview),
        ], text=True))
        streams = {stream["codec_type"]: stream for stream in probe["streams"]}
        self.assertEqual(int(streams["video"]["nb_frames"]), round(duration * 2 * flow_studio.FPS))
        self.assertAlmostEqual(float(streams["audio"]["duration"]), duration * 2, delta=0.002)
        for t in (0.13, 0.83, 1.18, 1.88):
            band = np.asarray(_extract_frame(preview, t))[924:1040, :, 0]
            self.assertGreater(band[:58].max(), 210)
            self.assertGreater(band[58:].max(), 175)
        for t in (0.5, 1.55):
            band = np.asarray(_extract_frame(preview, t))[924:1040, :, 0]
            self.assertLess(band.max(), 90)

    def test_mixed_tracks_follow_the_same_clock_and_keep_bilingual_mix(self):
        _make_speech_wav(self.work / "seg_m_rec.wav", [(0, 4)], 4, freq=440, sr=48000)
        host = self.work / "seg_m_flow_s1.mp4"
        demo = self.work / "seg_m_broll.mp4"
        for src, before, after in ((host, "blue", "magenta"), (demo, "lime", "red")):
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color=c={before}:s=640x360:r=24:d=4",
                "-f", "lavfi", "-i", "sine=frequency=1800:duration=4",
                "-vf", f"drawbox=0:0:iw:ih:{after}:t=fill:enable='gte(t,1)'",
                "-c:v", "libx264", "-c:a", "aac", str(src),
            ], check=True)
        cues = [dict(startSec=i, endSec=i+1, text=text) for i, text in enumerate(
            ("Compare both.", "Look here.", "Click this.", "Ready?")
        )]
        seg = {
            "id": "m", "flowLayout": "auto", "brollAsset": demo.name, "speechCues": cues,
            "flowClips": [{"shotId": "s1", "beatStart": 0, "beatEnd": 3, "asset": host.name}],
            "subtitles": [dict(startSec=0, endSec=4, zh="注意画面。", en="Watch the screen.")],
        }
        clip = self.tmp / "out.mp4"
        with mock.patch.object(flow_studio, "_render_aligned_flow_clip", side_effect=AssertionError):
            result = flow_studio.render_flow_segment(
                self.work, seg, 1, self.tmp, clip, broll_img=None, broll_vid=demo, preserve_mix=True,
            )
        plan = result["layoutPlan"]
        self.assertEqual([step["mode"] for step in plan], ["split", "pip", "demo", "presenter"])
        self.assertTrue(plan[1]["reserved"])
        self.assertEqual(result["frames"], 4 * flow_studio.FPS)
        self.assertGreater(_fft_band_energy(clip, 440), 100 * _fft_band_energy(clip, 1800))
        split = _extract_frame(clip, .5)
        self.assertGreater(split.getpixel((280, 480))[2], 190)
        self.assertGreater(split.getpixel((1250, 480))[1], 190)
        pip = _extract_frame(clip, 1.5)
        r, g, b = pip.getpixel((1728, 620))
        self.assertGreater(min(r, b), 190)
        self.assertLess(g, 90)
        self.assertGreater(pip.getpixel((1000, 480))[0], 190)
        for img in (split, pip):
            band = np.asarray(img)[924:1040, :, 0]
            self.assertGreater(band[:58].max(), 190)
            self.assertGreater(band[58:].max(), 170)
        self.assertLess(_extract_frame(clip, 2.5).getpixel((960, 450))[2], 90)
        self.assertGreater(_extract_frame(clip, 3.5).getpixel((960, 450))[2], 190)

        # 原始帧率批量输出也要严格保留两路的时长，不得借用帧率切换拉伸或补末帧。
        movie = self.tmp / "mixed.mp4"
        direct = flow_layout.render_mixed(host, demo, movie, frames=48, narration="Compare both.")
        self.assertEqual(direct["mode"], "split")
        flow_layout.check_frames(movie, 48)
        with self.assertRaises(FileExistsError):
            flow_layout.render_mixed(host, demo, movie, frames=24, layout="split")
        with self.assertRaisesRegex(ValueError, "素材不足"):
            flow_layout.render_mixed(host, demo, self.tmp / "short.mp4", frames=100, layout="split")
        self.assertFalse((self.tmp / "short.mp4").exists())

    def test_export_flow_studio_security_checks(self):
        cues = [{"text": "第一句", "tone": "explain", "startSec": 0.0, "endSec": 0.9}]
        _make_speech_wav(self.work / "seg_sec_rec.wav", [(0.0, 0.9)], 1.2, freq=440.0)
        good_wav = _make_speech_wav(self.tmp / "sec.wav", [(0.0, 0.9)], 1.2, freq=1200.0)
        good_mp4 = _make_flow_mp4(self.tmp / "sec.mp4", good_wav, 1.2)
        self._put_shot("sec", "s1", good_mp4.read_bytes(), {
            "targetDurationSec": 1.2, "cues": [{"startSec": 0.0, "endSec": 0.9, "tone": "explain"}],
        })

        base_payload = {
            "aspectRatio": "16:9",
            "presentationStyle": "guided",
            "flowStudio": True,
            "segments": [{
                "id": "sec",
                "narration": "第一句",
                "recordingAsset": "seg_sec_rec.wav",
                "speechCues": cues,
                "flowClips": [
                    {"shotId": "s1", "shotIndex": 0, "beatStart": 0, "beatEnd": 0, "asset": "seg_sec_flow_s1.mp4"},
                ],
            }],
        }

        # 伪造 asset 名称 -> 拒绝
        bad_asset = json.loads(json.dumps(base_payload))
        bad_asset["segments"][0]["flowClips"][0]["asset"] = "seg_other_flow_s1.mp4"
        with self.assertRaisesRegex(ValueError, "非法"):
            explainer.export_chatcut_pack("local", self.ident, bad_asset)

        # 缺失 speechCues -> 拒绝
        no_cues = json.loads(json.dumps(base_payload))
        no_cues["segments"][0]["speechCues"] = []
        with self.assertRaisesRegex(ValueError, "speechCues"):
            explainer.export_chatcut_pack("local", self.ident, no_cues)

        # 符号链接镜头 -> 拒绝
        real_flow = self.work / "seg_sec_flow_s1.mp4"
        alt = self.tmp / "outside.mp4"
        shutil.copy2(real_flow, alt)
        real_flow.unlink()
        real_flow.symlink_to(alt)
        with self.assertRaisesRegex(ValueError, "缺少短镜头"):
            explainer.export_chatcut_pack("local", self.ident, base_payload)

        # 磁盘文件被替换为严重错配音频 -> 导出阶段重新对时仍拒绝
        real_flow.unlink()
        bad_wav = _make_speech_wav(self.tmp / "sec_bad.wav", [(0.0, 2.8)], 3.0, freq=1200.0)
        _make_flow_mp4(real_flow, bad_wav, 3.0)
        with self.assertRaisesRegex(ValueError, "错配"):
            explainer.export_chatcut_pack("local", self.ident, base_payload)

    def test_energy_valley_alignment_and_demo_partial_clips(self):
        # 构造带能量谷点（非完全静音，中间音量降为 15%）的两句 Flow 音频，验证能量谷切分对齐
        sr = 16000
        total_dur = 2.6
        t = np.arange(int(sr * total_dur), dtype=np.float64) / sr
        amp = np.full_like(t, 0.25)
        # 0.9s..1.6s 降为 0.03（谷底，未掉到 0），其余时间 0.25 说话
        amp[(t >= 0.9) & (t <= 1.6)] = 0.03
        pcm = (amp * np.sin(2.0 * np.pi * 1000.0 * t)).astype(np.float32)
        timing = {
            "targetDurationSec": 2.6,
            "cues": [
                {"startSec": 0.0, "endSec": 0.9, "tone": "action"},
                {"startSec": 1.6, "endSec": 2.5, "tone": "reaction"},
            ],
        }
        alignment, anchors = flow_studio.analyze_flow_alignment(pcm, total_dur, timing, sr=sr)
        self.assertIn(alignment["status"], ("aligned", "warning"))
        self.assertEqual(alignment["matchedCues"], 2)
        self.assertEqual(len(anchors), 2)

        # demo 模式含 B-roll 且仅有部分 flowClips（如切到 demo 前只导了 s1）仍可正常合成纯演示成片
        cues = [
            {"text": "第一句演示", "tone": "action", "startSec": 0.0, "endSec": 0.7},
            {"text": "第二句演示", "tone": "reaction", "startSec": 1.1, "endSec": 1.8},
        ]
        _make_speech_wav(self.work / "seg_dm_rec.wav", [(0.0, 0.7), (1.1, 1.8)], 2.0, freq=440.0)
        Image.new("RGB", (640, 360), (20, 200, 60)).save(self.work / "seg_dm_broll.png")
        w1 = _make_speech_wav(self.tmp / "dm_s1.wav", [(0.0, 0.7)], 1.0, freq=1200.0)
        v1 = _make_flow_mp4(self.tmp / "dm_s1.mp4", w1, 1.0)
        res = self._put_shot("dm", "s1", v1.read_bytes(), {
            "targetDurationSec": 1.1, "cues": [{"startSec": 0.0, "endSec": 0.7, "tone": "action"}],
        })
        self.assertEqual(res.status_code, 200, res.text)
        pack = explainer.export_chatcut_pack("local", self.ident, {
            "aspectRatio": "16:9",
            "presentationStyle": "guided",
            "flowStudio": True,
            "segments": [{
                "id": "dm",
                "narration": "第一句演示第二句演示",
                "flowLayout": "demo",
                "recordingAsset": "seg_dm_rec.wav",
                "brollAsset": "seg_dm_broll.png",
                "speechCues": cues,
                "flowClips": [
                    {"shotId": "s1", "shotIndex": 0, "beatStart": 0, "beatEnd": 0, "asset": "seg_dm_flow_s1.mp4"},
                ],
            }],
        })
        self.assertEqual(pack["previewAsset"], "flow_studio.mp4")
        self.assertTrue(pack["flowStudio"])


if __name__ == "__main__":
    unittest.main()

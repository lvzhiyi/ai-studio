"""离线验证 Colab 脚本的文件协议，仅使用合成的测试图与正弦波。"""

import contextlib
import io
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

import numpy as np
import infer


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "需要 FFmpeg")
class InferenceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        folder = Path(tmp.name)
        self.root = folder / "runtime"
        self.root.mkdir()
        python = self.root / "python"
        python.touch()
        (self.root / "ready").touch()
        props = patch.multiple(
            infer,
            ROOT=self.root,
            PYTHON=python,
            SOURCE=self.root,
            detect_gpu_profile=lambda: dict(infer.L4_PROFILE),
        )
        props.start()
        self.addCleanup(props.stop)
        self.job = "0123456789abcdef" * 2
        self.video = folder / f"{self.job}.mp4"
        self.audio = folder / f"{self.job}.wav"
        self.output = folder / f"{self.job}.out.mp4"
        infer.ffmpeg("-f", "lavfi", "-i", "testsrc2=s=128x96:r=25:d=1", "-an",
                     "-c:v", "libx264", self.video)

    def voice(self, duration):
        infer.ffmpeg("-f", "lavfi", "-i", f"sine=frequency=500:duration={duration}", self.audio)

    def test_short_and_chunked_audio(self):
        def fake_predict(work, video, audio, timeout, profile=None):
            self.assertTrue(audio.is_file())
            self.assertEqual(work.parent, self.root)
            self.assertGreater(timeout, 0)
            return video

        for duration, expected_frames, calls in [(0.63, 16, 1), (10.28, 257, 2), (60.0, 1500, 6)]:
            with self.subTest(duration=duration), patch.object(infer, "predict", side_effect=fake_predict) as fn:
                self.voice(duration)
                with contextlib.redirect_stdout(io.StringIO()) as output:
                    infer.run_job(self.job)
                lines = output.getvalue().splitlines()
                self.assertEqual(lines[-1], "LATENTSYNC_SUCCESS")
                self.assertEqual(fn.call_count, calls)
                self.assertTrue(self.video.with_suffix(".done").is_file())
                self.assertFalse(self.video.with_suffix(".run").exists())
                self.assertFalse(self.video.with_suffix(".err").exists())
                result = infer.probe(self.output)
                self.assertEqual([s["codec_type"] for s in result["streams"]], ["video"])
                self.assertEqual(int(result["streams"][0]["nb_frames"]), expected_frames)
                self.assertAlmostEqual(float(result["format"]["duration"]), expected_frames / 25, places=3)
                self.assertEqual({p.name for p in self.root.iterdir()}, {"python", "ready"})

    def test_reject_invalid_job_and_long_audio_before_gpu(self):
        self.voice(60.03)
        with patch.object(infer, "predict") as fn:
            with self.assertRaisesRegex(RuntimeError, "LATENTSYNC_INFERENCE_FAILED"):
                infer.run_job("../bad")
            with self.assertRaisesRegex(RuntimeError, "LATENTSYNC_AUDIO_TOO_LONG"):
                infer.run_job(self.job)
            fn.assert_not_called()
        self.assertFalse(self.output.exists())
        self.assertFalse((self.video.parent / "bad.err").exists())
        self.assertEqual(self.video.with_suffix(".err").read_text(encoding="ascii"), "LATENTSYNC_AUDIO_TOO_LONG")
        self.assertFalse(self.video.with_suffix(".run").exists())
        self.assertFalse(self.video.with_suffix(".done").exists())

    def test_no_face_removes_temporary_files(self):
        self.voice(0.9)
        process = subprocess.CompletedProcess([], 1, stdout=b"RuntimeError: Face not detected")
        with patch.object(infer.subprocess, "run", return_value=process):
            with self.assertRaisesRegex(RuntimeError, "LATENTSYNC_NO_FACE"):
                infer.predict(self.root, self.video, self.audio, 10)
        with patch.object(infer, "predict", side_effect=RuntimeError("LATENTSYNC_NO_FACE")):
            with self.assertRaisesRegex(RuntimeError, "LATENTSYNC_NO_FACE"):
                infer.run_job(self.job)
        self.assertFalse(self.output.exists())
        self.assertEqual(self.video.with_suffix(".err").read_text(encoding="ascii"), "LATENTSYNC_NO_FACE")
        self.assertFalse(self.video.with_suffix(".run").exists())
        self.assertFalse(self.video.with_suffix(".done").exists())
        self.assertEqual({p.name for p in self.root.iterdir()}, {"python", "ready"})

    def test_long_base_video_skips_reverse(self):
        infer.ffmpeg("-f", "lavfi", "-i", "testsrc2=s=128x96:r=25:d=12", "-an",
                     "-c:v", "libx264", self.video)
        self.voice(11.0)
        with patch.object(infer, "predict", side_effect=lambda _w, video, _a, _t, **_kw: video) as fn, \
             patch.object(infer, "ffmpeg", wraps=infer.ffmpeg) as ffmpeg_spy:
            with contextlib.redirect_stdout(io.StringIO()) as output:
                infer.run_job(self.job)
        self.assertEqual(output.getvalue().splitlines()[-1], "LATENTSYNC_SUCCESS")
        self.assertEqual(fn.call_count, 2)
        self.assertFalse(any("reverse" in " ".join(map(str, call.args)) for call in ffmpeg_spy.call_args_list))
        result = infer.probe(self.output)
        self.assertEqual(result["streams"][0]["nb_frames"], "275")
        self.assertTrue(self.video.with_suffix(".done").is_file())
        self.assertFalse(self.video.with_suffix(".run").exists())
        self.assertFalse(self.video.with_suffix(".err").exists())

    def test_a100_profile_single_long_chunk_and_flags(self):
        def fake_predict(work, video, audio, timeout, profile=None):
            self.assertEqual(profile["tier"], "A100")
            self.assertEqual(profile["inference_steps"], 35)
            self.assertFalse(profile["deepcache"])
            return video

        with patch.object(infer, "detect_gpu_profile", return_value=dict(infer.A100_PROFILE)):
            for duration, expected_frames, calls in [(25.0, 625, 1), (60.0, 1500, 2)]:
                with self.subTest(duration=duration), patch.object(infer, "predict", side_effect=fake_predict) as fn:
                    self.voice(duration)
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        infer.run_job(self.job)
                    self.assertEqual(output.getvalue().splitlines()[-1], "LATENTSYNC_SUCCESS")
                    self.assertEqual(fn.call_count, calls)
                    result = infer.probe(self.output)
                    self.assertEqual(int(result["streams"][0]["nb_frames"]), expected_frames)

        # 验证 predict 向子进程传递的 CLI 参数（A100 关闭 DeepCache 且 35 步；L4 保持 DeepCache 且 25 步）
        seen_cmds = []

        def fake_run(cmd, **_kwargs):
            seen_cmds.append(cmd)
            (self.root / "temp").mkdir(exist_ok=True)
            (self.root / "temp/video.mp4").write_bytes(b"v")
            (self.root / "generated.mp4").write_bytes(b"g")
            return subprocess.CompletedProcess(cmd, 0, stdout=b"")

        with patch.object(infer.subprocess, "run", side_effect=fake_run):
            infer.predict(self.root, self.video, self.audio, 10, profile=infer.A100_PROFILE)
            infer.predict(self.root, self.video, self.audio, 10, profile=infer.L4_PROFILE)

        a100_cmd, l4_cmd = seen_cmds
        self.assertIn("35", a100_cmd)
        self.assertIn("1.5", a100_cmd)
        self.assertIn(str(infer.SEED), a100_cmd)
        self.assertNotIn("--enable_deepcache", a100_cmd)
        self.assertIn("25", l4_cmd)
        self.assertIn("--enable_deepcache", l4_cmd)

    def test_16_frame_truncating_upstream_never_drops_frames(self):
        def fake_truncating_predict(work, video, _audio, _timeout, profile=None):
            in_frames = int(infer.probe(video)["streams"][0]["nb_frames"])
            self.assertEqual(in_frames % infer.UNIT_FRAMES, 0)
            kept = (in_frames // infer.UNIT_FRAMES) * infer.UNIT_FRAMES
            out_dir = work / "temp"
            out_dir.mkdir(exist_ok=True)
            silent = out_dir / "video.mp4"
            infer.ffmpeg("-i", video, "-an", "-frames:v", str(kept), "-c:v", "libx264", "-crf", "14", silent)
            (work / "generated.mp4").write_bytes(b"g")
            return silent

        for prof_name, prof in [("L4", infer.L4_PROFILE), ("A100", infer.A100_PROFILE)]:
            for duration, expected_frames in [(0.76, 19), (22.0, 550)]:
                with self.subTest(profile=prof_name, duration=duration), \
                     patch.object(infer, "detect_gpu_profile", return_value=dict(prof)), \
                     patch.object(infer, "predict", side_effect=fake_truncating_predict):
                    self.voice(duration)
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        infer.run_job(self.job)
                    self.assertEqual(output.getvalue().splitlines()[-1], "LATENTSYNC_SUCCESS")
                    result = infer.probe(self.output)
                    self.assertEqual(int(result["streams"][0]["nb_frames"]), expected_frames)

    def test_runner_compiles_and_contains_hd_patches(self):
        code = compile(infer.RUNNER, "<runner>", "exec")
        self.assertIsNotNone(code)
        for token in (
            "_install_hd_latentsync_patches",
            "_build_tight_jaw_alpha",
            "_hd_affine_transform",
            "_hd_paste_surrounding_pixels_back",
            "_hd_restore_video",
            "_hq_write_video",
        ):
            self.assertIn(token, infer.RUNNER)

    def test_predict_does_not_misclassify_onnx_cuda_provider_log_as_gpu_error(self):
        self.voice(0.9)
        onnx_banner = b"Applied providers: ['CUDAExecutionProvider', 'CPUExecutionProvider']\n"
        non_gpu = subprocess.CompletedProcess([], 1, stdout=onnx_banner + b"RuntimeError: Expected tensor shape\n")
        with patch.object(infer.subprocess, "run", return_value=non_gpu):
            with self.assertRaisesRegex(RuntimeError, "LATENTSYNC_INFERENCE_FAILED"):
                infer.predict(self.root, self.video, self.audio, 10)

        for err_msg in (
            onnx_banner + b"torch.cuda.OutOfMemoryError: CUDA out of memory.\n",
            b"RuntimeError: CUDA error: an illegal memory access was encountered\n",
        ):
            with self.subTest(err_msg=err_msg), patch.object(
                infer.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, stdout=err_msg)
            ):
                with self.assertRaisesRegex(RuntimeError, "LATENTSYNC_GPU"):
                    infer.predict(self.root, self.video, self.audio, 10)

    def _build_runner_patch_stubs(self, *, break_pipeline=False):
        class FakeTensor:
            def __init__(self, arr, dtype="float32", device="cuda"):
                self._arr = np.asarray(arr)
                self.dtype = dtype
                self.device = device

            @property
            def shape(self):
                return self._arr.shape

            @property
            def ndim(self):
                return self._arr.ndim

            def detach(self):
                return self

            def cpu(self):
                return self

            def numpy(self):
                return self._arr

            def to(self, *args, **kwargs):
                device = kwargs.get("device", self.device)
                dtype = kwargs.get("dtype", self.dtype)
                if args:
                    if isinstance(args[0], str) and args[0].startswith(("cuda", "cpu")):
                        device = args[0]
                    else:
                        dtype = args[0]
                return FakeTensor(self._arr.copy(), dtype=dtype, device=device)

            def permute(self, *dims):
                return FakeTensor(np.transpose(self._arr, dims), dtype=self.dtype, device=self.device)

            def reshape(self, *shape):
                return FakeTensor(self._arr.reshape(*shape), dtype=self.dtype, device=self.device)

            def unsqueeze(self, dim):
                return FakeTensor(np.expand_dims(self._arr, axis=dim), dtype=self.dtype, device=self.device)

            def squeeze(self, dim=None):
                arr = np.squeeze(self._arr, axis=dim) if dim is not None else np.squeeze(self._arr)
                return FakeTensor(arr, dtype=self.dtype, device=self.device)

            def mean(self, dim=None, keepdim=False):
                return FakeTensor(np.mean(self._arr, axis=dim, keepdims=keepdim), dtype=self.dtype, device=self.device)

            def sum(self, dim=None, keepdim=False):
                dtype = "int64" if self._arr.dtype == np.bool_ else self.dtype
                return FakeTensor(np.sum(self._arr, axis=dim, keepdims=keepdim), dtype=dtype, device=self.device)

            def abs(self):
                return FakeTensor(np.abs(self._arr), dtype=self.dtype, device=self.device)

            def clamp(self, min=None, max=None):
                if self.dtype == "int64" and isinstance(min, float):
                    raise RuntimeError("LongTensor clamp with float min is unsupported")
                return FakeTensor(np.clip(self._arr, min, max), dtype=self.dtype, device=self.device)

            def expand(self, *sizes):
                target = tuple(s if s != -1 else cur for s, cur in zip(sizes, self._arr.shape))
                return FakeTensor(np.broadcast_to(self._arr, target).copy(), dtype=self.dtype, device=self.device)

            def item(self):
                return self._arr.item()

            def __getitem__(self, item):
                if item == (None, None):
                    return FakeTensor(self._arr[None, None], dtype=self.dtype, device=self.device)
                return FakeTensor(self._arr[item], dtype=self.dtype, device=self.device)

            def __add__(self, other):
                val = other._arr if isinstance(other, FakeTensor) else other
                return FakeTensor(self._arr + val, dtype=self.dtype, device=self.device)

            def __radd__(self, other):
                return self.__add__(other)

            def __sub__(self, other):
                val = other._arr if isinstance(other, FakeTensor) else other
                return FakeTensor(self._arr - val, dtype=self.dtype, device=self.device)

            def __rsub__(self, other):
                val = other._arr if isinstance(other, FakeTensor) else other
                return FakeTensor(val - self._arr, dtype=self.dtype, device=self.device)

            def __mul__(self, other):
                val = other._arr if isinstance(other, FakeTensor) else other
                return FakeTensor(self._arr * val, dtype=self.dtype, device=self.device)

            def __rmul__(self, other):
                return self.__mul__(other)

            def __truediv__(self, other):
                val = other._arr if isinstance(other, FakeTensor) else other
                return FakeTensor(self._arr / val, dtype=self.dtype, device=self.device)

            def __gt__(self, other):
                return FakeTensor(self._arr > other, dtype="bool", device=self.device)

            def __lt__(self, other):
                return FakeTensor(self._arr < other, dtype="bool", device=self.device)

            def __and__(self, other):
                return FakeTensor(self._arr & other._arr, dtype="bool", device=self.device)

        torch_mod = types.ModuleType("torch")
        torch_mod.float16 = "float16"
        torch_mod.float32 = "float32"
        torch_mod.float64 = "float64"
        torch_mod.uint8 = "uint8"
        torch_mod.backends = types.SimpleNamespace(
            cuda=types.SimpleNamespace(matmul=types.SimpleNamespace(allow_tf32=False)),
            cudnn=types.SimpleNamespace(allow_tf32=False, benchmark=False),
        )
        torch_mod.set_float32_matmul_precision = lambda _p: None
        torch_mod.is_tensor = lambda obj: isinstance(obj, FakeTensor)
        torch_mod.from_numpy = lambda arr: FakeTensor(np.asarray(arr), dtype=str(np.asarray(arr).dtype))
        torch_mod.ones = lambda shape, device="cuda", dtype="float32": FakeTensor(np.ones(shape, dtype=np.float32), dtype=dtype, device=device)
        torch_mod.zeros = lambda shape, device="cuda", dtype="float32": FakeTensor(np.zeros(shape, dtype=np.float32), dtype=dtype, device=device)
        torch_mod.arange = lambda start, end, device="cuda", dtype="float32": FakeTensor(np.arange(start, end, dtype=np.float32), dtype=dtype, device=device)
        torch_mod.exp = lambda x: FakeTensor(np.exp(x._arr), dtype=x.dtype, device=x.device)
        torch_mod.tanh = lambda x: FakeTensor(np.tanh(x._arr), dtype=x.dtype, device=x.device)

        def fake_pad(x, pad, mode="replicate"):
            pl, pr, pt, pb = pad
            np_mode = "edge" if mode == "replicate" else "constant"
            return FakeTensor(np.pad(x._arr, ((0, 0), (0, 0), (pt, pb), (pl, pr)), mode=np_mode), dtype=x.dtype, device=x.device)

        def fake_conv2d(x, weight, groups=1):
            kh, kw = weight.shape[2], weight.shape[3]
            n, c, h, w = x.shape
            out = np.zeros((n, c, h - kh + 1, w - kw + 1), dtype=np.float32)
            k = weight._arr[:, 0]
            for dy in range(kh):
                for dx in range(kw):
                    out += x._arr[:, :, dy : dy + out.shape[2], dx : dx + out.shape[3]] * k[:, None, None] * 0 + (
                        x._arr[:, :, dy : dy + out.shape[2], dx : dx + out.shape[3]] * k[None, :, None, None]
                        if kh == 1
                        else x._arr[:, :, dy : dy + out.shape[2], dx : dx + out.shape[3]] * k[None, :, None, None]
                    )
            return FakeTensor(out, dtype=x.dtype, device=x.device)

        torch_nn_f = types.ModuleType("torch.nn.functional")
        torch_nn_f.pad = fake_pad
        torch_nn_f.conv2d = fake_conv2d
        torch_nn = types.ModuleType("torch.nn")
        torch_nn.functional = torch_nn_f
        torch_mod.nn = torch_nn

        cv2_mod = types.ModuleType("cv2")
        cv2_mod.INTER_CUBIC = 2
        cv2_mod.INTER_AREA = 3
        cv2_mod.INTER_LINEAR = 1
        cv2_mod.BORDER_REPLICATE = 1
        cv2_mod.BORDER_CONSTANT = 0
        cv2_mod.GaussianBlur = lambda arr, _k, _s: arr
        cv2_mod.resize = lambda arr, size, interpolation=None: np.broadcast_to(
            arr.mean() if arr.ndim == 2 else arr.mean(axis=(0, 1)), (size[1], size[0]) if arr.ndim == 2 else (size[1], size[0], arr.shape[2])
        ).astype(arr.dtype).copy()
        cv2_mod.warpAffine = lambda src, _m, dsize, flags=None, borderMode=None, borderValue=0: np.full(
            (dsize[1], dsize[0], src.shape[2]) if src.ndim == 3 else (dsize[1], dsize[0]),
            64,
            dtype=src.dtype,
        )
        cv2_mod.invertAffineTransform = lambda m: m

        def orig_affine(self, image, *_args, **_kwargs):
            face = FakeTensor(np.full((3, 512, 512), 64, dtype=np.uint8), dtype="uint8", device="cpu")
            box = [0, 0, 210, 280]
            affine_m = FakeTensor(np.array([[1.0, 0.0, 10.0], [0.0, 1.0, 20.0]], dtype=np.float32), dtype="float16", device="cuda")
            return face, box, affine_m

        class ImageProcessor:
            resolution = 512
            affine_transform = orig_affine

        def orig_write_video(*_args, **_kwargs):
            return "orig_write"

        class LipsyncPipeline:
            @staticmethod
            def paste_surrounding_pixels_back(decoded_latents, pixel_values, masks, device, weight_dtype):
                return decoded_latents * masks + pixel_values * (1 - masks)

            def restore_video(self, faces, video_frames, boxes, affine_matrices):
                return "orig_restore"

        if break_pipeline:
            delattr(LipsyncPipeline, "paste_surrounding_pixels_back")

        ls_pkg = types.ModuleType("latentsync")
        ls_utils = types.ModuleType("latentsync.utils")
        ls_ip = types.ModuleType("latentsync.utils.image_processor")
        ls_ip.ImageProcessor = ImageProcessor
        ls_util = types.ModuleType("latentsync.utils.util")
        ls_util.write_video = orig_write_video
        ls_pipes = types.ModuleType("latentsync.pipelines")
        ls_pipe = types.ModuleType("latentsync.pipelines.lipsync_pipeline")
        ls_pipe.LipsyncPipeline = LipsyncPipeline
        ls_pipe.write_video = orig_write_video

        modules = {
            "torch": torch_mod,
            "torch.nn": torch_nn,
            "torch.nn.functional": torch_nn_f,
            "cv2": cv2_mod,
            "latentsync": ls_pkg,
            "latentsync.utils": ls_utils,
            "latentsync.utils.image_processor": ls_ip,
            "latentsync.utils.util": ls_util,
            "latentsync.pipelines": ls_pipes,
            "latentsync.pipelines.lipsync_pipeline": ls_pipe,
        }
        return modules, FakeTensor, orig_affine, orig_write_video

    def test_runner_patches_bind_staticmethod_preserve_fp16_and_avoid_half_install(self):
        patch_src = infer.RUNNER.split('sys.argv = ["scripts.inference"', 1)[0]

        # 1) 正常环境：全部补丁生效、staticmethod 不会多传 self、affine_matrix 保持 float16、write_video 同步替换
        modules, FakeTensor, orig_affine, orig_write = self._build_runner_patch_stubs(break_pipeline=False)
        with patch.dict(sys.modules, modules):
            ns = {}
            exec(compile(patch_src, "<runner-patches>", "exec"), ns)
            ls_pipe = modules["latentsync.pipelines.lipsync_pipeline"]
            ls_ip = modules["latentsync.utils.image_processor"]
            ls_util = modules["latentsync.utils.util"]

            self.assertIsNot(ls_ip.ImageProcessor.affine_transform, orig_affine)
            self.assertIsNot(ls_util.write_video, orig_write)
            self.assertIs(ls_pipe.write_video, ls_util.write_video)

            proc = ls_ip.ImageProcessor()
            img = np.full((720, 1280, 3), 64, dtype=np.uint8)
            _hi_face, box, m_out = proc.affine_transform(img)
            self.assertEqual(box, [0, 0, 512, 512])
            self.assertEqual(m_out.dtype, "float16")

            pipe = ls_pipe.LipsyncPipeline()
            dec = FakeTensor(np.zeros((2, 3, 16, 16), dtype=np.float32), dtype="float16", device="cuda")
            pix = FakeTensor(np.full((2, 3, 16, 16), 0.1, dtype=np.float32), dtype="float16", device="cuda")
            masks = FakeTensor(np.ones((2, 1, 16, 16), dtype=np.float32), dtype="float16", device="cuda")
            out = pipe.paste_surrounding_pixels_back(dec, pix, masks, "cuda", "float16")
            self.assertEqual(out.shape, (2, 3, 16, 16))
            self.assertEqual(out.dtype, "float16")

        # 2) 上游管道不兼容时：不半安装 affine_transform，保持原函数完整不变
        broken_modules, _ft, orig_affine_b, _ow = self._build_runner_patch_stubs(break_pipeline=True)
        with patch.dict(sys.modules, broken_modules):
            ns_broken = {}
            exec(compile(patch_src, "<runner-patches-broken>", "exec"), ns_broken)
            self.assertIs(broken_modules["latentsync.utils.image_processor"].ImageProcessor.affine_transform, orig_affine_b)


if __name__ == "__main__":
    unittest.main()

import csv
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from studio import metrics, pipeline


class MetricsRetentionTest(unittest.TestCase):
    def _sample_meta(self, started: str = "2026-01-01 00:00:00", command: str = "run sb.json") -> dict:
        return {
            "project": "demo",
            "command": command,
            "started": started,
            "git": "abc123",
            "t2i": "t2i_klein",
            "edit": True,
        }

    def _sample_summary(self, total_sec: float = 1.5, video_sec: float | None = None) -> dict:
        stage_sec = {"images": 1.0}
        if video_sec is not None:
            stage_sec["video"] = video_sec
        return {
            "total_sec": total_sec,
            "stage_sec": stage_sec,
            "images": 1,
            "attempts": 1,
            "first_pass": "1/1",
            "avg_image_sec": 1.0,
            "tts_lines": 0,
            "avg_tts_sec": None,
            "i2v_clips": 0,
            "i2v_sec_per_video_sec": None,
        }

    def test_append_history_caps_rows_and_writes_atomically(self):
        with tempfile.TemporaryDirectory() as directory:
            history_path = Path(directory) / "output" / "runs.csv"
            with mock.patch.object(metrics, "HISTORY", history_path):
                for idx in range(5):
                    metrics._append_history(
                        self._sample_meta(started=f"2026-01-01 00:00:0{idx}", command=f"cmd-{idx}"),
                        self._sample_summary(total_sec=float(idx + 1)),
                        "ok",
                        max_rows=3,
                    )

                rows = metrics.read_history()
                self.assertEqual([r["command"] for r in rows], ["cmd-2", "cmd-3", "cmd-4"])
                self.assertEqual([p.name for p in history_path.parent.iterdir()], ["runs.csv"])

                # Failed write leaves existing runs.csv untouched and cleans temp file.
                before_bytes = history_path.read_bytes()
                with mock.patch("studio.metrics.csv.DictWriter.writerows", side_effect=RuntimeError("disk full")):
                    with self.assertRaises(RuntimeError):
                        metrics._append_history(
                            self._sample_meta(started="2026-01-01 00:00:09", command="cmd-fail"),
                            self._sample_summary(),
                            "ok",
                            max_rows=3,
                        )
                self.assertEqual(history_path.read_bytes(), before_bytes)
                self.assertEqual([p.name for p in history_path.parent.iterdir()], ["runs.csv"])

    def test_append_history_migrates_legacy_columns_and_caps(self):
        with tempfile.TemporaryDirectory() as directory:
            history_path = Path(directory) / "output" / "runs.csv"
            history_path.parent.mkdir(parents=True, exist_ok=True)
            with open(history_path, "w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=["time", "project", "status", "command"])
                w.writeheader()
                w.writerow({"time": "2025-12-01 00:00:00", "project": "demo", "status": "ok", "command": "old-1"})
                w.writerow({"time": "2025-12-02 00:00:00", "project": "demo", "status": "ok", "command": "old-2"})

            with mock.patch.object(metrics, "HISTORY", history_path):
                metrics._append_history(
                    self._sample_meta(started="2026-01-01 00:00:00", command="new-3"),
                    self._sample_summary(video_sec=2.3),
                    "ok",
                    max_rows=2,
                )
                with open(history_path, encoding="utf-8", newline="") as f:
                    r = csv.DictReader(f)
                    self.assertEqual(r.fieldnames, metrics.HISTORY_FIELDS)
                    rows = list(r)
                self.assertEqual([row["command"] for row in rows], ["old-2", "new-3"])
                self.assertEqual(rows[0]["video_sec"], "")
                self.assertEqual(rows[1]["video_sec"], "2.3")

    def test_metrics_finish_prunes_project_runs_keeping_newest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root / "output" / "demo"
            runs_root = out / "runs"
            runs_root.mkdir(parents=True)
            history_path = root / "output" / "runs.csv"

            for idx in range(1, 36):
                d = runs_root / f"20260101-0000{idx:02d}"
                d.mkdir()
                (d / "metrics.json").write_text("{}", encoding="utf-8")

            # Non-directories and symlinks must not be deleted by _prune_project_runs.
            stray_file = runs_root / "note.txt"
            stray_file.write_text("keep", encoding="utf-8")
            external_dir = root / "external_dir"
            external_dir.mkdir()
            symlink_dir = runs_root / "19990101-000000-link"
            symlink_dir.symlink_to(external_dir, target_is_directory=True)

            with mock.patch.object(metrics, "HISTORY", history_path), \
                    mock.patch.object(metrics, "_git", return_value="abc"), \
                    mock.patch.object(metrics, "_machine", return_value="mac"), \
                    mock.patch("studio.remote_media.enabled", return_value=False):
                m = metrics.Metrics("demo", out, {"comfy": {}, "qa": {}, "tts": {}, "i2v": {}}, command="run demo")
                m.stamp = "20260101-000036"
                run_dir = m.finish()

            self.assertEqual(run_dir.name, "20260101-000036")
            self.assertTrue((run_dir / "metrics.json").is_file())
            self.assertTrue((run_dir / "report.md").is_file())

            kept_dirs = sorted(d.name for d in runs_root.iterdir() if d.is_dir() and not d.is_symlink())
            self.assertEqual(len(kept_dirs), metrics.MAX_PROJECT_RUNS)
            self.assertEqual(kept_dirs[0], "20260101-000007")
            self.assertEqual(kept_dirs[-1], "20260101-000036")
            self.assertFalse((runs_root / "20260101-000006").exists())
            self.assertTrue(stray_file.is_file())
            self.assertTrue(symlink_dir.is_symlink())
            self.assertTrue(external_dir.is_dir())

            # Defensive no-op checks
            metrics._prune_project_runs(runs_root, keep=0)
            metrics._prune_project_runs(root / "missing-runs", keep=5)
            self.assertEqual(
                len([d for d in runs_root.iterdir() if d.is_dir() and not d.is_symlink()]),
                metrics.MAX_PROJECT_RUNS,
            )

    def test_vlog_export_and_variant_record_video_stage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root / "output" / "vlog"
            (out / "clips").mkdir(parents=True)
            (out / "clips" / "01.mp4").write_bytes(b"clip")
            vdir = out / "variants" / "en"
            vdir.mkdir(parents=True)
            (vdir / "variant.json").write_text(
                json.dumps({"language": "en", "topic": "Morning", "lines": ["Good morning."]}),
                encoding="utf-8",
            )
            history_path = root / "output" / "runs.csv"
            sb = {
                "title": "早安日常",
                "defaults": {"language": "zh", "voice": "Vivian"},
                "packaging": {"generate_cover": False},
                "characters": {},
                "shots": [{"id": 1, "duration": 3, "line": "早上好。"}],
            }
            cfg = {"video": {"fps": 24}, "i2v": {"fps": 24}, "subtitle": {}, "comfy": {}, "qa": {}, "tts": {}}

            def fake_subtitle(timeline, dest_dir, *_args, **_kwargs):
                (Path(dest_dir) / "subtitles.srt").write_text("1\n00:00:00,000 --> 00:00:01,000\nhi\n", encoding="utf-8")

            def fake_apply_packaging(_base, _cues, dest, *_args, **_kwargs):
                Path(dest).write_bytes(b"preview-mp4")

            with mock.patch.object(metrics, "HISTORY", history_path), \
                    mock.patch.object(metrics, "_git", return_value="abc"), \
                    mock.patch.object(metrics, "_machine", return_value="mac"), \
                    mock.patch("studio.remote_media.enabled", return_value=False), \
                    mock.patch("studio.pipeline.vc.make_engine", return_value=None), \
                    mock.patch("studio.pipeline.video.make_clip_from_video", side_effect=lambda c, *_a, **_k: c), \
                    mock.patch("studio.pipeline.video.concat"), \
                    mock.patch("studio.pipeline._subtitle", side_effect=fake_subtitle), \
                    mock.patch("studio.pipeline.packaging.apply_video_packaging", side_effect=fake_apply_packaging), \
                    mock.patch("studio.tts.Voice") as voice_cls, \
                    mock.patch("studio.tts.duration", return_value=1.2):
                voice_cls.return_value.say.side_effect = lambda _t, p, **_kw: Path(p).write_bytes(b"wav")

                m_export = metrics.Metrics("vlog", out, cfg, command="run sb.json --vlog-export")
                pipeline._vlog(sb, out, cfg, m_export, None, False)
                run_export = m_export.finish()
                self.assertIn("video", m_export.summary()["stage_sec"])
                export_data = json.loads((run_export / "metrics.json").read_text(encoding="utf-8"))
                self.assertIn("video", [st["name"] for st in export_data["stages"]])

                m_var = metrics.Metrics("vlog", out, cfg, command="run sb.json --vlog-variant en")
                m_var.stamp = "20260101-000002"
                pipeline._vlog_variant(sb, out, cfg, m_var, "en")
                run_var = m_var.finish()
                self.assertIn("audio", m_var.summary()["stage_sec"])
                self.assertIn("video", m_var.summary()["stage_sec"])
                var_data = json.loads((run_var / "metrics.json").read_text(encoding="utf-8"))
                self.assertEqual([st["name"] for st in var_data["stages"]], ["audio", "video"])

                hist = metrics.read_history()
                self.assertEqual(len(hist), 2)
                self.assertNotEqual(hist[0]["video_sec"], "")
                self.assertNotEqual(hist[1]["video_sec"], "")
                self.assertNotEqual(hist[1]["audio_sec"], "")


if __name__ == "__main__":
    unittest.main()

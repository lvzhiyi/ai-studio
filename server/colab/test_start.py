"""离线检查 Colab 会话的启动、断线恢复和释放。"""

from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


NODE = shutil.which("node")
SESSION = "ai-studio-latentsync"
CHECK = f"ls -s {SESSION} content/{SESSION}"
STOP = f"stop -s {SESSION}"
CLI = """#!/bin/bash
echo "$*" >> "$LOG"
case "$1" in
  usage) echo "Current balance: $BALANCE compute units" ;;
  status)
    if [[ "$STATE" == missing ]]; then
      echo "[colab] Session 'ai-studio-latentsync' not found." >&2
      exit 1
    fi
    echo "$STATE" ;;
  new|stop) exit 0 ;;
  exec)
    case "$CASE" in
      success) echo LATENTSYNC_READY ;;
      disconnect)
        echo '安装隔离环境与 LatentSync 1.6'
        echo 'Connection was lost.' >&2
        exit 1 ;;
      failed) exit 1 ;;
    esac ;;
  ls)
    if [[ "$4" == content ]]; then echo sample_data/; exit 0; fi
    [[ "$4" == content/ai-studio-latentsync ]] || exit 1
    if [[ "$CASE" == success ]]; then echo 'Timed out' >&2; exit 124; fi
    if [[ "$CASE" == failed ]]; then echo stage-failed; exit 0; fi
    if [[ "$CASE" == disconnect && ! -f "$LOG.checked" ]]; then
      echo stage-check
      : > "$LOG.checked"
    else
      echo ready
    fi ;;
  *) exit 2 ;;
esac
"""


@unittest.skipUnless(NODE, "需要 Node.js")
class StartTest(unittest.TestCase):
    def launch(self, case, state="missing", balance="2.00", expected=0, gpu=None):
        with tempfile.TemporaryDirectory() as folder:
            cli = Path(folder) / "colab"
            cli.write_text(CLI, encoding="utf-8")
            cli.chmod(0o700)
            log = Path(folder) / "calls"
            env = {"PATH": folder, "LOG": str(log), "CASE": case, "STATE": state, "BALANCE": balance}
            if gpu is not None:
                env["COLAB_GPU"] = gpu
            # PATH 中只放假 CLI，避免测试意外操作真实账号。
            result = subprocess.run(
                [NODE, "colab/start.mjs"], cwd=Path(__file__).resolve().parents[1],
                env=env,
                capture_output=True, text=True, timeout=40,
            )
            calls = log.read_text().splitlines() if log.exists() else []
            self.assertEqual(result.returncode, expected, (calls, result.stdout, result.stderr))
            return calls

    def test_success_marker_survives_file_api_timeout(self):
        calls = self.launch("success")
        self.assertIn(f"new -s {SESSION} --gpu A100", calls)
        self.assertNotIn(STOP, calls)

    def test_gpu_override_and_validation(self):
        calls = self.launch("success", gpu="l4")
        self.assertIn(f"new -s {SESSION} --gpu L4", calls)
        invalid_calls = self.launch("success", gpu="T4", expected=1)
        self.assertEqual(invalid_calls, [])

    def test_ready_file_without_stdout_marker(self):
        calls = self.launch("silent")
        self.assertIn(CHECK, calls)
        self.assertNotIn(STOP, calls)

    def test_disconnect_while_checking_does_not_repeat_setup(self):
        calls = self.launch("disconnect")
        self.assertGreaterEqual(calls.count(CHECK), 2)
        self.assertEqual(sum(c.startswith("exec ") for c in calls), 1)
        self.assertNotIn(STOP, calls)

    def test_failed_setup_only_stops_new_session(self):
        for state in ("missing", "IDLE"):
            with self.subTest(state=state):
                calls = self.launch("failed", state=state, expected=1)
                self.assertIn(CHECK, calls)
                self.assertEqual(calls.count(STOP), int(state == "missing"))

    def test_no_balance_or_busy_session(self):
        self.assertEqual(self.launch("success", balance="0.00", expected=1), ["usage"])
        self.assertEqual(self.launch("success", state="BUSY", expected=1), ["usage", f"status -s {SESSION}"])


if __name__ == "__main__":
    unittest.main()

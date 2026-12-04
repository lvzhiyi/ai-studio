import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from studio import cli, llm
from studio.web import app as webapp
from tests.test_llm import response, MESSAGES


class ModeTests(unittest.TestCase):
    def setUp(self):
        self.cfg = {"url": "http://localhost:1234/v1", "model": "local", "routing_mode": "local",
                    "cloud": {"enabled": True, "url": "https://cloud.example/v1", "model": "cloud",
                              "vision_model": "vision", "api_key_env": "SELECTOR_TEST_KEY"}}
        self.env = patch.dict(os.environ, {"SELECTOR_TEST_KEY": "fake-key"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_local_failure_never_calls_cloud(self):
        with patch.object(llm.urllib.request, "urlopen", side_effect=[TimeoutError(), response()]) as http:
            with self.assertRaises(llm.LLMError):
                llm.chat(self.cfg, MESSAGES)
            self.assertEqual(http.call_count, 1)

    def test_cloud_skips_local_and_local_model_override(self):
        self.cfg["routing_mode"] = "cloud"
        with patch.object(llm.urllib.request, "urlopen", return_value=response()) as http:
            self.assertEqual(llm.chat(self.cfg, MESSAGES, model="local-override"), "ok")
            req = http.call_args.args[0]
            self.assertEqual(req.full_url, "https://cloud.example/v1/chat/completions")
            self.assertEqual(json.loads(req.data)["model"], "cloud")

    def test_cloud_failure_never_falls_back_to_local(self):
        self.cfg["routing_mode"] = "cloud"
        with patch.object(llm.urllib.request, "urlopen", side_effect=TimeoutError()) as http:
            with self.assertRaises(llm.LLMError):
                llm.chat(self.cfg, MESSAGES)
            self.assertEqual(http.call_count, 1)
            self.assertIn("cloud.example", http.call_args.args[0].full_url)

    def test_availability_obeys_mode(self):
        with patch.object(llm.urllib.request, "urlopen", side_effect=TimeoutError()) as http:
            self.assertFalse(llm.available(self.cfg, vision=True))
            self.cfg["routing_mode"] = "cloud"
            count = http.call_count
            self.assertTrue(llm.available(self.cfg, vision=True))
            self.assertEqual(http.call_count, count)

    def test_api_key_env_mistake_does_not_echo_secret(self):
        self.cfg["cloud"]["api_key_env"] = "sk-private-secret"
        ready, reason = llm.cloud_status(self.cfg)
        self.assertFalse(ready)
        self.assertNotIn("sk-private-secret", reason)

    def test_cli_applies_explicit_mode_without_editing_config(self):
        cfg = {"lmstudio": self.cfg}
        cfg["lmstudio"]["cloud"]["enabled"] = False
        with patch.object(cli, "load_config", return_value=cfg), patch.object(cli, "cmd_plan", return_value=0) as plan:
            self.assertEqual(cli.main(["--llm-mode", "cloud", "plan", "dummy.txt"]), 0)
        self.assertEqual(plan.call_args.args[0]["lmstudio"]["routing_mode"], "cloud")
        self.assertTrue(plan.call_args.args[0]["lmstudio"]["cloud"]["enabled"])


class SettingsTests(unittest.TestCase):
    def test_web_queue_uses_local_mode_without_a_grant(self):
        from studio.web import jobs
        with tempfile.TemporaryDirectory() as directory, patch.object(
                jobs, "JOBS_DIR", Path(directory)/"jobs"), patch.object(jobs.threading.Thread, "start"):
            manager = jobs.JobManager()
            job = manager.submit("plan", ["plan", "test.txt"], "test")
            self.assertEqual(job.argv[:2], ["--llm-mode", "local"])
            restored = jobs.JobManager()
            self.assertEqual(restored.get(job.id).argv[:2], ["--llm-mode", "local"])

    def test_grant_routes_to_server_without_cloud_or_local_fallback(self):
        cfg = {"model": "local", "url": "http://localhost:1234/v1", "routing_mode": "local"}
        with patch.dict(os.environ, {"STUDIO_TEXT_GRANT": "test-grant"}), \
                patch.object(llm.urllib.request, "build_opener") as opener, \
                patch.object(llm.urllib.request, "urlopen") as direct:
            opener.return_value.open.return_value = response()
            self.assertEqual(llm.chat(cfg, MESSAGES), "ok")
            req = opener.return_value.open.call_args.args[0]
            self.assertTrue(req.full_url.endswith("/internal/model-media/text"))
            self.assertEqual(req.get_header("X-studio-grant"), "test-grant")
            opener.return_value.open.side_effect = TimeoutError()
            with self.assertRaises(llm.LLMError):
                llm.chat(cfg, MESSAGES)
            direct.assert_not_called()

    def test_config_api_masks_invalid_key_env(self):
        from starlette.requests import Request
        cfg = {"lmstudio": {"cloud": {"api_key_env": "sk-private-secret"}}}
        with patch.object(webapp, "load_config", return_value=cfg):
            response = asyncio.run(webapp.get_config(Request({"type": "http"})))
        self.assertNotIn(b"sk-private-secret", response.body)
        self.assertEqual(cfg["lmstudio"]["cloud"]["api_key_env"], "sk-private-secret")

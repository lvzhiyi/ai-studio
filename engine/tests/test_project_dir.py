import unittest
from pathlib import Path

from studio.config import ROOT
from studio.pipeline import project_dir


class ProjectDirTest(unittest.TestCase):
    def test_agent_runs_with_the_same_title_are_isolated(self):
        first = Path("storyboards/agent-run-00000000-0000-4000-8000-000000000001.json")
        second = Path("storyboards/agent-run-00000000-0000-4000-8000-000000000002.json")
        first_output = project_dir({"title": "雨夜"}, first)

        self.assertEqual(first_output, ROOT / "output" / "agent" / first.stem)
        self.assertNotEqual(first_output, project_dir({"title": "雨夜"}, second))
        self.assertEqual(first_output, project_dir({"title": "改标题"}, first))

    def test_legacy_storyboard_keeps_its_output_directory(self):
        self.assertEqual(
            project_dir({"title": "雨夜 车站"}, Path("storyboards/example.json")),
            ROOT / "output" / "雨夜_车站",
        )

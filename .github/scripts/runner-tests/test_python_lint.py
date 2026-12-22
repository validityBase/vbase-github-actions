"""Protect the opt-in boundary between caller setup and the default installer."""

from pathlib import Path
import unittest

import yaml

WORKFLOW = Path(__file__).resolve().parents[2] / "workflows/python-lint.yml"
OPT_IN = "use-repository-setup"
LOCAL = "./.github/actions/setup-ci-python"


class PythonLintTests(unittest.TestCase):
    def test_isolate_repository_setup(self):
        workflow = yaml.load(WORKFLOW.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
        inputs = workflow["on"]["workflow_call"]["inputs"]
        self.assertEqual(inputs[OPT_IN]["type"], "boolean")
        self.assertEqual(inputs[OPT_IN]["default"], "false")
        steps = workflow["jobs"]["python-lint"]["steps"]
        checkout, local, credentials, install, lint = steps
        self.assertEqual(
            checkout["with"]["persist-credentials"],
            "${{ !inputs.use-repository-setup }}",
        )
        self.assertEqual(local["uses"], LOCAL)
        self.assertEqual(local["if"], "inputs.use-repository-setup")
        self.assertEqual(
            local["with"]["private-github-token"], "${{ secrets.PRIVATE_GITHUB_TOKEN }}"
        )
        for field in ("requirements-files", "python-version", "require-hashes"):
            self.assertEqual(local["with"][field], "${{ inputs." + field + " }}")
        for step in (credentials, install):
            self.assertEqual(step["if"], "${{ !inputs.use-repository-setup }}")
        self.assertNotIn("secrets.", str(lint))

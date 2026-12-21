"""Exercise the actual hosted selector without credentials or network access."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import yaml

WORKFLOW = Path(__file__).resolve().parents[2] / "workflows/select-runner.yml"
HOSTED = "ubuntu-24.04"
REPO = "example/project"


def route(
    event="pull_request",
    *,
    head=REPO,
    branch="feature",
    author="contributor",
    labels=(),
    actor="contributor",
    ref="refs/heads/main",
    **inputs
):
    job = yaml.safe_load(WORKFLOW.read_text())["jobs"]["select"]
    (step,) = job["steps"]
    assert job["runs-on"] == HOSTED and step["shell"] == "python"
    assert "${{" not in step["run"]
    pr = {
        "head": {"ref": branch, "repo": {"full_name": head} if head else None},
        "user": {"login": author},
        "labels": [{"name": label} for label in labels],
    }
    with tempfile.TemporaryDirectory() as directory:
        payload = Path(directory) / "event.json"
        payload.write_text(
            json.dumps({"pull_request": pr} if event == "pull_request" else {})
        )
        output = Path(directory) / "output"
        env = dict(
            os.environ,
            GITHUB_EVENT_NAME=event,
            GITHUB_EVENT_PATH=str(payload),
            GITHUB_OUTPUT=str(output),
            GITHUB_REPOSITORY=REPO,
            GITHUB_ACTOR=actor,
            GITHUB_REF=ref,
            GROUP="example-ci",
            FIFO="true",
            HOSTED="false",
            PRIORITY="normal",
            READY="false",
        )
        env.update(inputs)
        subprocess.run([sys.executable, "-c", step["run"]], env=env, check=True)
        values = dict(line.split("=", 1) for line in output.read_text().splitlines())
        decision = json.loads(values["route"])
        assert decision == {
            "ci": json.loads(values["ci"]),
            "docker": json.loads(values["docker"]),
            "lane": values["lane"],
        }
        return decision["lane"], decision["ci"], decision["docker"]


def runner(label):
    return {"group": "example-ci", "labels": ["self-hosted", label]}


class SelectionTests(unittest.TestCase):
    def test_workflow_exposes_each_step_output_independently(self):
        workflow = yaml.load(WORKFLOW.read_text(), Loader=yaml.BaseLoader)
        outputs = workflow["on"]["workflow_call"]["outputs"]
        job_outputs = workflow["jobs"]["select"]["outputs"]
        for name in ("route", "ci", "docker", "lane"):
            self.assertEqual(outputs[name]["value"], "${{ jobs.select.outputs." + name + " }}")
            self.assertEqual(job_outputs[name], "${{ steps.route.outputs." + name + " }}")

    def test_normal(self):
        for event in ("pull_request", "workflow_dispatch", "push", "schedule"):
            with self.subTest(event=event):
                self.assertEqual(
                    route(event, READY="true"),
                    ("normal", runner("vbase-ci"), runner("vbase-docker")),
                )

    def test_fifo_disabled_ignores_priority_without_moving_normal_jobs(self):
        for flag in ("", "false"):
            self.assertEqual(
                route(FIFO=flag, labels=["ci:priority"], READY="true"),
                ("", runner("vbase-ci"), runner("vbase-docker")),
            )

    def test_priority(self):
        for request in (
            {"labels": ["CI:Priority"]},
            {"event": "workflow_dispatch", "PRIORITY": "priority"},
        ):
            self.assertEqual(route(**request), ("priority", HOSTED, HOSTED))
            self.assertEqual(
                route(**request, READY="true"),
                ("priority", HOSTED, runner("vbase-docker-priority")),
            )

    def test_bypass_precedes_priority_and_slot_readiness(self):
        for override in (
            {"head": "other/project"},
            {"head": None},
            {"author": "dependabot[bot]"},
            {"actor": "dependabot[bot]"},
            {"event": "push", "ref": "refs/heads/dependabot/pip/example"},
            {"ref": "refs/pull/42/merge", "branch": "dependabot/pip/example"},
            {"HOSTED": "true"},
            {"event": "pull_request_target"},
            {"GROUP": ""},
        ):
            for flag in ("true", "false"):
                with self.subTest(override=override, fifo=flag):
                    self.assertEqual(
                        route(
                            **override, labels=["ci:priority"], READY="true", FIFO=flag
                        ),
                        ("", HOSTED, HOSTED),
                    )

    def test_unrelated_label_and_scheduled_runs_stay_normal(self):
        self.assertEqual(route(labels=["ci:priority-extra"])[0], "normal")
        self.assertEqual(route("schedule", PRIORITY="priority")[0], "normal")

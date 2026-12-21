const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const yaml = require("yaml");
const path = require("node:path");
const test = require("node:test");

const bundle = path.resolve(__dirname, "../dist/index.cjs");
const fixtures = path.join(__dirname, "fixtures");

function run(config = "config.yml", cwd = fixtures) {
  return spawnSync(process.execPath, [bundle, config], { cwd, encoding: "utf8" });
}

test("validates direct and reusable jobs in a synthetic checkout", () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test("action config input runs the same bundle as the CLI", () => {
  const action = yaml.parse(readFileSync(path.resolve(__dirname, "../action.yml"), "utf8"));
  assert.equal(action.runs.using, "node24");
  assert.equal(path.resolve(__dirname, "..", action.runs.main), bundle);
  const result = spawnSync(process.execPath, [bundle], {
    cwd: fixtures, encoding: "utf8", env: { ...process.env, INPUT_CONFIG: "config.yml" },
  });
  assert.equal(result.status, 0, result.stderr);
});

function changedFixture(t, change) {
  const cwd = mkdtempSync(path.join(tmpdir(), "runner-routing-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const read = name => yaml.parse(readFileSync(path.join(fixtures, name), "utf8"));
  const write = (name, value) => writeFileSync(path.join(cwd, name), yaml.stringify(value));
  const workflow = read("demo.yml");
  const config = read("config.yml");
  change(workflow.jobs, config, write, workflow);
  write("demo.yml", workflow);
  write("config.yml", config);
  return run("config.yml", cwd);
}

function matrix(jobs, config) {
  config.workflows["demo.yml"].build = { pool: "ci", "matrix-key": "region.name" };
  jobs.build.strategy = { matrix: { region: [{ name: "east" }, { name: "west" }] } };
  jobs.build.concurrency.group = jobs.build.concurrency.group.replace(
    "github.run_id", "format('{0}-{1}', github.run_id, matrix.region.name)",
  );
}

test("isolates matrix fallbacks and supports a constant FIFO policy", t => {
  const result = changedFixture(t, (jobs, config) => {
    matrix(jobs, config);
    config.fifo = jobs.routing.with.fifo = true;
  });
  assert.equal(result.status, 0, result.stderr);
});

test("allows a condition on an unrelated dependency", t => {
  const result = changedFixture(t, jobs => {
    jobs.prepare = { "runs-on": "ubuntu-latest", steps: [{ run: "echo ready" }] };
    jobs.build.needs = ["routing", "prepare"];
    jobs.build.if = "!cancelled() && needs.prepare.result == 'success'";
  });
  assert.equal(result.status, 0, result.stderr);
});

test("supports a static include-only matrix", t => {
  const result = changedFixture(t, (jobs, config) => {
    matrix(jobs, config);
    jobs.build.strategy.matrix = { include: [{ region: { name: "north" } }] };
  });
  assert.equal(result.status, 0, result.stderr);
});

test("uses the remaining matrix rows after excludes and includes", t => {
  const result = changedFixture(t, (jobs, config) => {
    matrix(jobs, config);
    Object.assign(jobs.build.strategy.matrix, {
      version: [1, 2], exclude: [{ version: 1 }],
      include: [{ region: { name: "north" }, version: 3 }],
    });
  });
  assert.equal(result.status, 0, result.stderr);
});

test("compares the selector and validator pins in the action context", () => {
  for (const [ref, status] of [["a".repeat(40), 0], ["b".repeat(40), 1], ["main", 0]]) {
    const result = spawnSync(process.execPath, [bundle], {
      cwd: fixtures, encoding: "utf8", env: {
        INPUT_CONFIG: "config.yml", GITHUB_ACTION_REPOSITORY: "validityBase/vbase-github-actions",
        GITHUB_ACTION_REF: ref,
      },
    });
    assert.equal(result.status, status, result.stderr);
    if (status) assert.match(result.stderr, /validator pin/);
  }
});

test("rejects a config outside the checkout", () => {
  const result = run(path.join(fixtures, "config.yml"), path.resolve(__dirname, "../src"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path outside checkout/);
});

const mutations = [
  ["routing-dependent guard", j => { j.build.if = "!cancelled() && needs.routing.result == 'success'"; }, /guard.*routing/],
  ["indexed routing-dependent guard", j => { j.build.if = "!cancelled() && Needs['Routing'].outputs.route"; }, /guard.*routing/],
  ["unlisted dependency", (j, c) => { delete c.workflows["demo.yml"].images; }, /images.*inventory/],
  ["unlisted embedded routing read", j => {
    j.extra = { steps: [{ run: "echo ${{ needs['routing'].result }}" }] };
  }, /extra.*inventory/],
  ["unlisted routing read", j => { j.extra = { if: "needs.routing.outputs.route" }; }, /extra.*inventory/],
  ["missing workflow jobs", (j, c, w, workflow) => { delete workflow.jobs; }, /workflow jobs/],
  ["missing routing job", j => { delete j.routing; }, /missing routing job/],
  ["missing listed job", j => { delete j.build; }, /build.*missing workflow job/],
  ["renamed matrix axis", (j, c) => {
    matrix(j, c);
    j.build.strategy.matrix = { renamed: ["north"] };
  }, /matrix-key/],
  ["duplicate matrix values", (j, c) => {
    matrix(j, c);
    j.build.strategy.matrix.region[1].name = "EAST";
  }, /distinct/],
  ["collision across axes", (j, c) => {
    matrix(j, c);
    j.build.strategy.matrix.version = [1, 2];
  }, /distinct/],
  ["empty included matrix value", (j, c) => {
    matrix(j, c);
    j.build.strategy.matrix.include = [{ region: { name: "" } }];
  }, /matrix-key/],
  ["runner requiring a lane", j => {
    j.build["runs-on"] = j.build["runs-on"].replace("fromJSON(needs.routing.outputs.route).ci",
      "fromJSON(needs.routing.outputs.route).lane && fromJSON(needs.routing.outputs.route).ci");
  }, /runner for success/],
  ["invalid runner group", (j, c) => { delete c["runner-group"]; }, /runner-group/],
  ["invalid group prefix", (j, c) => { delete c["group-prefix"]; }, /group-prefix/],
  ["invalid fifo", (j, c) => { c.fifo = null; }, /configure fifo/],
  ["invalid project gate", (j, c) => { delete c.project.repository; }, /configure the project gate/],
  ["empty workflows", (j, c) => { c.workflows = {}; }, /nonempty workflows/],
  ["empty inventory jobs", (j, c) => { c.workflows["demo.yml"] = {}; }, /nonempty jobs/],
  ["invalid pool", (j, c) => { c.workflows["demo.yml"].build = "unknown"; }, /ci or docker/],
  ["unsupported reusable job", j => { j.lint.uses = "./other.yml"; }, /python-lint/],
  ["missing guard", j => { delete j.build.if; }, /job condition/],
  ["guard on a step", j => { j.build.steps[0].if = j.build.if; j.build.if = "true"; }, /cancelled/],
  ["guard bypassed by OR", j => { j.build.if = "!cancelled() || github.event_name == 'push'"; }, /cancelled/],
  ["missing selector dependency", j => { j.build.needs = "other"; }, /need routing/],
  ["wrong pool", j => { j.build["runs-on"] = j.images["runs-on"]; }, /runner for success/],
  ["wrong lint runner", j => { j.lint.with["runner-config"] = '"ubuntu-24.04"'; }, /runner for success/],
  ["wrong group", j => { j.build.concurrency.group = j.images.concurrency.group; }, /concurrency.group/],
  ["wrong queue", j => { j.build.concurrency.queue = "single"; }, /concurrency.queue/],
  ["selector group mismatch", j => { j.routing.with["runner-group"] = "unused"; }, /runner-group/],
  ["missing repository gate", j => { j.routing.if = "vars.EXAMPLE_ENABLED == 'true'"; }, /project opt-in/],
  ["missing variable gate", j => { j.routing.if = "github.repository == 'example\/widgets'"; }, /project opt-in/],
  ["wrong FIFO variable", j => { j.routing.with.fifo = "${{ vars.WRONG == 'true' }}"; }, /FIFO switch/],
  ["mutable selector pin", j => { j.routing.uses = j.routing.uses.replace(/@.*/, "@main"); }, /full SHA/],
  ["inconsistent selector pins", (j, c, write) => {
    write("other.yml", { jobs: j });
    c.workflows["other.yml"] = { build: "ci" };
    j.routing.uses = j.routing.uses.replace(/@.*/, "@" + "b".repeat(40));
  }, /inconsistent selector pin/],
  ["colliding matrix fallbacks", (j, c) => {
    matrix(j, c);
    j.build.concurrency.group = j.build.concurrency.group.replace("format('{0}-{1}', github.run_id, matrix.region.name)", "github.run_id");
  }, /concurrency.group/],
  ["stale route after failure", j => {
    j.build["runs-on"] = j.build["runs-on"].replace("needs.routing.result == 'success' && ", "");
  }, /runner for failure/],
  ["legacy runner fallback", j => {
    j.build["runs-on"] = j.build["runs-on"].replace("|| 'ubuntu-24.04'", "|| needs.routing.outputs.ci && fromJSON(needs.routing.outputs.ci) || 'ubuntu-24.04'");
  }, /runner for success/],
  ["one-sided legacy Docker fallback", j => {
    j.images["runs-on"] = j.images["runs-on"].replace("|| 'ubuntu-24.04'", "|| needs.routing.outputs.docker && !needs.routing.outputs.ci && fromJSON(needs.routing.outputs.docker) || 'ubuntu-24.04'");
  }, /runner for success/],
  ["legacy lane fallback", j => {
    j.build.concurrency.group = j.build.concurrency.group.replace("|| github.run_id", "|| needs.routing.outputs.lane || github.run_id");
  }, /concurrency.group/],
];
for (const [name, change, reason] of mutations) {
  test("rejects " + name, t => {
    const result = changedFixture(t, change);
    assert.equal(result.status, 1, "mutation passed");
    assert.match(result.stderr, reason);
  });
}

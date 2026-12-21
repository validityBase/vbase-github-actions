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
  change(workflow.jobs, config, write);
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

const mutations = [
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

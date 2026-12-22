const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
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
    cwd: fixtures, encoding: "utf8", env: {
      INPUT_CONFIG: "config.yml", GITHUB_ACTION_REPOSITORY: "validityBase/vbase-github-actions",
      GITHUB_ACTION_REF: "a".repeat(40),
    },
  });
  assert.equal(result.status, 0, result.stderr);
});

function changedFixture(t, change) {
  const cwd = mkdtempSync(path.join(tmpdir(), "runner-routing-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const read = name => yaml.parse(readFileSync(path.join(fixtures, name), "utf8"));
  const write = (name, value) => {
    mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    writeFileSync(path.join(cwd, name), yaml.stringify(value));
  };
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
    jobs.build.needs = ["Routing", "prepare"];
    jobs.build.concurrency["cancel-in-progress"] = false;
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

test("requires matching immutable pins in action mode regardless of owner case", () => {
  const repo = "validityBase/vbase-github-actions";
  const pin = "a".repeat(40);
  for (const [repository, ref, status] of [
    [repo, pin, 0], [repo.toLowerCase(), pin.toUpperCase(), 0], [repo, "b".repeat(40), 1],
    [repo.toLowerCase(), "b".repeat(40), 1], [repo, "main", 1], [repo, "", 1],
    ["", pin, 1], ["other/actions", pin, 1],
  ]) {
    const result = spawnSync(process.execPath, [bundle], {
      cwd: fixtures, encoding: "utf8", env: {
        INPUT_CONFIG: "config.yml", GITHUB_ACTION_REPOSITORY: repository,
        GITHUB_ACTION_REF: ref,
      },
    });
    assert.equal(result.status, status, result.stderr);
    if (status) assert.match(result.stderr, /validator pin/);
  }
});

test("ignores unrelated workflows and supports literal run ID lookups", t => {
  const result = changedFixture(t, (jobs, config, write) => {
    write(".github/workflows/other.yml", { jobs: { audit: { steps: [{ run: "echo select-runner.yml" }] } } });
    jobs.build.concurrency.group = jobs.build.concurrency.group.replace("github.run_id", "github['run_id']");
  });
  assert.equal(result.status, 0, result.stderr);
});

test("allows a literal case-insensitive routing dependency in a runner expression", t => {
  const result = changedFixture(t, jobs => {
    jobs.build["runs-on"] = jobs.build["runs-on"].replaceAll("needs.routing", "Needs['Routing']");
  });
  assert.equal(result.status, 0, result.stderr);
});

test("checks workflow directory containment before discovering callers", t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "runner-routing-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["config.yml", "demo.yml"]) {
    writeFileSync(path.join(cwd, file), readFileSync(path.join(fixtures, file)));
  }
  mkdirSync(path.join(cwd, ".github"));
  symlinkSync(fixtures, path.join(cwd, ".github/workflows"));
  const result = run("config.yml", cwd);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path outside checkout/);
});

test("rejects a config outside the checkout", () => {
  const result = run(path.join(fixtures, "config.yml"), path.resolve(__dirname, "../src"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path outside checkout/);
});

const mutations = [
  ["event-specific runner", j => {
    j.build["runs-on"] = j.build["runs-on"].replace("needs.routing.result", "github.event_name == 'schedule' && 'unexpected' || needs.routing.result");
  }, /github.run_id/],
  ["indexed event-specific queue", j => {
    j.build.concurrency.group = j.build.concurrency.group.replace("github.run_id", "GitHub['event_name'] == 'push' && 'normal' || github.run_id");
  }, /github.run_id/],
  ["whole GitHub context", j => {
    j.lint.with["runner-config"] = j.lint.with["runner-config"].replace("needs.routing.result", "contains(toJSON(github), 'schedule') && 'bad' || needs.routing.result");
  }, /github.run_id/],
  ["dynamic GitHub property", j => {
    j.build.concurrency.group = j.build.concurrency.group.replace("github.run_id", "github[format('run_{0}', 'id')]");
  }, /github.run_id/],
  ["runner from a different dependency", j => {
    j.build["runs-on"] = j.build["runs-on"].replace("needs.routing.result", "needs.prepare.outputs.choice || needs.routing.result");
  }, /only needs.routing/],
  ["reusable runner from a different dependency", j => {
    j.lint.with["runner-config"] = j.lint.with["runner-config"].replace("needs.routing.result",
      "needs['prepare'].outputs.choice || needs.routing.result");
  }, /only needs.routing/],
  ["group from a different dependency", j => {
    j.build.concurrency.group = j.build.concurrency.group.replace("github.run_id", "needs.prepare.outputs.group || github.run_id");
  }, /only needs.routing/],
  ["whole needs context for runner choice", j => {
    j.build["runs-on"] = j.build["runs-on"].replace("needs.routing.result",
      "contains(toJSON(needs), 'prepare') && 'unexpected' || needs.routing.result");
  }, /only needs.routing/],
  ["wildcard dependency lookup for group", j => {
    j.build.concurrency.group = j.build.concurrency.group.replace("github.run_id",
      "contains(needs.*.result, 'unused') && 'unexpected' || github.run_id");
  }, /only needs.routing/],
  ["computed dependency lookup for runner", j => {
    j.build["runs-on"] = j.build["runs-on"].replaceAll("needs.routing", "needs[format('{0}', 'routing')]");
  }, /only needs.routing/],
  ["unlisted workflow", (j, c, write) => {
    write(".github/workflows/missing.yaml", { jobs: { choose: j.routing } });
  }, /missing.yaml.*inventory/],
  ["unlisted mutable selector", (j, c, write) => {
    write(".github/workflows/extra.yml", { jobs: { routing: { uses: j.routing.uses.replace(/@.*/, "@main") } } });
  }, /extra.yml.*inventory/],
  ["extra selector in listed file", j => { j.other = j.routing; }, /other.*inventory/],
  ["case-variant unlisted dependency", j => { j.extra = { needs: ["Routing"] }; }, /extra.*inventory/],
  ["success-dependent guard", j => { j.build.if = "!cancelled() && success()"; }, /success/i],
  ["failure-dependent guard", j => { j.build.if = "!cancelled() && !failure()"; }, /failure/i],
  ["queue cancellation", j => { j.build.concurrency["cancel-in-progress"] = true; }, /cancel-in-progress/],
  ["conditional queue cancellation", j => {
    j.build.concurrency["cancel-in-progress"] = "${{ github.event_name == 'push' }}";
  }, /cancel-in-progress/],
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
  ["hosted runner for a ready Docker priority slot", j => {
    const docker = "fromJSON(needs.routing.outputs.route).docker";
    j.images["runs-on"] = j.images["runs-on"].replace(docker,
      `(${docker}.labels[1] == 'vbase-docker-priority' && 'ubuntu-24.04' || ${docker})`);
  }, /runner for success/],
  ["normal lane when priority Docker is hosted", j => {
    const route = "fromJSON(needs.routing.outputs.route)";
    j.images.concurrency.group = j.images.concurrency.group.replace(route + ".lane",
      `(${route}.lane == 'priority' && ${route}.docker == 'ubuntu-24.04' && 'normal' || ${route}.lane)`);
  }, /concurrency.group for success/],
  ["shared lane for hosted bypass", j => {
    const route = "fromJSON(needs.routing.outputs.route)";
    j.build.concurrency.group = j.build.concurrency.group.replace(route + ".lane",
      `(${route}.ci == 'ubuntu-24.04' && !${route}.lane && 'normal' || ${route}.lane)`);
  }, /concurrency.group for success/],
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

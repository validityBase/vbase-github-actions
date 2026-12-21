import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { parse } from "yaml";

const hosted = "ubuntu-24.04";
const selector = /^validityBase\/vbase-github-actions\/\.github\/workflows\/select-runner\.yml@[0-9a-f]{40}$/;
const statusFunctions = ["cancelled", "success", "failure", "always"].map(name => ({
  name, minArgs: 0, maxArgs: 0,
}));

function loadYaml(file) {
  const relative = path.relative(realpathSync("."), realpathSync(file));
  assert(!relative.startsWith(".." + path.sep) && relative !== "..", "path outside checkout");
  return parse(readFileSync(file, "utf8"));
}

function parseExpression(source, contexts) {
  return new Parser(new Lexer(source).lex().tokens, contexts, statusFunctions).parse();
}

function condition(value) {
  assert.equal(typeof value, "string", "expected a job condition");
  return value.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
}

function hasCancellationGuard(node) {
  if (node.group) return hasCancellationGuard(node.group);
  if (node.operator?.lexeme === "&&") return node.args.some(hasCancellationGuard);
  return node.operator?.lexeme === "!" && node.expr.functionName?.lexeme.toLowerCase() === "cancelled";
}

function evaluate(source, context) {
  const expression = parseExpression(source, Object.keys(context));
  const result = new Evaluator(expression, JSON.parse(JSON.stringify(context), data.reviver)).evaluate();
  return JSON.parse(JSON.stringify(result, data.replacer));
}

function template(value, context) {
  assert.equal(typeof value, "string", "expected a workflow expression");
  const parts = value.split(/\$\{\{([\s\S]*?)\}\}/g);
  if (parts.length === 3 && !parts[0] && !parts[2]) return evaluate(parts[1], context);
  return parts.map((part, i) => i % 2 ? evaluate(part, context) : part).join("");
}

function checkSelector(job, config) {
  assert.match(job.uses, selector, "pin select-runner.yml by full SHA");
  assert.equal(job.with["runner-group"], config["runner-group"], "runner-group");
  for (const flag of ["true", "false", ""]) {
    if (typeof config.fifo === "boolean") {
      assert.equal(job.with.fifo, config.fifo, "constant FIFO setting");
    } else {
      assert.equal(template(job.with.fifo, { vars: { [config.fifo]: flag } }), flag === "true", "FIFO switch");
    }
    if (config.project) {
      const { variable, repository } = config.project;
      for (const name of [repository, "other/fork"]) {
        const context = { vars: { [variable]: flag }, github: { repository: name } };
        assert.equal(evaluate(condition(job.if), context), flag === "true" && name === repository, "project opt-in");
      }
    }
  }
}

function decisions(group) {
  const runner = label => ({ group, labels: ["self-hosted", label] });
  const normal = { ci: runner("vbase-ci"), docker: runner("vbase-docker") };
  return [
    { ...normal, lane: "normal" },
    { ...normal, lane: "" },
    { ci: hosted, docker: runner("vbase-docker-priority"), lane: "priority" },
    { ci: hosted, docker: hosted, lane: "priority" },
    { ci: hosted, docker: hosted, lane: "" },
  ];
}

function* routingCases(group) {
  const routes = decisions(group);
  for (const route of routes) {
    yield { result: "success", outputs: { route: JSON.stringify(route) }, expected: route };
  }

  // GitHub can suppress outputs individually. Even a full set of legacy
  // outputs cannot establish that an atomic decision reached the caller.
  const [normal] = routes;
  const ci = JSON.stringify(normal.ci);
  const docker = JSON.stringify(normal.docker);
  const lane = normal.lane;
  for (const outputs of [{}, { ci }, { docker }, { lane }, { ci, docker },
    { ci, lane }, { docker, lane }, { ci, docker, lane }, { route: "" }]) {
    yield { result: "success", outputs };
  }
  for (const result of ["failure", "skipped"]) {
    yield { result, outputs: {} };
    yield { result, outputs: { route: JSON.stringify(normal), ci, docker, lane } };
  }
}

function checkJob(job, settings, config) {
  const pool = typeof settings === "string" ? settings : settings.pool;
  const matrixKey = settings["matrix-key"];
  assert(["ci", "docker"].includes(pool), "expected ci or docker");
  assert.equal(Boolean(matrixKey), Boolean(job.strategy?.matrix), "configure the matrix fallback key");
  assert([job.needs].flat().includes("routing"), "job must need routing");
  const guard = parseExpression(condition(job.if), ["github", "needs", "vars", "inputs"]);
  assert(hasCancellationGuard(guard), "job if must require !cancelled()");
  assert.equal(job.concurrency?.queue, "max", "concurrency.queue");
  let value = job["runs-on"];
  if (job.uses) {
    assert.match(job.uses, /^validityBase\/vbase-github-actions\/\.github\/workflows\/python-lint\.yml@/);
    value = job.with["runner-config"];
  }
  for (const { result, outputs, expected } of routingCases(config["runner-group"])) {
    for (const runId of ["101", "202"]) {
      for (const leg of matrixKey ? ["east", "west"] : [""]) {
        const matrix = matrixKey ? matrixKey.split(".").reduceRight((child, key) => ({ [key]: child }), leg) : {};
        const context = { needs: { routing: { result, outputs } }, github: { run_id: runId }, matrix };
        const target = template(value, context);
        assert.deepEqual(job.uses ? JSON.parse(target) : target, expected?.[pool] ?? hosted, "runner for " + result);
        const suffix = expected?.lane || [runId, leg].filter(Boolean).join("-");
        assert.equal(template(job.concurrency.group, context), config["group-prefix"] + pool + "-" + suffix, "concurrency.group for " + result);
      }
    }
  }
}

function entries(mapping, label) {
  assert(mapping && typeof mapping === "object" && !Array.isArray(mapping) && Object.keys(mapping).length, "expected nonempty " + label);
  return Object.entries(mapping);
}

function main() {
  const config = loadYaml(process.argv[2] || process.env.INPUT_CONFIG);
  for (const key of ["runner-group", "group-prefix"]) assert.equal(typeof config[key], "string", key);
  assert(typeof config.fifo === "boolean" || (typeof config.fifo === "string" && config.fifo.length), "configure fifo");
  if (config.project) assert(config.project.variable && config.project.repository, "configure the project gate");
  let pin;
  for (const [file, settings] of entries(config.workflows, "workflows")) {
    let location = file;
    try {
      const { jobs } = loadYaml(file);
      checkSelector(jobs.routing, config);
      pin ??= jobs.routing.uses;
      assert.equal(jobs.routing.uses, pin, "inconsistent selector pin");
      for (const [name, workload] of entries(settings, "jobs")) {
        location = file + " / " + name;
        checkJob(jobs[name], workload, config);
      }
    } catch (error) {
      throw new Error(location + ": " + error.message);
    }
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

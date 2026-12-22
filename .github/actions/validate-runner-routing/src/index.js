import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { parse } from "yaml";

// Keep quoted closing braces inside the expression.
const expressions = /\$\{\{((?:'[^']*'|[^'}]|}(?!}))*?)}}/g;
const hosted = "ubuntu-24.04";
const sharedRepository = "validitybase/vbase-github-actions";
const selector = /^([^/]+\/[^/]+)\/\.github\/workflows\/select-runner\.yml@(.+)$/;
const fullSha = /^[0-9a-f]{40}$/i;

function selectorRef(job) {
  const match = selector.exec(job?.uses);
  return match?.[1].toLowerCase() === sharedRepository ? match[2] : undefined;
}

const statusFunctions = ["cancelled", "success", "failure", "always"].map(name => ({
  name, minArgs: 0, maxArgs: 0,
}));

function checkoutPath(file) {
  const target = realpathSync(file);
  const relative = path.relative(realpathSync("."), target);
  assert(!relative.startsWith(".." + path.sep) && relative !== "..", "path outside checkout");
  return target;
}

function loadYaml(file) {
  return parse(readFileSync(checkoutPath(file), "utf8"));
}

function parseExpression(source, contexts, functions = statusFunctions) {
  return new Parser(new Lexer(source).lex().tokens, contexts, functions).parse();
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

function needsRouting(job) {
  return [job.needs].flat().some(name => typeof name === "string" && name.toLowerCase() === "routing");
}

// Only a named, unrelated dependency is safe to gate on. An aggregate or
// dynamic lookup can include the selector as well.
function readsRouting(source, allowAggregate = false) {
  const { tokens } = new Lexer(source).lex();
  return tokens.some(({ lexeme }, i) => {
    if (lexeme.toLowerCase() !== "needs" || tokens[i - 1]?.lexeme === ".") return false;
    const operator = tokens[i + 1]?.lexeme;
    const key = tokens[i + 2];
    if (operator === "." && key?.lexeme !== "*") return key?.lexeme.toLowerCase() === "routing";
    if (operator === "[" && typeof key?.value === "string" && tokens[i + 3]?.lexeme === "]") {
      return key.value.toLowerCase() === "routing";
    }
    return !allowAggregate;
  });
}

// Unlisted jobs can use needs for their own dependencies. Look for an
// explicit routing reference in job/step conditions and embedded expressions.
function referencesRouting(value, field) {
  if (typeof value === "string" && /needs/i.test(value) && /routing/i.test(value)) {
    if (field === "if") return readsRouting(condition(value), true);
    for (const [, source] of value.matchAll(expressions)) {
      if (readsRouting(source, true)) return true;
    }
    return false;
  }
  return value && typeof value === "object" &&
    Object.entries(value).some(([key, child]) => referencesRouting(child, key));
}

function evaluate(source, context) {
  const expression = parseExpression(source, Object.keys(context));
  const result = new Evaluator(expression, JSON.parse(JSON.stringify(context), data.reviver)).evaluate();
  return JSON.parse(JSON.stringify(result, data.replacer));
}

function template(value, context) {
  assert.equal(typeof value, "string", "expected a workflow expression");
  const parts = value.split(expressions);
  if (parts.length === 3 && !parts[0] && !parts[2]) return evaluate(parts[1], context);
  return parts.map((part, i) => i % 2 ? evaluate(part, context) : part).join("");
}

const routingContextKeys = new Map([["github", "run_id"], ["needs", "routing"]]);

function checkRoutingAccess(node) {
  const subject = node.index ? ungroup(node.expr) : node;
  const context = subject.name?.lexeme.toLowerCase();
  const allowed = routingContextKeys.get(context);
  if (allowed) {
    // A bare context, wildcard or computed key cannot identify an allowed literal.
    const key = node.index && ungroup(node.index).literal?.value;
    assert(typeof key === "string" && key.toLowerCase() === allowed, `only ${context}.${allowed} is allowed`);
    return;
  }
  for (const child of [node.expr, node.index, node.group, node.left, node.right, ...(node.args ?? [])]) {
    if (child) checkRoutingAccess(child);
  }
}

function ungroup(node) {
  while (node.group) node = node.group;
  return node;
}

function checkSelector(job, config) {
  assert(fullSha.test(selectorRef(job)), "pin select-runner.yml by full SHA");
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

function matrixLegs(strategy, key) {
  if (!key) return [{ matrix: {}, leg: "" }];
  const { include = [], exclude = [], ...axes } = strategy.matrix;
  const names = Object.keys(axes);
  let rows = names.length ? [{}] : [];
  for (const [name, values] of Object.entries(axes)) {
    assert(Array.isArray(values) && rows.length * values.length <= 256, "expected a static matrix of at most 256 legs");
    rows = rows.flatMap(row => values.map(value => ({ ...row, [name]: value })));
  }
  rows = rows.filter(row => !exclude.some(rule =>
    Object.entries(rule).every(([name, value]) => isDeepStrictEqual(row[name], value))));
  const extra = [];
  for (const addition of include) {
    let matched = false;
    rows = rows.map(row => {
      if (names.some(name => Object.hasOwn(addition, name) && !isDeepStrictEqual(row[name], addition[name]))) return row;
      matched = true;
      return { ...row, ...addition };
    });
    if (!matched) extra.push(addition);
  }
  const legs = [...rows, ...extra].map(matrix => {
    const value = key.split(".").reduce((parent, name) => parent?.[name], matrix);
    assert(["string", "number", "boolean"].includes(typeof value) &&
      String(value).trim() && !String(value).includes("${{"), "matrix-key must identify a nonempty static value");
    return { matrix, leg: String(value) };
  });
  assert(legs.length && new Set(legs.map(({ leg }) => leg.toLowerCase())).size === legs.length,
    "matrix-key must identify distinct legs");
  return legs;
}

function checkJob(job, settings, config) {
  const pool = typeof settings === "string" ? settings : settings.pool;
  const matrixKey = settings["matrix-key"];
  assert(["ci", "docker"].includes(pool), "expected ci or docker");
  assert.equal(Boolean(matrixKey), Boolean(job.strategy?.matrix), "configure the matrix fallback key");
  assert(needsRouting(job), "job must need routing");
  const source = condition(job.if);
  assert(!readsRouting(source), "job guard must be independent of routing");
  // success() and failure() depend on the selector as well as other needs.
  const allowed = statusFunctions.filter(({ name }) => name === "always" || name === "cancelled");
  const guard = parseExpression(source, ["github", "needs", "vars", "inputs"], allowed);
  assert(hasCancellationGuard(guard), "job if must require !cancelled()");
  assert.equal(job.concurrency?.queue, "max", "concurrency.queue");
  if (Object.hasOwn(job.concurrency, "cancel-in-progress")) {
    assert.equal(job.concurrency["cancel-in-progress"], false, "cancel-in-progress must be false");
  }
  let value = job["runs-on"];
  if (job.uses) {
    assert.match(job.uses, /^validityBase\/vbase-github-actions\/\.github\/workflows\/python-lint\.yml@/);
    value = job.with["runner-config"];
  }
  for (const field of [value, job.concurrency.group]) {
    assert.equal(typeof field, "string", "expected a workflow expression");
    for (const [, expression] of field.matchAll(expressions)) {
      checkRoutingAccess(parseExpression(expression, ["needs", "github", "matrix"]));
    }
  }
  const legs = matrixLegs(job.strategy, matrixKey);
  for (const { result, outputs, expected } of routingCases(config["runner-group"])) {
    for (const runId of ["101", "202"]) {
      for (const { matrix, leg } of legs) {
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

function checkWorkflowInventory(files) {
  const directory = ".github/workflows";
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(checkoutPath(directory), { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() || !/\.ya?ml$/.test(entry.name)) continue;
    if (files.has(checkoutPath(file))) continue;
    const jobs = loadYaml(file)?.jobs ?? {};
    for (const [name, job] of Object.entries(jobs)) {
      assert(!selectorRef(job), file + " / " + name + " missing from routing inventory");
    }
  }
}

function main() {
  const config = loadYaml(process.argv[2] || process.env.INPUT_CONFIG);
  for (const key of ["runner-group", "group-prefix"]) assert.equal(typeof config[key], "string", key);
  assert(typeof config.fifo === "boolean" || (typeof config.fifo === "string" && config.fifo.length), "configure fifo");
  if (config.project) assert(config.project.variable && config.project.repository, "configure the project gate");
  let pin;
  const workflows = entries(config.workflows, "workflows");
  for (const [file, settings] of workflows) {
    let location = file;
    try {
      const jobs = loadYaml(file)?.jobs;
      const workflowJobs = entries(jobs, "workflow jobs");
      assert(jobs.routing, "missing routing job");
      checkSelector(jobs.routing, config);
      const ref = selectorRef(jobs.routing).toLowerCase();
      pin ??= ref;
      assert.equal(ref, pin, "inconsistent selector pin");
      for (const [name, job] of workflowJobs) {
        assert(name === "routing" || !selectorRef(job), name + " selector missing from routing inventory");
      }
      for (const [name, workload] of entries(settings, "jobs")) {
        location = file + " / " + name;
        assert(Object.hasOwn(jobs, name) && jobs[name], "missing workflow job");
        checkJob(jobs[name], workload, config);
      }
      location = file;
      for (const [name, job] of workflowJobs) {
        if (name === "routing" || Object.hasOwn(settings, name)) continue;
        assert(!needsRouting(job) && !referencesRouting(job),
          name + " missing from routing inventory");
      }
    } catch (error) {
      throw new Error(location + ": " + error.message);
    }
  }
  checkWorkflowInventory(new Set(workflows.map(([file]) => checkoutPath(file))));
  if (!process.argv[2]) {
    const repo = process.env.GITHUB_ACTION_REPOSITORY;
    const ref = process.env.GITHUB_ACTION_REF;
    assert(repo?.toLowerCase() === sharedRepository && fullSha.test(ref) && ref.toLowerCase() === pin,
      "validator pin must use the shared repository and match the full selector SHA");
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

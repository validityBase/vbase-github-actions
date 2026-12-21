const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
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

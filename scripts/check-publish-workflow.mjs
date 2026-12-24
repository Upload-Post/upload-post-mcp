#!/usr/bin/env node
/**
 * Publishing rights stay in a job that only handles the finished package, and
 * every action is pinned to a commit.
 * Usage: node scripts/check-publish-workflow.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")
  .replace(/(^|\s)#.*$/gm, "");
const [head, build, publish] = workflow.split(/^ {2}(?:build|publish):\n/m);

const uses = workflow.match(/uses: .*/g);
assert.ok(uses.length > 0);
for (const line of uses) assert.match(line, /@[0-9a-f]{40}\s*$/, "every action is pinned to a commit");

assert.doesNotMatch(head, /permissions:/, "permissions are set per job");
assert.match(build, /permissions:\n {6}contents: read\n {4}\S/, "the build job has read-only access");
assert.doesNotMatch(build, /secrets\.|github\.token/, "the build job has no secrets");

assert.match(publish, /id-token: write/);
assert.doesNotMatch(publish, /actions\/checkout|npx |npm (ci|install|run|test|pack)/, "the publish job runs no project code");
for (const line of publish.match(/npm publish .*/g)) assert.match(line, /--ignore-scripts/);

console.log("check-publish-workflow: ok");

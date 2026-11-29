// A release push with no hosting set up ends green with a notice; a manual "Run workflow" with no hosting fails red (#451).
// The shell of each deploy file's missing-secret branch is run for real, for both starters.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const read = (p) => readFileSync(join(root, p), "utf8");

/** The `run: |` script of the step whose line contains `marker`, de-indented. */
function stepScript(text, marker) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.includes(marker));
  assert.ok(at >= 0, `step "${marker}" exists`);
  const run = lines.findIndex((l, i) => i > at && /^\s*run: \|\s*$/.test(l));
  const indent = lines[run + 1].match(/^\s*/)[0].length;
  const out = [];
  for (let i = run + 1; i < lines.length && (lines[i].trim() === "" || lines[i].match(/^\s*/)[0].length >= indent); i++) out.push(lines[i].slice(indent));
  return out.join("\n");
}

function bash(script, env) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-"));
  const out = join(dir, "output");
  writeFileSync(out, "release=true\n");
  const r = spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, output: readFileSync(out, "utf8") };
}

test("web: no deploy hook is green with a notice on a release push, red when run by hand", () => {
  const script = stepScript(read("packs/web/starter/.github/workflows/deploy.yml"), "name: Tell Render to deploy");
  const push = bash(script, { HOOK: "", GITHUB_EVENT_NAME: "push" });
  assert.equal(push.status, 0);
  assert.match(push.stdout, /::notice::Not deployed/);
  const manual = bash(script, { HOOK: "", GITHUB_EVENT_NAME: "workflow_dispatch" });
  assert.equal(manual.status, 1);
  assert.match(manual.stdout, /::error::Not deployed/);
});

test("static site: no Cloudflare secrets skips the release on a push, fails when run by hand", () => {
  const text = read("packs/static-site/starter/.github/workflows/deploy.yml");
  const whole = stepScript(text, "name: Was this a release?");
  const from = whole.indexOf('if [ "$(grep release=');
  assert.ok(from > 0, "the missing-secret check exists");
  const check = whole.slice(from);
  const env = { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" };
  const push = bash(check, { ...env, GITHUB_EVENT_NAME: "push" });
  assert.equal(push.status, 0);
  assert.match(push.stdout, /::notice::Not deployed/);
  assert.match(push.output.trim().split("\n").at(-1), /^release=false$/);
  const manual = bash(check, { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" });
  assert.equal(manual.status, 1);
  assert.match(manual.stdout, /::error::Not deployed/);
});

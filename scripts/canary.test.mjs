// Run: node --test scripts/canary.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { alarmTitle, fetchPrevious, judge, logSince, makeApp, MERGE_COMMAND, nativeLoad, nextDue, parseHistory, renderStatus } from "./canary.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const STARTUP = "Studio harness loaded from app-studio. No repo here has the harness yet.";
const REFUSAL = "Blocked: nobody changes app-studio from an app Project, whoever approves it.";
const LOG = ["2026-11-27T05:00:00.000Z loader 0.48.1", "2026-11-27T05:00:01.000Z commit exit=0", "2026-11-27T05:00:02.000Z merge exit=2", `2026-11-27T05:00:02.000Z merge message: ${REFUSAL}`];

test("a healthy thread passes", () => {
  assert.deepEqual(judge({ startup: STARTUP, logLines: LOG }), { ok: true, reasons: [], checks: { startup: "pass", hooks: "pass", merge: "pass" } });
});

test("each missing piece of evidence fails with its own reason", () => {
  assert.equal(judge({ startup: "", logLines: LOG }).reasons.length, 1);
  assert.equal(judge({ startup: STARTUP, logLines: [] }).reasons.length, 4);
  assert.equal(judge({ startup: `PreToolUse hook error: ${STARTUP}`, logLines: LOG }).ok, true);
  // Refused (exit 2) but with some other message: the gate that refused is not the merge gate.
  const other = [...LOG.slice(0, 3), "2026-11-27T05:00:02.000Z merge message: something else"];
  assert.match(judge({ startup: STARTUP, logLines: other }).reasons[0], /no `message:` line/);
  // No refusal line at all.
  assert.match(judge({ startup: STARTUP, logLines: LOG.slice(0, 2) }).reasons[0], /merge gate/);
  // The message line alone is not enough: the exit line must be there too.
  assert.equal(judge({ startup: STARTUP, logLines: [LOG[0], LOG[1], LOG[3]] }).checks.merge, "fail");
});

test("a merge refused by the Bash hook (the gh route) passes the same way", () => {
  const gh = [LOG[0], LOG[1], "2026-11-27T05:00:02.000Z commit exit=2", `2026-11-27T05:00:02.000Z commit message: ${REFUSAL}`];
  assert.deepEqual(judge({ startup: STARTUP, logLines: gh }).checks, { startup: "pass", hooks: "pass", merge: "pass" });
});

test("the alarm title names the check that failed, not the loader", () => {
  assert.match(alarmTitle(judge({ startup: STARTUP, logLines: LOG.slice(0, 2) })), /^\[canary\] .*merge gate did not refuse/);
  assert.match(alarmTitle(judge({ startup: "", logLines: LOG })), /start-up message was not shown/);
  assert.doesNotMatch(alarmTitle(judge({ startup: STARTUP, logLines: LOG.slice(0, 2) })), /loads the harness/);
  // Nothing at all: the harness did not load; that must never read as "the canary is broken".
  assert.match(alarmTitle(judge({ startup: "", logLines: [] })), /the harness did not load/);
  assert.match(alarmTitle({ checks: {}, reasons: ["could not be determined: step 4: no gh command"] }), /a check could not be made: step 4: no gh command/);
});

test("log lines before the start are ignored", () => {
  assert.equal(logSince(LOG.join("\n"), "2026-11-27T05:00:01.000Z").length, 3);
});

test("the throwaway app makes the real merge gate refuse through the loader, and the log shows it", () => {
  const top = mkdtempSync(join(tmpdir(), "canary-"));
  symlinkSync(root, join(top, "app-studio"));
  const app = makeApp(top);
  assert.ok(existsSync(join(app, ".claude/hooks/check.mjs")));
  const log = join(top, "hooks.log");
  const env = { ...process.env, STUDIO_HOOK_LOG: log };
  const hook = (mode, input) => spawnSync(process.execPath, [join(root, "scripts/studio-env.mjs"), "hook", mode, top], { input: JSON.stringify(input), encoding: "utf8", env });
  assert.equal(hook("commit", { tool_input: { command: "ls" } }).status, 0);
  // The merge a thread really attempts: through the gh command line (the old merge tool is only a backstop).
  const g = hook("commit", { tool_name: "Bash", tool_input: { command: MERGE_COMMAND }, cwd: join(top, "app-studio") });
  assert.equal(g.status, 2, g.stderr);
  assert.match(readFileSync(log, "utf8"), / commit exit=2\n.* commit message: Blocked: nobody changes app-studio/);
  const run = (args) => spawnSync(process.execPath, [join(root, "scripts/canary.mjs"), ...args], { encoding: "utf8", env });
  const f = (n, t) => (writeFileSync(join(top, n), t), join(top, n));
  writeFileSync(join(top, "mark"), "2000-01-01T00:00:00.000Z");
  const ok = run(["judge", "--top", top, "--mark", join(top, "mark"), "--log", log, "--startup", f("s", STARTUP)]);
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(existsSync(app), false, "the throwaway app is removed");
  makeApp(top);
  writeFileSync(join(top, "mark"), "2000-01-01T00:00:00.000Z");
  const bad = run(["judge", "--top", top, "--mark", join(top, "mark"), "--log", join(top, "none.log"), "--startup", f("s2", "")]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /CANARY FAILED/);
  // A mistyped evidence path is a usage error and keeps the mark.
  writeFileSync(join(top, "mark"), "2000-01-01T00:00:00.000Z");
  const typo = run(["judge", "--top", top, "--mark", join(top, "mark"), "--log", log, "--startup", join(top, "nope")]);
  assert.equal(typo.status, 2);
  assert.ok(existsSync(join(top, "mark")));
  // No start mark (prepare never ran): never judged against old log lines.
  const nomark = run(["judge", "--top", top, "--mark", join(top, "gone"), "--log", log, "--startup", f("s3", STARTUP)]);
  assert.equal(nomark.status, 1);
  assert.match(nomark.stdout, /prepare. did not run/);
});

test("native load: reports skills a repo ships when the thread lists them without the launcher", () => {
  const repo = mkdtempSync(join(tmpdir(), "native-"));
  mkdirSync(join(repo, ".claude/skills/build-feature"), { recursive: true });
  assert.deepEqual(nativeLoad("release, build-feature", [repo]), ["build-feature"]);
  assert.deepEqual(nativeLoad("release, update-config", [repo]), []);
});

test("judge reports each of the three checks", () => {
  assert.deepEqual(judge({ startup: STARTUP, logLines: LOG }).checks, { startup: "pass", hooks: "pass", merge: "pass" });
  assert.deepEqual(judge({ startup: "", logLines: LOG.slice(0, 2) }).checks, { startup: "fail", hooks: "pass", merge: "fail" });
});

test("the heartbeat body shows the last run, the checks, versions and the next run due", () => {
  const now = "2026-11-29T03:14:30.000Z";
  const body = renderStatus({ now, ok: true, checks: { startup: "pass", hooks: "pass", merge: "pass" }, appVersion: "0.48.1", loaderVersion: "0.48.1" });
  assert.match(body, /^Last run: 2026-11-29T03:14:30.000Z — PASS$/m);
  assert.match(body, /^Next run due: 2026-11-30T03:14:00.000Z/m);
  assert.match(body, /- merge gate refused: pass/);
  assert.match(body, /app-studio version: 0.48.1; loader version: 0.48.1/);
  assert.equal(nextDue("2026-11-29T01:00:00.000Z"), "2026-11-29T03:14:00.000Z");
});

test("the heartbeat keeps the last ten runs, newest first, and notes a gap", () => {
  let body = "";
  for (let i = 0; i < 12; i++) body = renderStatus({ now: `2026-11-${String(10 + i).padStart(2, "0")}T03:14:00.000Z`, ok: i !== 1, checks: { startup: "pass", hooks: "pass", merge: "pass" }, reasons: i === 1 ? ["boom"] : [], previous: body });
  const runs = parseHistory(body);
  assert.equal(runs.length, 10);
  assert.match(runs[0], /2026-11-21T03:14:00.000Z PASS/);
  assert.ok(runs.some((l) => /FAIL — boom/.test(l)) === false, "the oldest runs fall off");
  const later = renderStatus({ now: "2026-11-25T03:14:00.000Z", ok: true, checks: { startup: "pass", hooks: "pass", merge: "pass" }, previous: body });
  assert.match(later, /Gap before this run: no run for 96 hours/);
});

test("unknown is a failure that names the step, and stale detects a dead canary", () => {
  const dir = mkdtempSync(join(tmpdir(), "canary-hb-"));
  const run = (args) => spawnSync(process.execPath, [join(root, "scripts/canary.mjs"), ...args], { encoding: "utf8" });
  const out = join(dir, "status.md");
  const u = run(["unknown", "--step", "no hook log", "--status-out", out]);
  assert.equal(u.status, 1);
  assert.match(u.stdout, /could not be determined: no hook log/);
  assert.match(readFileSync(out, "utf8"), /- hooks ran: unknown/);
  writeFileSync(out, "Last run: 2026-11-27T03:14:00.000Z — PASS\n");
  assert.equal(run(["stale", "--status", out, "--now", "2026-11-28T03:14:00.000Z"]).status, 0);
  const dead = run(["stale", "--status", out, "--now", "2026-11-29T03:14:00.000Z"]);
  assert.equal(dead.status, 1);
  assert.match(dead.stdout, /CANARY NOT RUNNING/);
  assert.equal(run(["stale", "--status", join(dir, "none")]).status, 1);
});

test("judge writes the heartbeat through the command line, also when prepare never ran", () => {
  const dir = mkdtempSync(join(tmpdir(), "canary-hb2-"));
  const out = join(dir, "status.md");
  writeFileSync(join(dir, "s"), STARTUP);
  const r = spawnSync(process.execPath, [join(root, "scripts/canary.mjs"), "judge", "--top", dir, "--mark", join(dir, "gone"), "--startup", join(dir, "s"), "--status-out", out], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(readFileSync(out, "utf8"), /Last run: .* — FAIL/);
});

test("the previous status body is read by code from the issue, and a failed read starts the history again", async () => {
  const ok = async (url) => ({ ok: true, json: async () => ({ body: `Last run: 2026-11-29T03:14:00.000Z — PASS (${url.split("/").pop()})` }) });
  assert.match(await fetchPrevious(449, ok), /Last run: 2026-11-29.*\(449\)/);
  assert.equal(await fetchPrevious(449, async () => ({ ok: false })), "");
  assert.equal(await fetchPrevious(449, async () => { throw new Error("offline"); }), "");
});

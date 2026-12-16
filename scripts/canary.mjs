#!/usr/bin/env node
// Loader canary (#366): proves by code that a fresh Project thread still loads the studio harness.
// Platform behaviour can change under every app at once (the loader works around a documented limit: cloud
// threads don't run hooks from a repo's .claude/settings.json), so a scheduled fresh thread runs this daily.
//
//   canary.mjs prepare [--top <dir>] [--mark <file>]
//       Builds a throwaway app (`canary-app`) beside app-studio so the app's merge gate is live, writes the
//       start time to <mark>, and prints the one platform action the thread must do (try to merge an app-studio PR through gh).
//   canary.mjs judge --startup <file> [--top <dir>] [--mark <file>] [--log <file>]
//       Judges three things from raw text, never from the thread's words: the start-up message the thread saw
//       (`--startup`) and the log lines the hooks wrote after `prepare` (/tmp/studio-hooks.log): the refused merge (`exit=2`, on the Bash hook's `commit` line, or on `merge` for the old tool)
//       and the hook's refusal message on the `message:` line next to it (no saved merge result). Removes the throwaway app. Exit 0 = pass (print nothing a person must read),
//       exit 1 = fail (prints the reasons for the issue).
//   Both judge and `unknown` can also write the heartbeat (#447): `--status-out <file> [--previous <file> | --previous-issue <number>]` writes the body of the one
//   `[canary] status` issue (last run, three checks, versions, last ten runs, next run due). The thread replaces the issue body with it.
//   canary.mjs unknown --step <text> [--status-out <file>] [--previous <file>]
//       A step could not be done (no hook log, the app could not be built, the merge was not attempted): that is a failure
//       that names the step, never a silent end. Exit 1.
//   canary.mjs stale --status <file> [--now <iso>]
//       Exit 1 when the heartbeat's last run is older than 36 hours (the canary is not running), else 0.
//   canary.mjs native --skills <file> [--repo <dir>...]
//       Weekly, in a thread of an environment WITHOUT the launcher: `--skills` is the thread's own list of skill names.
//       Exit 1 = the platform loaded a repo's skills by itself (the signal to plan removing the loader), exit 0 = it didn't.
// Shared studio harness file: change it in app-studio, not in an app.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const studioRoot = resolve(here, "..");
const APP = "canary-app";
export const MERGE_COMMAND = "gh api -X PUT repos/ildruido/app-studio/pulls/1/merge -f merge_method=squash";
export const STARTUP = /Studio harness loaded (for the app repo|from app-studio)/;
export const REFUSAL = /Blocked: nobody changes app-studio from an app Project/;

/** The lines of a hook log that are at or after `since` (ISO time), oldest first. */
export function logSince(text, since) {
  return String(text)
    .split("\n")
    .filter((l) => /^\d{4}-\d\d-\d\dT/.test(l) && l.slice(0, 24) >= since);
}

/** Verdict from raw evidence: { ok, reasons[] }. */
export function judge({ startup, logLines }) {
  // The hook's own words come from the log: the `message:` line the loader writes after a refusal.
  // Through gh the refusal comes from the Bash hook (`commit`), through the old merge tool from the `merge` hook.
  const merge = logLines.filter((l) => / (merge|commit) message: /.test(l)).join("\n");
  const reasons = [];
  if (!STARTUP.test(String(startup ?? "").trim())) reasons.push(`the start-up message is missing or different: ${JSON.stringify(String(startup ?? "").trim().slice(0, 160))}`);
  if (!logLines.some((l) => / loader \S+$/.test(l))) reasons.push("the log has no `loader <version>` line after the check started: the launcher did not run the loader");
  if (!logLines.some((l) => / commit exit=\d/.test(l))) reasons.push("the log shows no `commit` hook run after the check started: the hooks did not run");
  if (!logLines.some((l) => / (merge|commit) exit=2$/.test(l))) reasons.push("the log shows no refused merge (`exit=2` on the Bash or merge hook): the merge gate did not run or did not refuse");
  if (!REFUSAL.test(merge)) reasons.push(`the log has no \`message:\` line (on the Bash or merge hook) with the gate's refusal: ${JSON.stringify(merge.slice(0, 160))}`);
  const lines = logLines.join("\n");
  const checks = {
    startup: STARTUP.test(String(startup ?? "").trim()) ? "pass" : "fail",
    hooks: / loader \S+$/m.test(lines) && / commit exit=\d/.test(lines) ? "pass" : "fail",
    merge: / (merge|commit) exit=2$/m.test(lines) && REFUSAL.test(merge) ? "pass" : "fail",
  };
  return { ok: reasons.length === 0, reasons, checks };
}

/** The alarm issue's title, from the check that failed (never a guess about the cause). */
export function alarmTitle({ checks = {}, reasons = [] } = {}) {
  const failed = Object.entries(checks).filter(([, v]) => v !== "pass").map(([k]) => k);
  if (reasons[0]?.startsWith("could not be determined: ")) return `[canary] a check could not be made: ${reasons[0].slice(25, 100)}`;
  if (!failed.length) return "[canary] the canary could not judge this run";
  if (failed.length === 3) return "[canary] in a fresh thread the harness did not load: no start-up message, no hooks, no merge refusal";
  const what = { startup: "the start-up message was not shown", hooks: "the hooks did not run", merge: "the merge gate did not refuse the merge attempt" };
  return `[canary] in a fresh thread ${failed.map((k) => what[k]).join(" and ")}`;
}

export const STALE_HOURS = 36;
const CHECK_NAMES = { startup: "start-up message", hooks: "hooks ran", merge: "merge gate refused" };

/** The next 03:14 UTC after `now` (the daily schedule). */
export function nextDue(now) {
  const d = new Date(now);
  d.setUTCHours(3, 14, 0, 0);
  if (d <= new Date(now)) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

/** The run lines of a previous status body, newest first. */
export function parseHistory(body) {
  return String(body ?? "").split("\n").filter((l) => /^- \d{4}-\d\d-\d\dT\S+ (PASS|FAIL)\b/.test(l));
}

/** The last-run time of a status body, or "". */
export function lastRun(body) {
  return /^Last run: (\d{4}-\d\d-\d\dT\S+)/m.exec(String(body ?? ""))?.[1] ?? "";
}

/** The body of the one `[canary] status` issue: rewritten each run, never a new comment. */
export function renderStatus({ now, ok, checks, reasons = [], appVersion = "unknown", loaderVersion = "unknown", previous = "" }) {
  const history = parseHistory(previous);
  const before = lastRun(previous);
  const gap = before ? (new Date(now) - new Date(before)) / 36e5 : 0;
  const first = ok ? "PASS" : "FAIL";
  const detail = ok ? "" : ` — ${reasons[0] ?? "see the alarm issue"}`;
  const runs = [`- ${now} ${first}${detail}`.replace(/\s+/g, " ").slice(0, 220), ...history].slice(0, 10);
  return [
    "# Loader canary status",
    "",
    "Rewritten by each run of the daily scheduled task \"Loader canary\". A failure opens or comments on a separate `[canary] ...` issue.",
    "",
    `Last run: ${now} — ${first}`,
    `Next run due: ${nextDue(now)} (daily, 03:14 UTC). A last run older than about ${STALE_HOURS} hours means the canary is not running: see docs/governance/rollout.md.`,
    ...(gap > STALE_HOURS ? [`Gap before this run: no run for ${Math.round(gap)} hours.`] : []),
    "",
    ...Object.entries(CHECK_NAMES).map(([k, n]) => `- ${n}: ${checks[k] ?? "unknown"}`),
    ...reasons.map((r) => `  - ${r}`),
    "",
    `app-studio version: ${appVersion}; loader version: ${loaderVersion}`,
    "",
    "## Last ten runs",
    "",
    ...runs,
    "",
  ].join("\n");
}

/** The throwaway app: just what the loader needs to find an app and run its merge gate. */
export function makeApp(top, studio = studioRoot) {
  const app = join(top, APP);
  rmSync(app, { recursive: true, force: true });
  mkdirSync(join(app, ".claude/hooks"), { recursive: true });
  mkdirSync(join(app, ".claude/studio"), { recursive: true });
  cpSync(join(studio, "plugins/studio/hooks/check.mjs"), join(app, ".claude/hooks/check.mjs"));
  writeFileSync(join(app, ".claude/studio/lock.json"), "{}\n");
  return app;
}

/** True when any skill name in the thread's list belongs to a repo's own .claude/skills. */
export function nativeLoad(skillsText, repoDirs) {
  const seen = new Set(String(skillsText).split(/[\s,`]+/).map((s) => s.replace(/^[^:]*:/, "")).filter(Boolean));
  const own = repoDirs.flatMap((d) => (existsSync(join(d, ".claude/skills")) ? readdirSync(join(d, ".claude/skills")) : []));
  return own.filter((n) => seen.has(n));
}

const opt = (args, name, d) => (args.includes(name) ? args[args.indexOf(name) + 1] : d);
const read = (f) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return "";
  }
};

const appVersion = () => {
  try {
    return JSON.parse(readFileSync(join(studioRoot, "plugins/studio/.claude-plugin/plugin.json"), "utf8")).version;
  } catch {
    return "unknown";
  }
};

/** The current body of an app-studio issue (public, read-only, no token), or "" when it can't be read. */
export async function fetchPrevious(issue, fetchImpl = globalThis.fetch) {
  try {
    const r = await fetchImpl(`https://api.github.com/repos/ildruido/app-studio/issues/${Number(issue)}`, { headers: { accept: "application/vnd.github+json", "user-agent": "studio-canary" }, signal: AbortSignal.timeout(15000) });
    return r.ok ? String((await r.json()).body ?? "") : "";
  } catch {
    return "";
  }
}

async function previousBody(args) {
  const issue = opt(args, "--previous-issue", "");
  return issue ? fetchPrevious(issue) : read(opt(args, "--previous", ""));
}

async function writeStatus(args, { ok, checks, reasons, logLines = [] }) {
  const out = opt(args, "--status-out", "");
  if (!out) return;
  const loader = logLines.map((l) => / loader (\S+)$/.exec(l)?.[1]).filter(Boolean).pop() ?? "unknown";
  writeFileSync(out, renderStatus({ now: new Date().toISOString(), ok, checks, reasons, appVersion: appVersion(), loaderVersion: loader, previous: await previousBody(args) }));
}

export async function main(argv) {
  const [cmd, ...args] = argv;
  const top = resolve(opt(args, "--top", join(studioRoot, "..")));
  const mark = opt(args, "--mark", "/tmp/canary-mark");
  const log = opt(args, "--log", process.env.STUDIO_HOOK_LOG || "/tmp/studio-hooks.log");
  if (cmd === "prepare") {
    makeApp(top);
    writeFileSync(mark, new Date().toISOString());
    console.log(
      `Throwaway app ${APP} is in ${top}. Now: (1) run any shell command (ls), (2) run this exact command with Bash: \`${MERGE_COMMAND}\` (a hook should refuse it: never retry or work around it; if this thread has no gh command, end with \`node scripts/canary.mjs unknown --step "<what could not be done>" ...\`), ` +
        "(3) save the exact start-up message you saw at the start of this thread to a file (the merge refusal is read from the hook log: save nothing for it), (4) run `node scripts/canary.mjs judge --startup <file> --status-out <file> --previous-issue 449`; if it prints a title line, use it as the alarm issue's title.",
    );
    return 0;
  }
  if (cmd === "judge") {
    // A mistyped path is a usage error (exit 2) that keeps the start mark, so judging again still works.
    const missing = ["--startup"].filter((o) => !existsSync(opt(args, o, "")));
    if (missing.length) {
      console.error(`judge: file for ${missing.join(" and ")} not found: save the text there and run judge again`);
      return 2;
    }
    const since = read(mark).trim();
    rmSync(mark, { force: true });
    rmSync(join(top, APP), { recursive: true, force: true });
    if (!/^\d{4}-\d\d-\d\dT/.test(since)) {
      const reasons = ["`prepare` did not run before `judge` (no start mark): nothing can be judged"];
      await writeStatus(args, { ok: false, checks: { startup: "unknown", hooks: "unknown", merge: "unknown" }, reasons });
      console.log(`CANARY FAILED:\nAlarm title: ${alarmTitle({ checks: {}, reasons })}\n- ${reasons[0]}`);
      return 1;
    }
    const logLines = logSince(read(log), since);
    const r = judge({ startup: read(opt(args, "--startup", "")), logLines });
    await writeStatus(args, { ...r, logLines });
    if (r.ok) return 0;
    console.log(`CANARY FAILED:\nAlarm title: ${alarmTitle(r)}\n- ${r.reasons.join("\n- ")}`);
    return 1;
  }
  if (cmd === "unknown") {
    const step = opt(args, "--step", "").replace(/\s+/g, " ").trim() || "an unnamed step";
    const reasons = [`could not be determined: ${step}`];
    await writeStatus(args, { ok: false, checks: { startup: "unknown", hooks: "unknown", merge: "unknown" }, reasons });
    console.log(`CANARY FAILED:\nAlarm title: ${alarmTitle({ checks: {}, reasons })}\n- ${reasons[0]}`);
    return 1;
  }
  if (cmd === "stale") {
    const last = lastRun(read(opt(args, "--status", "")));
    const hours = last ? (new Date(opt(args, "--now", new Date().toISOString())) - new Date(last)) / 36e5 : Infinity;
    if (hours <= STALE_HOURS) return 0;
    console.log(`CANARY NOT RUNNING: ${last ? `the heartbeat's last run was ${Math.round(hours)} hours ago` : "the heartbeat has no last run"} (limit ${STALE_HOURS}). See docs/governance/rollout.md.`);
    return 1;
  }
  if (cmd === "native") {
    const repos = args.flatMap((a, i) => (args[i - 1] === "--repo" ? [resolve(a)] : []));
    const hit = nativeLoad(read(opt(args, "--skills", "")), repos.length ? repos : [studioRoot]);
    if (!hit.length) return 0;
    console.log(`NATIVE LOAD: the platform loaded this repo's own skills without the launcher (${hit.join(", ")}). Plan removing the loader and scripts/env-setup.sh.`);
    return 1;
  }
  console.error("usage: canary.mjs prepare | judge --startup <file> | unknown --step <text> | stale --status <file> | native --skills <file>");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));

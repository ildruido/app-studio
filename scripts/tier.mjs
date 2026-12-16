#!/usr/bin/env node
// The tier part of the required `check`: sets a PR's tier from what it changes, by the approval model (GOVERNANCE section 5).
// The classes, the kinds of change and their files live in scripts/approval-model.mjs, the one table the rulebook shows too.
//   owner  : the App-Studio Owner must OK it (label `owner-ok`) before `check` can pass.
//   review : an independent review must approve it (label `review-ok`; the Owner's `owner-ok` counts too).
//   live   : app-facing files; automatic: merges when green, after the studio-scratch branch live check.
//   auto   : automatic: merges when green. A file of no known kind and a change of any size are automatic too.
// A thread can only raise a tier (labels `tier:owner`, `tier:review`), never lower it. The repo variable ALL_NEED_OWNER=true sends every
// PR to `owner`.
// CI runs this file as it is on the base branch, so a PR cannot lower its own tier by editing it.
//   node scripts/tier.mjs --base origin/main        (env: LABELS = JSON array, ALL_NEED_OWNER)
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { CLASSES, KINDS, RAISE_LABELS, TIER_RANK, acceptedLabels, approvalBlock, classOfTier, kindById, tierOf } from "./approval-model.mjs";

const GOVERNANCE = "docs/GOVERNANCE.md";
const KNOWN_OTHER = [/^docs\//, /^README\.md$/, /^CHANGELOG\.md$/, /^releases\/[^/]+\.json$/, /^releases\/unreleased\/[^/]+\.json$/, /^scripts\/[^/]+\.test\.mjs$/];
const TEST_FILE = /(^|\/)[^/]*\.(test|spec)\.[cm]?[jt]sx?$|^tests?\//;
const MAX_WORDS = 30;

// Words that carry a rule. A change to any of them (added or removed), or to any number, is not "wording only".
const RULE_WORD =
  /^(must|never|always|only|not|no|none|nothing|nobody|cannot|unless|except|without|instead|before|after|requir\w*|ok|okay|approv\w*|merg\w*|auto-merg\w*|tier\w*|check\w*|test\w*|verif\w*|live|owner|coordinator\w*|thread\w*|decid\w*|should|shall)$|n't$|\d/;

const normalize = (w) =>
  w.toLowerCase().replace(/’/g, "'").replace(/'s$/, "").replace(/^[^a-z0-9]+|[^a-z0-9']+$/g, "");

function lineKind(line) {
  if (/^\s*```/.test(line)) return "fence";
  const h = /^(#{1,6})\s/.exec(line);
  if (h) return `h${h[1].length}`;
  if (/^\s*[-*+]\s/.test(line)) return `bullet${line.search(/\S/)}`;
  if (/^\s*\d+[.)]\s/.test(line)) return `num${line.search(/\S/)}`;
  if (/^\s*\|/.test(line)) return "row";
  if (/^\s*>/.test(line)) return "quote";
  return line.trim() === "" ? "blank" : "p";
}

/** Word-level difference between two texts: the removed and the added words. */
function wordDiff(a, b) {
  const x = a.split(/\s+/).filter(Boolean);
  const y = b.split(/\s+/).filter(Boolean);
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const m = x.slice(s, x.length - e);
  const n = y.slice(s, y.length - e);
  if (m.length * n.length > 4e7) return null; // too large to compare: treat as a big change
  const w = n.length + 1;
  const dp = new Uint16Array((m.length + 1) * w);
  for (let i = m.length - 1; i >= 0; i--)
    for (let j = n.length - 1; j >= 0; j--)
      dp[i * w + j] = m[i] === n[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
  const removed = [];
  const added = [];
  let i = 0;
  let j = 0;
  while (i < m.length || j < n.length) {
    if (i < m.length && j < n.length && m[i] === n[j]) { i++; j++; }
    else if (j >= n.length || (i < m.length && dp[(i + 1) * w + j] >= dp[i * w + j + 1])) removed.push(m[i++]);
    else added.push(n[j++]);
  }
  return { removed, added };
}

/** Is the change from `before` to `after` wording only? Returns { ok, words, reason }. */
export function wordingOnly(before, after) {
  const kinds = (t) => t.split("\n").map(lineKind).join(",");
  if (kinds(before) !== kinds(after))
    return { ok: false, words: 0, reason: "a heading, list item, table row or paragraph was added, removed or moved" };
  // A line that exists in both texts but in a different order was moved.
  const [bl, al] = [before.split("\n"), after.split("\n")];
  const [bs, as] = [new Set(bl), new Set(al)];
  const keep = (lines, other) => lines.filter((l) => l.trim() && other.has(l)).join("\n");
  if (keep(bl, as) !== keep(al, bs)) return { ok: false, words: 0, reason: "a line was moved" };
  const d = wordDiff(before, after);
  if (!d) return { ok: false, words: 0, reason: "too many words changed" };
  const changed = [...d.removed, ...d.added];
  const rule = changed.map(normalize).filter((w) => RULE_WORD.test(w));
  if (rule.length) return { ok: false, words: changed.length, reason: `a rule word or number changed (${[...new Set(rule)].join(", ")})` };
  if (changed.length > MAX_WORDS) return { ok: false, words: changed.length, reason: `${changed.length} words changed (limit ${MAX_WORDS})` };
  return { ok: true, words: changed.length, reason: "" };
}

const count = (text, re) => (text ? (text.match(re) ?? []).length : 0);
const TEST_CASE = /^\s*(test|it)(\.\w+)*\s*\(/gm;
// A skipped test: test.skip( / it.todo( / describe.skip(, or node:test's option { skip: ... } / { todo: ... }.
const SKIPPED = /^\s*(test|it|describe)\.(skip|todo)\s*\(|[{,]\s*(skip|todo)\s*:/gm;

/** A changelog line that asks someone to do a manual step (not "No **App action**" or "**App action:** none"). */
export function addsAction(line) {
  for (const m of line.matchAll(/(\bno\s+)?\*\*(App|Admin) action(:\*\*|\*\*:?)\s*(none\b)?/gi)) if (!m[1] && !m[4]) return true;
  return false;
}

/**
 * Pure core.
 *   changed   : paths changed by the PR (deleted files included)
 *   before/after(path) : file text at the base / now, or null
 *   addedChangelog : lines added to CHANGELOG.md
 *   labels, allNeedOwner
 * Returns { tier, reasons, kinds }: every reason starts with the tier it asks for; kinds are the approval-model ids that were raised.
 */
export function classify({ changed, before, after, addedChangelog = [], labels = [], allNeedOwner = false }) {
  let tier = "auto";
  const reasons = [];
  const kinds = new Set();
  const push = (t, why) => {
    if (TIER_RANK[t] > TIER_RANK[tier]) tier = t;
    reasons.push(`${t}: ${why}`);
  };
  // Every change is one kind of the approval model, and the model alone says which tier that kind is.
  const raise = (id, why) => {
    kinds.add(id);
    push(tierOf(kindById(id)), why);
  };

  if (allNeedOwner) push("owner", "ALL_NEED_OWNER is on, every PR waits for the App-Studio Owner");
  for (const [label, t] of Object.entries(RAISE_LABELS)) if (labels.includes(label)) push(t, `the PR carries the ${label} label`);

  for (const f of changed) {
    const k = KINDS.find((x) => x.paths?.some((re) => re.test(f)));
    if (k?.id === "rule-file") {
      const [b, a] = [before(f) ?? "", after(f) ?? ""];
      if (f === GOVERNANCE) {
        // The approval rules themselves: the part of GOVERNANCE between the two marks. Any change there counts, a single word too
        // (the wording check cannot tell "a different model" from "the same model"), and so does a lost mark.
        const [bb, ab] = [approvalBlock(b), approvalBlock(a)];
        if (bb !== ab) raise("approval-rules", `${f}: the approval rules changed`);
      }
      const r = wordingOnly(b, a);
      if (r.ok) raise("other", `${f}: wording only (${r.words} words)`);
      else raise("rule-file", `${f} is a rule file and ${r.reason}`);
    } else if (k?.id === "approval-rules") raise(k.id, `${f} is the approval model in code`);
    else if (k?.id === "loader-setup") raise(k.id, `${f} is the loader or the setup script`);
    else if (k?.id === "machinery") raise(k.id, `${f} is CI, a tier rule, the merge queue, a live check or a finish, merge or release script`);
    else if (k?.id === "safety-hook") raise(k.id, `${f} is a safety hook or the hooks' settings`);
    else if (k?.id === "app-facing") raise(k.id, `${f} reaches apps`);
    else if (k) raise(k.id, `${f}: ${k.kind}`);
    else if (KNOWN_OTHER.some((re) => re.test(f))) raise("other", `${f} is docs, a test or release data`);
    else raise("other", `${f} is not a known kind of file`);
  }

  for (const f of changed.filter((p) => TEST_FILE.test(p))) {
    const [b, a] = [before(f), after(f)];
    if (b && (a === null || count(a, TEST_CASE) < count(b, TEST_CASE))) raise("lost-test", `${f} loses a test`);
    else if (a && count(a, SKIPPED) > count(b, SKIPPED)) raise("lost-test", `${f} skips a test`);
  }
  // Manual steps for apps or the Admin: asked for by the PR's own unreleased entry (or its own record). A release cut repeats the steps of
  // the entries it folds in, which the App-Studio Owner already OK'd with their PRs, so only a step no folded entry had counts there.
  const json = (t) => { try { return JSON.parse(t); } catch { return null; } };
  const steps = (r) => [...(Array.isArray(r?.appActions) ? r.appActions : []), ...(Array.isArray(r?.adminActions) ? r.adminActions : [])];
  const isEntry = (f) => /^releases\/unreleased\/[^/]+\.json$/.test(f);
  const isRecord = (f) => /^releases\/\d+\.\d+\.\d+\.json$/.test(f);
  const okd = new Set(changed.filter((f) => isEntry(f) && after(f) === null).flatMap((f) => steps(json(before(f) ?? ""))));
  const records = changed.filter((f) => isEntry(f) || isRecord(f));
  const asked = records.flatMap((f) => steps(json(after(f) ?? "")).filter((s) => !steps(json(before(f) ?? "")).includes(s)));
  if (asked.some((s) => !okd.has(s))) raise("manual-step", "the change adds an App action or Admin action");
  else if (!asked.length && addedChangelog.some(addsAction)) raise("manual-step", "the changelog adds an App action or Admin action");

  return { tier, reasons, kinds: [...kinds] };
}

/** What CI prints under the tier: who approves, and with which label. */
export function approvalLine(tier) {
  const c = CLASSES[classOfTier(tier)] ?? CLASSES.owner;
  return `Approval: ${c.name}${c.label ? ` (label ${acceptedLabels(tier).join(" or ")})` : tier === "live" ? " (merges when check is green, after the branch live check)" : " (merges when check is green)"}`;
}

const git = (...args) => {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout : null;
};

if (process.argv[1]?.endsWith("tier.mjs")) {
  const base = process.argv[process.argv.indexOf("--base") + 1];
  if (!base || base.startsWith("--")) { console.error("usage: tier.mjs --base <ref>"); process.exit(2); }
  const names = git("diff", "--name-only", "--no-renames", `${base}...HEAD`);
  if (names === null) { console.error(`Cannot diff against ${base} (fetch the full history).`); process.exit(2); }
  let labels = [];
  try { labels = JSON.parse(process.env.LABELS || "[]"); } catch { /* unreadable labels: ignore, paths still decide */ }
  const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
  const log = git("diff", "-U0", "--no-renames", `${base}...HEAD`, "--", "CHANGELOG.md") ?? "";
  const { tier, reasons } = classify({
    changed: names.split("\n").filter(Boolean),
    before: (p) => git("show", `${base}:${p}`),
    after: read,
    addedChangelog: log.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")),
    labels,
    allNeedOwner: process.env.ALL_NEED_OWNER === "true",
  });
  const text = `Tier: ${tier}\n${approvalLine(tier)}\n${[...new Set(reasons)].map((r) => `- ${r}`).join("\n")}\n`;
  console.log(text);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `tier=${tier}\naccepts=${acceptedLabels(tier).join(",")}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${text}`);
}

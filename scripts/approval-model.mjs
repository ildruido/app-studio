// The approval model: who approves which kind of change (GOVERNANCE section 5). One table, three classes.
// This file is the only place the classes live: `tier.mjs` sets a PR's tier from it, CI's `check` asks for the label it names, and the
// table in docs/GOVERNANCE.md is this table rendered (scripts/approval-model.test.mjs fails when they differ), so code and rulebook
// cannot drift. A change to this file is a change to the approval rules themselves: it needs the App-Studio Owner's own OK.
// Data only: no imports, nothing runs here.

/** The three classes. `label` is what CI's `check` waits for; `accepts` lists every label that satisfies the class. */
export const CLASSES = {
  owner: { name: "Owner", label: "owner-ok", accepts: ["owner-ok"] },
  review: { name: "Independent review", label: "review-ok", accepts: ["review-ok", "owner-ok"] },
  auto: { name: "Automatic", label: null, accepts: [] },
};

/** A thread can raise a PR's class with a label, never lower it. */
export const RAISE_LABELS = { "tier:owner": "owner", "tier:review": "review" };

const OWNER_MESSAGE = "The App-Studio Owner's own message in the thread";
const OWNER_LABEL = "The Owner's OK in the thread, then the label `owner-ok`";
const REVIEW_LABEL = "The review's verdict on the PR, then the label `review-ok`, added by the review thread";
const NO_RECORD = "The green `check` on the PR";
const sc = (...names) => new RegExp(`^scripts/(${names.join("|")})(\\.test)?\\.mjs$`);

/**
 * The kinds of change, in the order `tier.mjs` tries them for a file (the first match wins).
 *   id     : the name `tier.mjs` raises
 *   kind   : the row's text in the GOVERNANCE table
 *   class  : owner | review | auto
 *   record : how the approval is recorded
 *   paths  : files of this kind (none: `tier.mjs` finds it another way, or no PR shows it)
 *   seen   : "thread" when no PR shows it, so only the thread can ask
 *   tier   : the tier CI prints when it is not the class name
 */
export const KINDS = [
  { id: "product", class: "owner", seen: "thread", record: OWNER_MESSAGE,
    kind: "A product decision, spending money, closing or deleting work, anything outside this repo" },
  { id: "release-cut", class: "owner", seen: "thread", record: `${OWNER_MESSAGE}, before the cut is run`,
    kind: "A release cut" },
  { id: "manual-step", class: "owner", record: OWNER_LABEL,
    kind: "A change that asks apps or the Admin to do something by hand (an **App action** or **Admin action**)" },
  { id: "approval-rules", class: "owner", record: OWNER_LABEL, paths: [sc("approval-model")],
    kind: "A change to the approval rules themselves: this table and the rules under it, or its copy in code (`scripts/approval-model.mjs`)" },
  { id: "loader-setup", class: "review", record: REVIEW_LABEL, paths: [/^scripts\/studio-env\.mjs$/, /^scripts\/env-setup\.sh$/],
    kind: "The loader and the setup script" },
  { id: "machinery", class: "review", record: REVIEW_LABEL,
    paths: [
      /^\.github\//,
      sc("ci-run", "ci-tests", "ci-guard", "tier", "own-fp", "release-check", "release", "core-lint", "coherence-lint", "packs-smoke"),
      sc("merge-queue", "finish", "gh-actions"),
      sc("live-check", "live-check-relay", "branch-gate", "scenario-cover", "canary"),
    ],
    kind: "CI, the tier rules, the merge queue, live checks, and the scripts that finish, merge and release a change" },
  { id: "safety-hook", class: "review", record: REVIEW_LABEL, paths: [/^plugins\/studio\/hooks\//, /^plugins\/studio\/templates\/settings\.json$/],
    kind: "A safety hook, or the settings that wire the hooks" },
  { id: "rule-file", class: "review", record: REVIEW_LABEL,
    paths: [/^docs\/GOVERNANCE\.md$/, /^docs\/studio-project-instructions\.md$/, /^docs\/governance\/[^/]+\.md$/],
    kind: "A rule file (this file, `docs/studio-project-instructions.md`, `docs/governance/`), unless only its wording changed" },
  { id: "lost-test", class: "review", record: REVIEW_LABEL,
    kind: "A removed, skipped or weakened test" },
  { id: "app-facing", class: "auto", tier: "live", record: `${NO_RECORD}, which waits for the branch live check`,
    paths: [/^plugins\//, /^packs\//, /^scripts\/studio-sync\.mjs$/],
    kind: "What apps get: skills, agents, templates, stack packs, the sync tool" },
  { id: "other", class: "auto", record: NO_RECORD,
    kind: "Everything else that follows its issue and can be undone by a normal PR: docs, tests, release data, a wording-only edit of a rule file, a file of no known kind, a change of any size" },
];

export const kindById = (id) => KINDS.find((k) => k.id === id);
/** The tier CI prints for a kind: its class, except app-facing changes, which print `live` (automatic, after the branch live check). */
export const tierOf = (k) => k.tier ?? k.class;
/** Tiers, lowest first. The highest tier among a PR's changes wins. */
export const TIER_RANK = { auto: 0, live: 1, review: 2, owner: 3 };
/** The class a tier belongs to. */
export const classOfTier = (tier) => (tier === "live" ? "auto" : tier);
/** The labels that let a PR of this tier pass `check` (none: it passes when green). */
export const acceptedLabels = (tier) => CLASSES[classOfTier(tier)]?.accepts ?? CLASSES.owner.accepts;

/** Where the table sits in docs/GOVERNANCE.md. Everything between the two marks is the approval rules. */
export const MARKS = { start: "<!-- approval-rules:start -->", end: "<!-- approval-rules:end -->" };
/** The text between the marks, or null when a mark is missing. */
export function approvalBlock(text) {
  const [s, e] = [text.indexOf(MARKS.start), text.indexOf(MARKS.end)];
  return s < 0 || e < s ? null : text.slice(s + MARKS.start.length, e);
}

/** The table as GOVERNANCE shows it. */
export function renderTable() {
  return [
    "| Kind of change | Who approves | How it is recorded |",
    "| --- | --- | --- |",
    ...KINDS.map((k) => `| ${k.kind} | **${CLASSES[k.class].name}** | ${k.record} |`),
  ].join("\n");
}

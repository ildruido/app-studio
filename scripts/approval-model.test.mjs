// Run: node --test scripts/approval-model.test.mjs
// The approval model is one table: this test fails when the rulebook, the tier code and CI stop agreeing with it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLASSES, KINDS, RAISE_LABELS, TIER_RANK, acceptedLabels, approvalBlock, classOfTier, renderTable, tierOf } from "./approval-model.mjs";
import { classify } from "./tier.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const files = (o = {}) => (p) => o[p] ?? null;

test("the table in GOVERNANCE is the model's table, word for word", () => {
  const block = approvalBlock(read("docs/GOVERNANCE.md"));
  assert.ok(block, "GOVERNANCE has both approval-rules marks");
  const table = block.split("\n").filter((l) => l.startsWith("|")).join("\n");
  assert.equal(table, renderTable());
});

test("three classes, each with its own label; owner-ok records only the Owner's OK", () => {
  assert.deepEqual(Object.keys(CLASSES), ["owner", "review", "auto"]);
  assert.deepEqual(CLASSES.owner.accepts, ["owner-ok"]);
  assert.deepEqual(CLASSES.review.accepts, ["review-ok", "owner-ok"]);
  assert.deepEqual(CLASSES.auto.accepts, []);
  assert.deepEqual(acceptedLabels("owner"), ["owner-ok"]);
  assert.deepEqual(acceptedLabels("live"), []);
  assert.deepEqual(acceptedLabels("a-new-tier"), ["owner-ok"], "an unknown tier fails closed to the Owner");
  for (const k of KINDS) assert.ok(CLASSES[k.class], `${k.id} names a class`);
  for (const k of KINDS) assert.ok(tierOf(k) in TIER_RANK && classOfTier(tierOf(k)) === k.class, `${k.id}: its tier belongs to its class`);
  assert.deepEqual(Object.values(RAISE_LABELS).sort(), ["owner", "review"], "a label can raise a class, and no label lowers one");
});

// One sample change per kind of the table that a PR can show. The tier code must put each in the class its row names.
const GOV = "docs/GOVERNANCE.md";
const TEST = "scripts/studio-sync.test.mjs";
const ENTRY = "releases/unreleased/e1.json";
const SAMPLES = {
  "manual-step": { changed: [ENTRY], after: { [ENTRY]: JSON.stringify({ appActions: ["add the field"] }) } },
  "approval-rules": { changed: ["scripts/approval-model.mjs"] },
  "loader-setup": { changed: ["scripts/studio-env.mjs"] },
  machinery: { changed: [".github/workflows/ci.yml"] },
  "safety-hook": { changed: ["plugins/studio/hooks/check.mjs"] },
  "rule-file": { changed: [GOV], before: { [GOV]: "# T\n\nA rule.\n" }, after: { [GOV]: "# T\n\nA rule, never.\n" } },
  "lost-test": { changed: [TEST], before: { [TEST]: 'test("a", () => {});\ntest("b", () => {});' }, after: { [TEST]: 'test("a", () => {});' } },
  "app-facing": { changed: ["plugins/studio/skills/x/SKILL.md"] },
  other: { changed: ["docs/a.md", "a-file-of-no-known-kind.txt"] },
};

test("the tier code puts every kind of change in the class its table row names", () => {
  for (const k of KINDS) {
    if (k.seen === "thread") {
      assert.equal(k.class, "owner", `${k.id}: what no PR shows is the Owner's`);
      assert.equal(SAMPLES[k.id], undefined);
      continue;
    }
    const s = SAMPLES[k.id];
    assert.ok(s, `${k.id} has a sample change`);
    const r = classify({ changed: s.changed, before: files(s.before), after: files(s.after) });
    assert.ok(r.kinds.includes(k.id), `${k.id} is raised for ${s.changed}`);
    assert.equal(classOfTier(r.tier), k.class, `${k.id} lands in ${k.class}`);
    assert.equal(r.tier, tierOf(k), k.id);
  }
  assert.deepEqual(Object.keys(SAMPLES).sort(), KINDS.filter((k) => k.seen !== "thread").map((k) => k.id).sort(), "no sample without a row");
});

test("the tier code has no class of its own: every tier it can return comes from the model", () => {
  const src = read("scripts/tier.mjs");
  const core = src.slice(src.indexOf("export function classify"), src.indexOf("export function approvalLine"));
  // inside classify, a tier is named only for the off switch; everything else goes through raise(<kind id>)
  assert.deepEqual([...core.matchAll(/push\("(\w+)"/g)].map((m) => m[1]), ["owner"]);
  for (const m of core.matchAll(/raise\("([\w-]+)"/g)) assert.ok(KINDS.some((k) => k.id === m[1]), `raise("${m[1]}") is a kind of the model`);
});

test("CI asks for the labels the model names, and only the automatic tiers pass without one", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /accepts: \$\{\{ steps\.tier\.outputs\.accepts \}\}/);
  assert.match(ci, /ACCEPTS: \$\{\{ needs\.tests\.outputs\.accepts \}\}/);
  assert.match(ci, /for ok in \$\(echo "\$ACCEPTS"/);
  assert.match(ci, /"\$TIER" != auto \] && \[ "\$TIER" != live \] && \[ "\$HAS_OK" != true \]/);
  for (const c of Object.values(CLASSES)) if (c.label) assert.ok(ci.includes(c.label), `ci.yml explains ${c.label}`);
  // no label is hard-wired as the one that passes: the verdict never tests for a fixed label name
  assert.doesNotMatch(ci, /contains\(github\.event\.pull_request\.labels\.\*\.name, '(owner|review)-ok'\)/);
});

test("the approval model is the owner tier and so is this test", () => {
  for (const f of ["scripts/approval-model.mjs", "scripts/approval-model.test.mjs"])
    assert.equal(classify({ changed: [f], before: files(), after: files() }).tier, "owner", f);
});

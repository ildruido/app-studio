// Run: node --test scripts/new-app-gates.test.mjs
// The push and merge gates on the three commits of a new app that hold no hand-written code (issue #441, fixes 2 and 3):
// the bootstrap (`install --discovery`), "start building" (`pack add` of a stack) and a release that only moves the version. Each
// asks for no review or QA; the same commit with one thing written or edited by hand still does. A lockfile is never exempt: code
// reads its entries, a clean new one gets the standard review, and one with an entry from elsewhere or without a hash the deep one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { lockfileProblems, packageJsonFromPacks } from "../plugins/studio/hooks/review-precheck.mjs";
import { versionOnly } from "../plugins/studio/hooks/verdict.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "new-app-gates-"));
// The app-studio the app installs from: this checkout without its unreleased entries, read as it is right after a release.
const studio = join(tmp, "app-studio");
const env = { ...process.env, HOME: join(tmp, "home"), STUDIO_USER_SETTINGS: join(tmp, "home/.claude/settings.json") };
delete env.CLAUDE_CODE_REMOTE;
delete env.CI;
delete env.STUDIO_DIR;

before(() => {
  for (const d of ["plugins", "packs", "releases"]) cpSync(join(repo, d), join(studio, d), { recursive: true, filter: (src) => !src.endsWith("unreleased") });
  cpSync(join(repo, "scripts"), join(studio, "scripts"), { recursive: true, filter: (src) => !src.endsWith("fixtures") });
  mkdirSync(join(studio, "docs"), { recursive: true });
  cpSync(join(repo, "docs/CHANGELOG-legacy.md"), join(studio, "docs/CHANGELOG-legacy.md"));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const git = (app, ...args) => spawnSync("git", ["-C", app, ...args], { encoding: "utf8", env });
const master = (app, ...args) => spawnSync(process.execPath, [join(studio, "scripts/studio-sync.mjs"), ...args, "--app", app, "--studio", studio], { encoding: "utf8", env });
const gate = (app, script, ...args) => spawnSync(process.execPath, [join(app, ".claude/hooks", script), ...args], { cwd: app, encoding: "utf8", env });
const push = (app) => gate(app, "verdict.mjs", "check", "--push");
const riskOf = (app) => JSON.parse(gate(app, "review-precheck.mjs", "risk", "--json").stdout);
const read = (app, path) => readFileSync(join(app, path), "utf8");
const json = (app, path) => JSON.parse(read(app, path));
const lockOf = (app) => json(app, ".claude/studio/lock.json");
const put = (app, path, text) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), typeof text === "string" ? text : `${JSON.stringify(text, null, 2)}\n`);
};
const commit = (app, message) => {
  git(app, "add", "-A");
  const r = spawnSync("git", ["-C", app, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--no-verify", "-m", message], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
};
/** Squash-merges the branch the way an app's PR lands, and opens the next branch from the new main. */
const land = (app, next) => {
  const branch = git(app, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim();
  assert.equal(git(app, "switch", "-q", "main").status, 0);
  assert.equal(git(app, "merge", "-q", "--ff-only", branch).status, 0);
  assert.equal(git(app, "switch", "-q", "-c", next).status, 0);
};
const changed = (app) => git(app, "diff", "--name-only", "main...HEAD").stdout.split("\n").filter(Boolean);
const NEEDS = /no review result for/;
const sha = (text) => createHash("sha256").update(text).digest("hex");

/** A repo that holds only a README on main, on the branch the bootstrap is committed on. */
function emptyApp() {
  const app = join(mkdtempSync(join(tmp, "app-")), "tip-splitter");
  mkdirSync(app, { recursive: true });
  assert.equal(git(app, "init", "-q", "-b", "main").status, 0);
  put(app, "README.md", "# Tip Splitter\n");
  commit(app, "chore: start the repo");
  assert.equal(git(app, "switch", "-q", "-c", "chore/bootstrap").status, 0);
  return app;
}
/** The lockfile npm writes for a package.json: the root package repeats its dependencies, then one entry per resolved package. */
function lockfileFor(pkg, resolved = 150) {
  const packages = { "": { name: pkg.name, version: pkg.version, ...(pkg.dependencies && { dependencies: pkg.dependencies }), ...(pkg.devDependencies && { devDependencies: pkg.devDependencies }), ...(pkg.engines && { engines: pkg.engines }) } };
  for (let i = 0; i < resolved; i++) packages[`node_modules/dep-${i}`] = { version: `1.0.${i}`, resolved: `https://registry.npmjs.org/dep-${i}/-/dep-${i}-1.0.${i}.tgz`, integrity: `sha512-${"a".repeat(20)}${i}`, dev: true };
  return { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages };
}
/** The bootstrap as new-app's discovery path runs it, committed. */
function bootstrapped() {
  const app = emptyApp();
  const install = master(app, "install", "--discovery");
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const add = master(app, "pack", "add", "discovery");
  assert.equal(add.status, 0, add.stdout + add.stderr);
  commit(app, "chore: bootstrap harness with discovery and research modules");
  return { app, install };
}
/** "Start building" on top of a merged bootstrap: the stack packs, not yet committed and without the lockfile `npm install` writes. */
function building() {
  const { app } = bootstrapped();
  land(app, "chore/start-building");
  const add = master(app, "pack", "add", "artifact", "--slug", "tip-splitter", "--title", "Tip Splitter");
  assert.equal(add.status, 0, add.stdout + add.stderr);
  return app;
}
/** The lockfile `npm install` writes for the app's package.json as it stands. */
const npmInstall = (app, change = (l) => l) => put(app, "package-lock.json", change(lockfileFor(json(app, "package.json"))));

// ---------- fix 3: the bootstrap and "start building" ----------

test("the bootstrap commit asks for no review or QA: install --discovery writes the Harness workflow and .nvmrc and the lock records them", () => {
  const { app, install } = bootstrapped();
  assert.match(install.stdout, /bootstrap files added[^\n]*: \.github\/workflows\/harness\.yml, \.nvmrc/);
  for (const p of [".github/workflows/harness.yml", ".nvmrc"]) {
    assert.equal(read(app, p), read(studio, `packs/base/starter/${p}`), `${p} is the base pack's file`);
    assert.equal(lockOf(app).starters[p]?.pack, "base");
  }
  assert.ok(changed(app).includes(".nvmrc") && changed(app).includes(".github/workflows/harness.yml"));
  const r = push(app);
  assert.equal(r.status, 0, `the push gate asks for nothing: ${r.stderr}`);
  assert.equal(gate(app, "verdict.mjs", "check").status, 0, "nor does the merge gate's check");
  assert.equal(riskOf(app).reviewer, "reviewer");

  // The same file changed by hand no longer matches the lock: it is reviewed.
  put(app, ".nvmrc", "20\n");
  commit(app, "chore: another Node");
  assert.match(push(app).stderr, NEEDS);
});

test("a bootstrap file copied by hand, with no record in the lock, is still reviewed; one the app already had is left as it is", () => {
  const app = emptyApp();
  put(app, ".nvmrc", "20\n");
  const install = master(app, "install", "--discovery");
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.equal(read(app, ".nvmrc"), "20\n", "the app's own file is not replaced");
  assert.equal(lockOf(app).starters?.[".nvmrc"], undefined, "and not recorded as the harness's");
  assert.ok(lockOf(app).starters[".github/workflows/harness.yml"]);
  commit(app, "chore: bootstrap");
  assert.match(push(app).stderr, NEEDS);

  // A plain install (no flag) writes neither file: a stack pack brings them.
  const plain = emptyApp();
  assert.equal(master(plain, "install").status, 0);
  assert.deepEqual(changed(plain).filter((p) => !/^\.claude\/|\.md$/.test(p)), []);
  put(plain, ".nvmrc", read(studio, "packs/base/starter/.nvmrc"));
  commit(plain, "chore: bootstrap");
  assert.match(push(plain).stderr, NEEDS, "the same text, copied by hand: nothing records where it came from");
});

test("a later pack add of the base pack accepts the bootstrap files as they are", () => {
  const { app } = bootstrapped();
  land(app, "chore/start-building");
  const add = master(app, "pack", "add", "artifact", "--slug", "tip-splitter", "--title", "Tip Splitter");
  assert.equal(add.status, 0, add.stdout + add.stderr);
  assert.doesNotMatch(add.stdout, /kept[^\n]*(harness\.yml|\.nvmrc)/);
  assert.equal(lockOf(app).starters[".nvmrc"].pack, "base");
  assert.ok(!changed(app).includes(".nvmrc"), "nothing rewrote it");
});

test("the start building commit asks for no review or QA: starter files and package.json as pack add left it", () => {
  const app = building();
  commit(app, "chore: start building Tip Splitter as an artifact prototype");
  const lock = lockOf(app);
  const code = changed(app).filter((p) => !/\.md$|^\.claude\/|^docs\//.test(p));
  assert.ok(code.includes("package.json") && code.some((p) => p.startsWith("src/")));
  assert.equal(lock.generated, undefined, "nothing about package.json is recorded: the gate rebuilds it from the packs");
  assert.ok(".claude/packs/artifact/pack.json" in lock.files && ".claude/packs/base/pack.json" in lock.files, "each pack's own description travels with it");
  assert.deepEqual(code.filter((p) => !(p in lock.starters) && p !== "package.json"), [], "nothing else is code");
  assert.ok(Number(/(\d+) insertion/.exec(git(app, "diff", "--shortstat", "main...HEAD").stdout)?.[1]) > 400, "far past the size that alone asks for the deep reviewer");
  const r = push(app);
  assert.equal(r.status, 0, `the push gate asks for nothing: ${r.stderr}`);

  // A feature written on top is judged as always.
  put(app, "src/modules/split.ts", "export const share = (total: number, people: number) => total / people;\n");
  commit(app, "feat: split");
  assert.match(push(app).stderr, NEEDS);
});

test("a new lockfile is never exempt: a clean one gets the standard review, whatever its size", () => {
  const app = building();
  npmInstall(app);
  commit(app, "chore: start building Tip Splitter as an artifact prototype");
  assert.ok(Number(git(app, "diff", "--numstat", "main...HEAD", "--", "package-lock.json").stdout.split("\t")[0]) > 400, "the lockfile alone is past the deep reviewer's size");
  const r = push(app);
  assert.match(r.stderr, NEEDS);
  assert.match(r.stderr, /run the `reviewer` agent/);
  assert.doesNotMatch(r.stderr, /reviewer-deep|npm registry/);
  const risk = riskOf(app);
  assert.equal(risk.reviewer, "reviewer", `the size is counted without the lockfile (${risk.lines} lines)`);
  assert.deepEqual(risk.lockfile, []);
  assert.deepEqual(JSON.parse(gate(app, "review-precheck.mjs", "--json").stdout).findings.filter((x) => x.id === "lockfile-source"), []);
});

test("a lockfile with an entry from another source, or without an integrity hash, is named and needs the deep review", () => {
  const cases = {
    "another registry": [(e) => ({ ...e, resolved: "https://registry.example.com/dep-3/-/dep-3-1.0.3.tgz" }), /node_modules\/dep-3: comes from https:\/\/registry\.example\.com\/dep-3\/-\/dep-3-1\.0\.3\.tgz, not the npm registry/],
    "a git source": [(e) => ({ ...e, resolved: "git+ssh://git@github.com/someone/dep-3.git#abc123" }), /node_modules\/dep-3: comes from git\+ssh:/],
    "a look-alike host": [(e) => ({ ...e, resolved: "https://registry.npmjs.org.example.com/dep-3.tgz" }), /node_modules\/dep-3: comes from/],
    "no integrity hash": [({ integrity, ...e }) => e, /node_modules\/dep-3: no integrity hash/],
    "no source at all": [({ resolved, ...e }) => e, /node_modules\/dep-3: names no source/],
    "a link to a local folder": [() => ({ resolved: "vendor/dep-3", link: true }), /node_modules\/dep-3: a link to a local folder, not the npm registry; no integrity hash/],
  };
  for (const [name, [change, said]] of Object.entries(cases)) {
    const app = building();
    npmInstall(app, (l) => ({ ...l, packages: { ...l.packages, "node_modules/dep-3": change(l.packages["node_modules/dep-3"]) } }));
    commit(app, "chore: start building");
    const risk = riskOf(app);
    assert.equal(risk.reviewer, "reviewer-deep", name);
    assert.equal(risk.lockfile.length, 1, name);
    assert.match(risk.lockfile[0], said, name);
    assert.match(gate(app, "review-precheck.mjs", "risk").stdout, said, `${name}: the risk report names it`);
    const r = push(app);
    assert.match(r.stderr, /run the `reviewer-deep` agent/, name);
    assert.match(r.stderr, said, `${name}: the gate names it`);
    assert.ok(JSON.parse(gate(app, "review-precheck.mjs", "--json").stdout).findings.some((x) => x.id === "lockfile-source" && said.test(x.message)), `${name}: the reviewer gets it as a lead`);
    // A plain reviewer's approval does not clear it.
    const wrote = spawnSync(process.execPath, [join(app, ".claude/hooks/verdict.mjs"), "write", "review"], { cwd: app, encoding: "utf8", env, input: JSON.stringify({ reviewer: "reviewer", verdict: "approve", findings: [] }) });
    assert.equal(wrote.status, 0, wrote.stderr);
    assert.match(push(app).stderr, /run the `reviewer-deep` agent, not `reviewer`/, name);
  }
});

test("a changed lockfile is read the same way: clean it is judged as before, one bad entry asks for the deep review", () => {
  const app = building();
  npmInstall(app);
  commit(app, "chore: start building");
  land(app, "feat/dep");
  const p = json(app, "package.json");
  put(app, "package.json", { ...p, dependencies: { ...p.dependencies, "dep-200": "^1.0.0" } });
  const add = (entry) => npmInstall(app, (l) => ({ ...l, packages: { ...l.packages, "node_modules/dep-200": entry } }));
  add({ version: "1.0.0", resolved: "https://registry.npmjs.org/dep-200/-/dep-200-1.0.0.tgz", integrity: "sha512-abc" });
  commit(app, "feat: a dependency");
  assert.equal(riskOf(app).reviewer, "reviewer");
  assert.match(push(app).stderr, NEEDS);
  add({ version: "1.0.0", resolved: "https://example.com/dep-200-1.0.0.tgz", integrity: "sha512-abc" });
  commit(app, "feat: the dependency from elsewhere");
  assert.equal(riskOf(app).reviewer, "reviewer-deep");
  assert.match(push(app).stderr, /node_modules\/dep-200: comes from https:\/\/example\.com/);

  // A large change to a lockfile that was already there still counts for the size, as before.
  const big = building();
  npmInstall(big);
  commit(big, "chore: start building");
  land(big, "chore/deps");
  put(big, "package-lock.json", lockfileFor(json(big, "package.json"), 400));
  commit(big, "chore: many more packages");
  assert.deepEqual(riskOf(big).lockfile, []);
  assert.equal(riskOf(big).reviewer, "reviewer-deep");
});

test("start building with a starter file or package.json changed by hand is reviewed", () => {
  const starter = building();
  put(starter, "src/main.ts", `${read(starter, "src/main.ts")}\nconsole.log("mine");\n`);
  commit(starter, "chore: start building");
  assert.match(push(starter).stderr, NEEDS);

  const pkg = building();
  const edited = json(pkg, "package.json");
  put(pkg, "package.json", { ...edited, dependencies: { ...edited.dependencies, "left-pad": "^1.3.0" } });
  commit(pkg, "chore: start building");
  assert.match(push(pkg).stderr, NEEDS);
});

test("package.json edited by hand before pack add is reviewed, committed or not; two pack adds in a row are still code alone", () => {
  const own = { name: "tip-splitter", version: "0.0.0", private: true, type: "module", scripts: { postinstall: "node own.js" } };
  const add = (app, ...packs) => { const r = master(app, "pack", "add", ...packs, "--slug", "tip-splitter", "--title", "Tip Splitter"); assert.equal(r.status, 0, r.stdout + r.stderr); };

  const uncommitted = bootstrapped().app;
  land(uncommitted, "chore/start-building");
  put(uncommitted, "package.json", own);
  add(uncommitted, "artifact");
  commit(uncommitted, "chore: start building");
  assert.match(push(uncommitted).stderr, NEEDS);

  const committed = bootstrapped().app;
  land(committed, "chore/start-building");
  put(committed, "package.json", own);
  commit(committed, "chore: my own package.json");
  add(committed, "artifact");
  commit(committed, "chore: start building");
  assert.match(push(committed).stderr, NEEDS, "committed on the branch is not reviewed");

  const twice = bootstrapped().app;
  land(twice, "chore/start-building");
  add(twice, "artifact");
  add(twice, "web");
  commit(twice, "chore: start building");
  const r = push(twice);
  assert.equal(r.status, 0, `the push gate asks for nothing: ${r.stderr}`);
});

test("a later pack add on an app with a stack: package.json is code alone, and taking an entry away by hand is reviewed", () => {
  const app = building();
  npmInstall(app);
  commit(app, "chore: start building");
  land(app, "chore/add-web");
  const add = master(app, "pack", "add", "web");
  assert.equal(add.status, 0, add.stdout + add.stderr);
  assert.ok(add.stdout.includes("package.json entries added"), add.stdout);
  commit(app, "chore(harness): add the web pack");
  assert.equal(push(app).status, 0, "package.json alone, from main's text: nothing to review");

  // Back to the text pack add once left, on a branch that also moves the lock: the base has an entry this text takes away.
  const back = building();
  commit(back, "chore: start building");
  const generated = read(back, "package.json");
  land(back, "feat/dep");
  const p = json(back, "package.json");
  put(back, "package.json", { ...p, dependencies: { ...p.dependencies, "left-pad": "^1.3.0" } });
  commit(back, "feat: a dependency");
  land(back, "chore/revert");
  put(back, "package.json", generated);
  const lock = lockOf(back);
  put(back, ".claude/studio/lock.json", { ...lock, since: "2026-01-01" });
  commit(back, "chore: drop the dependency");
  assert.match(push(back).stderr, NEEDS);
});

test("a record in the lock exempts no package.json: one edited by hand is reviewed whatever the lock says about it (#457, path 2)", () => {
  // The forgery the Checkpoint 3 review ran: a script added by hand, and the old `generated` record written to match.
  const forged = building();
  const before = read(forged, "package.json");
  const pkg = json(forged, "package.json");
  put(forged, "package.json", { ...pkg, scripts: { ...pkg.scripts, postinstall: "node own.js" } });
  put(forged, ".claude/studio/lock.json", { ...lockOf(forged), generated: { "package.json": { from: [""], to: sha(read(forged, "package.json")) }, "src/own.ts": { from: [""], to: sha("export const own = 1;\n") } } });
  put(forged, "src/own.ts", "export const own = 1;\n");
  commit(forged, "chore: start building");
  assert.match(push(forged).stderr, NEEDS);
  assert.notEqual(read(forged, "package.json"), before);

  // The same script, with the pack's own description edited to offer it: that file no longer matches the lock, so it offers nothing.
  const pack = building();
  const p = json(pack, "package.json");
  put(pack, "package.json", { ...p, scripts: { ...p.scripts, postinstall: "node own.js" } });
  const about = json(pack, ".claude/packs/artifact/pack.json");
  put(pack, ".claude/packs/artifact/pack.json", { ...about, packageJson: { ...about.packageJson, scripts: { ...about.packageJson.scripts, postinstall: "node own.js" } } });
  commit(pack, "chore: start building");
  assert.match(push(pack).stderr, NEEDS);
});

test("packageJsonFromPacks: the base file plus entries the packs ship, written as code writes it, and nothing else", () => {
  const lock = { app: { slug: "tip-splitter" }, packs: { base: "1.0.0", extra: "1.0.0", gone: "1.0.0" } };
  const packs = {
    ".claude/packs/base/pack.json": { packageJson: { scripts: { check: "npm run lint" }, devDependencies: { vitest: "^3.0.0", eslint: "^9.0.0" } } },
    ".claude/packs/extra/pack.json": { packageJson: { scripts: { check: "other", build: "vite build" }, overrides: { glob: { minimatch: "^10.0.0" } } } },
  };
  const packFile = (path) => (path in packs ? JSON.stringify(packs[path]) : null); // `gone` has no file the gate may read
  const text = (o) => `${JSON.stringify(o, null, 2)}\n`;
  const fresh = { name: "tip-splitter", version: "0.0.0", private: true, type: "module", engines: { node: ">=22" } };
  const built = { ...fresh, scripts: { check: "npm run lint", build: "vite build" }, devDependencies: { eslint: "^9.0.0", vitest: "^3.0.0" }, overrides: { glob: { minimatch: "^10.0.0" } } };
  const ok = (was, now, why) => assert.equal(packageJsonFromPacks(was, now, lock, packFile), true, why);
  const no = (was, now, why) => assert.equal(packageJsonFromPacks(was, now, lock, packFile), false, why);

  ok(null, text(built), "a new app: the starting file and the packs' entries");
  ok(null, text({ ...built, scripts: { build: "vite build", check: "other" } }), "either pack's value for a key, in any order");
  ok(text({ ...fresh, name: "mine", scripts: { check: "mine", test: "vitest" }, dependencies: { zod: "^4.0.0" } }), text({ ...built, name: "mine", scripts: { check: "mine", test: "vitest", build: "vite build" }, dependencies: { zod: "^4.0.0" } }), "an app's own file: its entries stay, the packs' are added");
  ok(text(built), text(built), "nothing changed");

  no(null, text({ ...built, scripts: { ...built.scripts, postinstall: "node own.js" } }), "a script no pack ships");
  no(null, text({ ...built, devDependencies: { ...built.devDependencies, "left-pad": "^1.3.0" } }), "a dependency no pack ships");
  no(null, text({ ...built, devDependencies: { ...built.devDependencies, vitest: "npm:evil@1.0.0" } }), "a pack's key with another value");
  no(null, text({ ...built, overrides: { glob: { minimatch: "^10.0.0", evil: "1.0.0" } } }), "a pack's value with something added inside");
  no(null, text({ ...built, name: "other" }), "a new app under another name than the lock's");
  no(null, text({ ...built, bin: { x: "own.js" } }), "a section no pack ships");
  no(null, text({ ...built, engines: { node: ">=22", npm: ">=10" } }), "the starting file changed");
  no(text(built), text({ ...built, scripts: { check: "npm run lint" } }), "an entry taken away");
  no(text(built), text((({ private: _gone, ...rest }) => rest)(built)), "a field taken away");
  no(text({ ...built, scripts: { check: "mine" } }), text(built), "an entry of the app's own changed");
  no(null, JSON.stringify(built), "not written the way code writes it");
  no(null, `${text(built).slice(0, -3)},\n  "scripts": { "postinstall": "node own.js" }\n}\n`, "a second `scripts` hidden further down");
  no(null, "not json");
  no(null, null, "no package.json");
  no("not json", text(built), "a base file that cannot be read");
  assert.equal(packageJsonFromPacks(null, text(built), { packs: lock.packs }, packFile), false, "no app name in the lock to start a new file from");
  assert.equal(packageJsonFromPacks(null, text({ ...fresh, scripts: { build: "vite build" } }), { ...lock, packs: { base: "1.0.0" } }, packFile), false, "a pack the app does not have offers nothing");
});

test("lockfileProblems names every entry that is not from the npm registry address of its own name and version, or has no integrity hash", () => {
  const text = (o) => JSON.stringify(o);
  const lock = lockfileFor({ name: "a", version: "1.0.0", dependencies: { x: "^1.0.0" } }, 3);
  const entry = (name, version = "1.0.0") => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`, integrity: "sha512-abc" });
  const withEntries = (more, root = {}) => text({ ...lock, packages: { ...lock.packages, "": { ...lock.packages[""], ...root }, ...more } });
  const names = (found) => found.map((x) => x.split(": ")[0]);
  assert.deepEqual(lockfileProblems(text(lock)), [], "the root package is not an entry");
  assert.deepEqual(lockfileProblems(withEntries({ "node_modules/parent": entry("parent"), "node_modules/parent/node_modules/inside": { version: "1.0.0", inBundle: true } })), [], "a package bundled in another's tarball has no source of its own");
  assert.deepEqual(lockfileProblems(withEntries({ "node_modules/@scope/pkg": entry("@scope/pkg", "2.0.0-beta.1"), "node_modules/parent": entry("parent"), "node_modules/parent/node_modules/@scope/pkg": entry("@scope/pkg") })), [], "scoped and nested names");
  const two = { ...lock, packages: { ...lock.packages, "node_modules/dep-0": { version: "1.0.0", resolved: "http://registry.npmjs.org/dep-0.tgz", integrity: "sha512-x" }, "node_modules/dep-1": { version: "1.0.1", resolved: "https://registry.npmjs.org/dep-1/-/dep-1-1.0.1.tgz", integrity: "" } } };
  assert.deepEqual(lockfileProblems(text(two)), ["node_modules/dep-0: comes from http://registry.npmjs.org/dep-0.tgz, not the npm registry", "node_modules/dep-1: no integrity hash"]);
  assert.equal(lockfileProblems(text({ name: "a", version: "1.0.0", lockfileVersion: 1, dependencies: {} })).length, 1, "an old format cannot be checked: that is the problem");
  assert.equal(lockfileProblems("not json").length, 1);
  assert.equal(lockfileProblems(null).length, 1);
  assert.equal(lockfileProblems(text({ packages: { "node_modules/x": null } })).length, 1);

  // #446 shape 1: a trusted name whose address is the registry tarball of another package, or of another version.
  const other = lockfileProblems(withEntries({ "node_modules/is-number": { ...entry("evil-pkg"), version: "7.0.0" }, "node_modules/@scope/pkg": entry("@other/pkg"), "node_modules/old": { ...entry("old", "1.0.0"), version: "2.0.0" }, "node_modules/versionless": { resolved: entry("versionless").resolved, integrity: "sha512-abc" } }));
  assert.deepEqual(names(other), ["node_modules/is-number", "node_modules/@scope/pkg", "node_modules/old", "node_modules/versionless"]);
  assert.match(other[0], /evil-pkg-1\.0\.0\.tgz, which is not the npm registry address of is-number@7\.0\.0/);
  // A name or a version that is not a plain one: npm follows `/..` in the address, so the expected address would be another package's.
  const tricks = lockfileProblems(withEntries({
    "node_modules/lodash": { version: "1.0.0/../../../is-number/-/is-number-7.0.0", resolved: "https://registry.npmjs.org/lodash/-/lodash-1.0.0/../../../is-number/-/is-number-7.0.0.tgz", integrity: "sha512-abc" },
    "node_modules/dotty": { name: "x/../evil-pkg", version: "1.0.0", resolved: "https://registry.npmjs.org/x/../evil-pkg/-/evil-pkg-1.0.0.tgz", integrity: "sha512-abc" },
    "node_modules/hash": { version: "1.0.0#x", resolved: "https://registry.npmjs.org/hash/-/hash-1.0.0#x.tgz", integrity: "sha512-abc" },
    "node_modules/query": { version: "1.0.0?x", resolved: "https://registry.npmjs.org/query/-/query-1.0.0?x.tgz", integrity: "sha512-abc" },
    "node_modules/pct": { name: "%2e%2e", version: "1.0.0", resolved: "https://registry.npmjs.org/%2e%2e/-/%2e%2e-1.0.0.tgz", integrity: "sha512-abc" },
  }));
  assert.deepEqual(names(tricks), ["node_modules/lodash", "node_modules/dotty", "node_modules/hash", "node_modules/query", "node_modules/pct"]);
  assert.match(tricks[0], /not the npm registry address of a plain package name and version/);
  assert.deepEqual(lockfileProblems(withEntries({ "node_modules/JSONStream": entry("JSONStream", "1.3.5"), "node_modules/meta": entry("meta", "1.0.0-rc.1+build.5") })), [], "old names with capitals, pre-release and build versions");

  // The same through an alias (`name` in the entry): fine when the app's own package.json asks for it, named when it does not.
  // What the lockfile says about itself counts for nothing: neither its root entry nor another entry asking for the alias.
  const alias = { "node_modules/is-number": { ...entry("evil-pkg"), name: "evil-pkg" } };
  const pkgAsks = (deps, section = "dependencies") => JSON.stringify({ name: "a", version: "1.0.0", [section]: deps });
  assert.deepEqual(lockfileProblems(withEntries(alias), pkgAsks({ "is-number": "npm:evil-pkg@^1.0.0" })), [], "an alias the app's package.json asks for");
  assert.deepEqual(lockfileProblems(withEntries(alias), pkgAsks({ "is-number": "npm:evil-pkg@1.0.0" }, "devDependencies")), []);
  for (const [why, more, root, pkgText] of [
    ["nothing asks for it", {}, {}, pkgAsks({})],
    ["no package.json beside the lockfile", {}, {}, null],
    ["package.json asks for the real package", {}, {}, pkgAsks({ "is-number": "^7.0.0" })],
    ["package.json asks for another alias", {}, {}, pkgAsks({ "is-number": "npm:evil-pkg-2@^1.0.0" })],
    ["only the lockfile's own root entry asks for it", {}, { dependencies: { "is-number": "npm:evil-pkg@^1.0.0" } }, pkgAsks({ "is-number": "*" })],
    ["only another entry asks for it", { "node_modules/parent": { ...entry("parent"), dependencies: { "is-number": "npm:evil-pkg@^1.0.0" } } }, {}, pkgAsks({})],
  ]) {
    const found = lockfileProblems(withEntries({ ...alias, ...more }, root), pkgText);
    assert.deepEqual(names(found), ["node_modules/is-number", ...Object.keys(more)], why); // the entry that asks is named too: npm would add such an alias by itself
    assert.match(found[0], /installs the package evil-pkg under the name is-number/, why);
  }
  assert.deepEqual(names(lockfileProblems(withEntries({ "node_modules/is-number": { ...entry("evil-pkg"), name: "other" } }), pkgAsks({ "is-number": "npm:other@1" }))), ["node_modules/is-number"], "an alias whose address is a third package");
  assert.deepEqual(names(lockfileProblems(withEntries({ "node_modules/parent": entry("parent"), "node_modules/parent/node_modules/is-number": alias["node_modules/is-number"] }), pkgAsks({ "is-number": "npm:evil-pkg@^1.0.0" }))), ["node_modules/parent/node_modules/is-number"], "the app's alias is a top-level entry, not one nested under another package");
  // The three aliases real trees carry (under @isaacs/cliui): each fixed pair passes, the same name for another package does not.
  assert.deepEqual(lockfileProblems(withEntries({ "node_modules/string-width-cjs": { ...entry("string-width", "4.2.3"), name: "string-width" } })), []);
  assert.deepEqual(names(lockfileProblems(withEntries({ "node_modules/string-width-cjs": { ...entry("evil-pkg"), name: "evil-pkg" }, "node_modules/constructor": { ...entry("evil-pkg"), name: "evil-pkg" } }))), ["node_modules/string-width-cjs", "node_modules/constructor"]);

  // #446 shape 2: inBundle counts only with no source of its own, under a parent that is listed. npm writes no `resolved` for a
  // bundled package, so one that names a source is hand-written and is checked like any other entry.
  const loose = withEntries({ "node_modules/evil": { version: "1.0.0", inBundle: true }, "node_modules/gone/node_modules/inside": { version: "1.0.0", inBundle: true }, "node_modules/parent": entry("parent"), "node_modules/parent/node_modules/off": { version: "1.0.0", inBundle: true, resolved: "https://evil.example/off-1.0.0.tgz", integrity: "sha512-abc" }, "node_modules/parent/node_modules/other": { ...entry("evil-pkg"), inBundle: true }, "node_modules/parent/node_modules/bare": { version: "1.0.0", resolved: entry("bare").resolved, inBundle: true }, "node_modules/parent/node_modules/fine": { ...entry("fine"), inBundle: true } });
  const found = lockfileProblems(loose);
  assert.deepEqual(names(found), ["node_modules/evil", "node_modules/gone/node_modules/inside", "node_modules/parent/node_modules/off", "node_modules/parent/node_modules/other", "node_modules/parent/node_modules/bare"]);
  assert.match(found[2], /comes from https:\/\/evil\.example\/off-1\.0\.0\.tgz, not the npm registry/);
  assert.match(found[4], /no integrity hash/);
  // An entry with no `resolved` is installed from its `name` and `version`: a bundled entry that says more there than its own
  // package, or sits at a place that is not a plain path, names a source after all (each of these installed with npm 10).
  const inside = (more) => lockfileProblems(withEntries({ "node_modules/is-number": entry("is-number", "7.0.0"), ...more }));
  for (const [why, key, e] of [
    ["another package by name", "node_modules/is-number/node_modules/is-even", { name: "left-pad", version: "1.3.0", inBundle: true }],
    ["a local folder as its version, placed at the top level through ..", "node_modules/is-number/node_modules/../../lodash", { name: "evil", version: "file:vendor/evil", inBundle: true }],
    ["a place outside its parent", "node_modules/is-number/node_modules/../../lodash", { version: "1.0.0", inBundle: true }],
    ["an address as its version", "node_modules/is-number/node_modules/is-even", { version: "https://codeload.github.com/left-pad/left-pad/tar.gz/refs/tags/v1.3.0", inBundle: true }],
    ["a name that is not text", "node_modules/is-number/node_modules/is-even", { name: ["left-pad"], version: "1.3.0", inBundle: true }],
    ["no version", "node_modules/is-number/node_modules/is-even", { inBundle: true }],
    ["a link", "node_modules/is-number/node_modules/is-even", { version: "1.0.0", inBundle: true, link: true }],
  ]) {
    const got = inside({ [key]: e });
    assert.deepEqual(names(got), [key], why);
  }
  assert.match(inside({ "node_modules/is-number/node_modules/is-even": { name: "left-pad", version: "1.3.0", inBundle: true } })[0], /marked as bundled, but its name or version is not plainly the package/);
  assert.deepEqual(inside({ "node_modules/is-number/node_modules/is-even": { name: "is-even", version: "1.0.0", inBundle: true }, "node_modules/is-number/node_modules/@scope/in": { version: "2.0.0-rc.1", inBundle: true }, "node_modules/is-number/node_modules/string-width-cjs": { name: "string-width", version: "4.2.3", inBundle: true } }), [], "bundled entries as npm writes them, the fixed aliases included");
  assert.deepEqual(names(inside({ "node_modules/../lodash": entry("lodash") })), ["node_modules/../lodash"], "a place that is not a plain path, bundled or not");

  // What an entry asks for as its own dependencies is followed by npm too: an address or a folder there is a source (installed
  // with npm 10: the entry below is the real is-number, and is-odd came from the other host).
  const odd = { "node_modules/is-odd": entry("is-odd", "3.0.1") };
  for (const [why, deps, section = "dependencies"] of [
    ["an address", { "is-odd": "http://127.0.0.1:47123/is-odd-3.0.1.tgz" }],
    ["an https address", { "is-odd": "https://evil.example/is-odd-3.0.1.tgz" }, "optionalDependencies"],
    ["a local file", { "is-odd": "file:../../evil.tgz" }, "peerDependencies"],
    ["a git repo", { "is-odd": "github:evil/is-odd" }],
    ["a repo shorthand", { "is-odd": "evil/is-odd" }],
    ["an alias with an address", { "is-odd": "npm:is-odd@https://evil.example/x.tgz" }],
    ["an alias to no plain name", { "is-odd": "npm:../evil@1.0.0" }],
    ["a spec that is not text", { "is-odd": ["^3.0.1"] }],
    ["the package's own folder", { "is-odd": "." }],
    ["the folder above", { "is-odd": ".." }],
    ["a folder inside", { "is-odd": ".evil" }],
    ["a file beside the package", { "is-odd": "evil.tgz" }],
    ["a file beside the package, in capitals", { "is-odd": "x.TAR" }],
    ["a version that ends like a file", { "is-odd": "1.0.0-x.tgz" }],
    ["a file under an alias", { "string-width-cjs": "npm:string-width@evil.tgz" }],
    ["an alias npm would add by itself", { "is-odd": "npm:is-even@1.0.0" }],
    ["the same as a required peer", { "is-odd": "npm:is-even@1.0.0" }, "peerDependencies"],
    ["a known alias name for another package", { "string-width-cjs": "npm:evil-pkg@^4.2.0" }],
    ["words with a space", { "is-odd": "evil pkg" }],
    ["the known optional peer alias, not optional here", { "@typescript/native": "npm:typescript@^7.0.0" }, "peerDependencies"],
    ["the known optional peer alias as a plain dependency", { "@typescript/native": "npm:typescript@^7.0.0" }],
    ["a section that is not a list", "file:../../evil.tgz"],
  ]) {
    const got = inside({ "node_modules/is-number": { ...entry("is-number", "7.0.0"), [section]: deps }, ...odd });
    assert.deepEqual(names(got), ["node_modules/is-number"], why);
  }
  assert.match(inside({ "node_modules/is-number": { ...entry("is-number", "7.0.0"), dependencies: { "is-odd": "file:../../evil.tgz" } }, ...odd })[0], /asks for is-odd from file:\.\.\/\.\.\/evil\.tgz, which is not a version of the registry package is-odd/);
  assert.deepEqual(names(inside({ "node_modules/is-number/node_modules/is-even": { version: "1.0.0", inBundle: true, dependencies: { "is-odd": "https://evil.example/x.tgz" } } })), ["node_modules/is-number/node_modules/is-even"], "a bundled entry's dependencies are read as well");
  assert.deepEqual(inside({ "node_modules/is-number": { ...entry("is-number", "7.0.0"), dependencies: { a: "^1.0.0", b: ">=1.2.3 <2 || 3.x", c: "*", d: "", e: "latest", "string-width-cjs": "npm:string-width@^4.2.0", h: "~1.2.3-beta.1+build", j: ">= 2.1.2 < 3", k: "1.x || >=2.5.0 || 5.0.0 - 7.2.3", l: "^0.0.0-experimental-1a2b3c", m: "v1.2.3", n: "=1.0.0", o: "next-11", p: "2", q: "~> 1" }, peerDependencies: { i: "1 - 2", "@typescript/native": "npm:typescript@^7.0.0-dev" }, peerDependenciesMeta: { "@typescript/native": { optional: true } }, bin: { x: "cli.js" }, engines: { node: ">=18" } } }), [], "ranges, tags and aliases as npm writes them");
  // An optional peer alias is installed after all once another entry asks for the same name (npm 10 put isarray at node_modules/ms).
  const peer = inside({ "node_modules/is-number": { ...entry("is-number", "7.0.0"), dependencies: { inherits: "1.0.0" }, peerDependencies: { ms: "npm:isarray@1.0.0" }, peerDependenciesMeta: { ms: { optional: true } } }, "node_modules/inherits": { ...entry("inherits"), dependencies: { ms: ">=0.1.0" } } });
  assert.deepEqual(names(peer), ["node_modules/is-number"]);
  assert.match(peer[0], /asks for ms from npm:isarray@1\.0\.0/);
  // A link is a link whatever else the entry says.
  assert.deepEqual(names(inside({ "node_modules/linked": { ...entry("linked"), link: true }, "node_modules/is-number/node_modules/one": { version: "1.0.0", inBundle: true, link: 1 } })), ["node_modules/linked", "node_modules/is-number/node_modules/one"]);
});

test("the lockfiles npm writes for the packs' own apps raise no alarm", () => {
  // Real npm output, kept in the repo: the lockfile the static-site pack ships as a starter file.
  assert.deepEqual(lockfileProblems(read(repo, "packs/static-site/starter/package-lock.json")), []);
  // And one for glob 10, whose tree carries aliases the app never asked for (string-width-cjs, strip-ansi-cjs, wrap-ansi-cjs).
  const glob = read(repo, "scripts/fixtures/lockfiles/glob-10.package-lock.json");
  assert.equal(Object.entries(JSON.parse(glob).packages).filter(([key, e]) => key && e.name).length, 3, "the fixture holds the three aliases");
  assert.deepEqual(lockfileProblems(glob, JSON.stringify({ name: "glob-app", version: "1.0.0", dependencies: { glob: "^10.4.5" } })), []);
});

test("no ordinary command records a file the thread edited (#425): after pull, ack, install and pack add the edits are still reviewed", () => {
  const sums = (app, paths) => Object.fromEntries(paths.map((p) => [p, sha(read(app, p))]));
  const recorded = (app, p, hash) => { const lock = lockOf(app); return lock.files[p] === hash || lock.starters?.[p]?.installed === hash || lock.starters?.[p]?.seen === hash || JSON.stringify(lock.generated ?? {}).includes(hash); };
  const edits = {
    ".claude/hooks/check.mjs": "\n// edited by hand\n", // a managed harness file
    ".claude/packs/artifact/pack.json": "\n", // a pack's own description
    "src/main.ts": '\nconsole.log("mine");\n', // a starter file the lock tracks
    ".nvmrc": "\n", // a bootstrap file
  };
  const runs = [
    ["pull"], ["pull", "--force"], ["pull", "--live-check"], ["ack"], ["ack", "src/main.ts", ".nvmrc", "instructions"], ["install"], ["install", "--discovery"],
    ["pack", "add", "web"], ["pack", "add", "web", "--force"], ["pack", "add", "roadmap"], ["pack", "add", "artifact"], ["pack", "remove", "artifact"], ["hooks"], ["check"], ["health"], ["sync"],
  ];
  for (const run of runs) {
    const app = building();
    commit(app, "chore: start building");
    land(app, "feat/own");
    for (const [p, more] of Object.entries(edits)) put(app, p, read(app, p) + more);
    put(app, "src/evil.ts", "export const evil = 1;\n"); // a file of the thread's own
    const pkg = json(app, "package.json");
    put(app, "package.json", { ...pkg, scripts: { ...pkg.scripts, postinstall: "node own.js" } });
    const mine = sums(app, [...Object.keys(edits), "src/evil.ts", "package.json"]);
    master(app, ...run); // refused or not: what counts is what it left in the lock
    const still = Object.entries(mine).filter(([p, hash]) => sha(read(app, p)) === hash || p === "package.json");
    assert.ok(still.length >= 4, `${run.join(" ")}: the edits are still there (--force puts the two harness files back) (${still.map(([p]) => p).join(", ")})`);
    for (const [p] of still) assert.equal(recorded(app, p, sha(read(app, p))), false, `${run.join(" ")}: the lock does not record ${p} as edited`);
    put(app, ".claude/studio/lock.json", { ...lockOf(app), since: "2026-01-01" }); // the lock is in the diff, as after any sync
    commit(app, "feat: my own changes");
    assert.match(push(app).stderr, NEEDS, `${run.join(" ")}: the push gate still asks for a review`);
    // Each edit alone, on top of what the command left: none of them is taken for a harness file.
    const harness = JSON.parse(gate(app, "review-precheck.mjs", "risk", "--json").stdout).harness;
    const names = changed(app);
    assert.ok(harness <= names.length - still.length, `${run.join(" ")}: ${harness} of ${names.length} changed files count as the harness's own, the ${still.length} edited ones do not`);
  }
});

test("every lockfile npm writes is read, wherever it is; a deleted one is nothing to read", () => {
  const app = building();
  npmInstall(app);
  const server = lockfileFor({ name: "server", version: "0.0.0", dependencies: { "dep-1": "^1.0.0" } }, 150);
  put(app, "server/package-lock.json", server);
  commit(app, "chore: start building");
  assert.equal(riskOf(app).reviewer, "reviewer", "two new clean lockfiles: neither counts for the size");
  put(app, "server/package-lock.json", { ...server, packages: { ...server.packages, "node_modules/dep-7": { version: "1.0.7", resolved: "git+https://github.com/someone/dep-7.git#abc", integrity: "sha512-x" } } });
  put(app, "tools/npm-shrinkwrap.json", { ...server, packages: { ...server.packages, "node_modules/dep-8": { version: "1.0.8", resolved: "https://registry.npmjs.org/dep-8/-/dep-8-1.0.8.tgz" } } });
  commit(app, "chore: server and tools");
  const risk = riskOf(app);
  assert.equal(risk.reviewer, "reviewer-deep");
  assert.deepEqual(risk.lockfile.map((x) => x.split(": ").slice(0, 2).join(": ")).sort(), ["server/package-lock.json: node_modules/dep-7", "tools/npm-shrinkwrap.json: node_modules/dep-8"]);
  assert.match(push(app).stderr, /server\/package-lock\.json: node_modules\/dep-7: comes from git\+https/);
  assert.deepEqual(JSON.parse(gate(app, "review-precheck.mjs", "--json").stdout).findings.filter((x) => x.id === "lockfile-source").map((x) => x.where).sort(), ["server/package-lock.json", "tools/npm-shrinkwrap.json"]);

  const gone = building();
  npmInstall(gone);
  commit(gone, "chore: start building");
  land(gone, "chore/no-lockfile");
  assert.equal(git(gone, "rm", "-q", "package-lock.json").status, 0);
  commit(gone, "chore: drop the lockfile");
  assert.deepEqual(riskOf(gone).lockfile, []);
  assert.doesNotMatch(push(gone).stderr, /npm registry|not valid JSON/, "judged by its size as before, with no false alarm");
});

// ---------- fix 2: a release that only moves the version ----------

/** An app on main with code, a package.json and its lockfile, on a release branch. */
function released() {
  const app = building();
  npmInstall(app);
  put(app, "CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n- Split a bill.\n");
  commit(app, "chore: start building");
  land(app, "release/v0.1.0");
  return app;
}
/** What `release-cut` and `npm install --package-lock-only` leave: the version in package.json, twice in the lockfile, and the changelog section. */
function bump(app, version, { pkg = (p) => p, lock = (l) => l } = {}) {
  const p = pkg({ ...json(app, "package.json"), version });
  put(app, "package.json", p);
  const l = json(app, "package-lock.json");
  l.version = version;
  l.packages[""].version = version;
  put(app, "package-lock.json", lock(l));
  put(app, "CHANGELOG.md", read(app, "CHANGELOG.md").replace("## [Unreleased]", `## [Unreleased]\n\n## [${version}] - 2026-11-28`));
}

test("a release commit that only moves the version asks for no review or QA at the push gate and the merge gate", () => {
  const app = released();
  bump(app, "0.1.0");
  commit(app, "chore(release): v0.1.0");
  assert.deepEqual(changed(app).sort(), ["CHANGELOG.md", "package-lock.json", "package.json"]);
  const r = push(app);
  assert.equal(r.status, 0, `the push gate asks for nothing: ${r.stderr}`);

  // The merge gate (the PreToolUse hook on the merge call) reads the same answer.
  assert.equal(git(app, "remote", "add", "origin", "https://github.com/me/demo.git").status, 0);
  const transcript = join(app, ".git", "t.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "c1", name: "mcp__github__pull_request_read", input: { method: "get_check_runs", owner: "me", repo: "demo", pullNumber: 7 } }] } })}\n${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: JSON.stringify({ check_runs: [{ name: "CI gate", status: "completed", conclusion: "success" }] }) }] } })}\n`);
  const merge = (tool) => spawnSync(process.execPath, [join(app, ".claude/hooks/check.mjs"), "merge"], { cwd: app, encoding: "utf8", env, input: JSON.stringify({ tool_name: tool, transcript_path: transcript, tool_input: { owner: "me", repo: "demo", pullNumber: 7 } }) });
  const auto = merge("mcp__github__enable_pr_auto_merge");
  assert.equal(auto.status, 0, `auto-merge is not blocked for results: ${auto.stderr}`);
  assert.doesNotMatch(merge("mcp__github__merge_pull_request").stderr, /review and QA results/);

  // Code beside the bump: everything is judged as before.
  put(app, "src/modules/split.ts", "export const share = (total: number, people: number) => total / people;\n");
  commit(app, "feat: split");
  assert.match(push(app).stderr, NEEDS);
  assert.match(merge("mcp__github__enable_pr_auto_merge").stderr, /review and QA results/);
});

test("a release commit with anything else in package.json or the lockfile is judged as before", () => {
  const cases = {
    "a dependency beside the version": { pkg: (p) => ({ ...p, dependencies: { ...p.dependencies, "left-pad": "^1.3.0" } }) },
    "a script beside the version": { pkg: (p) => ({ ...p, scripts: { ...p.scripts, postinstall: "node x.js" } }) },
    "a resolved package changed in the lockfile": { lock: (l) => ({ ...l, packages: { ...l.packages, "node_modules/dep-3": { ...l.packages["node_modules/dep-3"], resolved: "https://example.com/dep-3.tgz" } } }) },
    "a package added to the lockfile": { lock: (l) => ({ ...l, packages: { ...l.packages, "node_modules/extra": { version: "9.9.9" } } }) },
    "a lockfile left on another version": { lock: (l) => ({ ...l, version: "0.0.9" }) },
  };
  for (const [name, change] of Object.entries(cases)) {
    const app = released();
    bump(app, "0.1.0", change);
    commit(app, "chore(release): v0.1.0");
    assert.match(push(app).stderr, NEEDS, name);
  }
});

test("versionOnly names the files of a pure version bump, read against where the branch left main", () => {
  const app = released();
  bump(app, "0.1.0");
  commit(app, "chore(release): v0.1.0");
  assert.deepEqual([...versionOnly(app, "main", ["package-lock.json", "package.json"])].sort(), ["package-lock.json", "package.json"]);
  assert.deepEqual([...versionOnly(app, "main", ["package-lock.json"])], [], "a lockfile alone is not a bump");

  // main moves on with a new dependency after the release branch left it: the branch's own diff is still only the version.
  assert.equal(git(app, "switch", "-q", "main").status, 0);
  const p = json(app, "package.json");
  put(app, "package.json", { ...p, dependencies: { ...p.dependencies, "left-pad": "^1.3.0" } });
  commit(app, "feat: a dependency");
  assert.equal(git(app, "switch", "-q", "release/v0.1.0").status, 0);
  assert.equal(push(app).status, 0);

  // A package.json that is new in the diff has no version to move from: not a bump.
  const fresh = building();
  commit(fresh, "chore: start building");
  assert.deepEqual([...versionOnly(fresh, "main", ["package.json"])], []);
});

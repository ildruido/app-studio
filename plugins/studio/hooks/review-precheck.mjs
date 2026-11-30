#!/usr/bin/env node
// The mechanical part of a code review, before the reviewer agent starts: process rules and greppable
// rules over the diff. Prints findings; the reviewer decides which are real and how severe (a hit is a
// lead, not a verdict). Always exits 0. Node built-ins only. Shared studio harness file: change it in app-studio.
//
//   node .claude/hooks/review-precheck.mjs [--base main] [--json]
//   node .claude/hooks/review-precheck.mjs risk [--base main] [--json]   which reviewer agent to run (below)
//
// Rules come from the installed packs: `.claude/packs/<name>/review-rules.json`
//   { "rules": [ { "id", "severity": "blocking"|"check", "message",
//                  "paths": ["<regex on the file path>"], "except": ["<regex>"], "added": "<regex on an added line>",
//                  "unlessPack": ["<pack>"]            skip the rule when any of these packs is installed
//                  "hostsExcept": ["<host suffix>"]    "added" is ignored; flags http(s) hosts not on this list
//                  "newTopLevelNotIn": "<file>"        a file added at a top level name that file doesn't mention
//                  "modifiedFiles": true } ] }          flags changed (not added or deleted) files matching "paths"
// A pack file may also carry "risky": ["<regex on the file path>"]: the areas whose changes need the deeper
// reviewer (`risk`). A diff is high risk when it touches such a path or changes more than RISK_LINES lines.
// The core knows no pack and no app feature: everything pack-specific lives in those files.
//
// A harness sync or `pack add` changes many harness files at once. Those were reviewed in app-studio, so a changed file
// that is exactly what `.claude/studio/lock.json` records (`harnessFiles`) is no lead, counts for no risk, and needs no
// review or QA result at the push and merge gates. A harness file edited by hand no longer matches the lock and still does.
// The same holds for what `install` and `pack add` write outside the harness folders while an app is set up: the bootstrap files
// `install --discovery` puts in place (recorded like starter files) and `package.json` when code can rebuild it: the base branch's
// file plus nothing but entries the app's packs ship (`packageJsonFromPacks`; no record in the lock is trusted for this).
// A lockfile npm wrote (`package-lock.json`, `npm-shrinkwrap.json`, in any folder) is never exempt for being generated.
// Code reads every new or changed one (`lockfileProblems`): each package must come from the npm registry address of its own name
// and version and carry an integrity hash, or the diff needs the deeper reviewer and the entries are named. A new
// lockfile that passes does not count for the size of the diff, so its thousands of generated lines alone ask for no deep review.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?: \S/;
const SECRETS = [
  [/sk-ant-[A-Za-z0-9_-]{10,}/, "an Anthropic key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key id"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "a GitHub token"],
  [/(api[_-]?key|secret|token|passw(or)?d)["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i, "a hard-coded credential"],
];
const RISK_LINES = 400;
const isTest = (p) => /(^|\/)(tests?|e2e|__tests__)\//.test(p) || /\.(test|spec)\.[jt]sx?$|\.test\.mjs$/.test(p);

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

const LOCK = ".claude/studio/lock.json";
// The same hash the sync tool writes into the lock: sha256 of the text, line endings aside.
const hashText = (text) => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
const readJson = (text) => { try { return JSON.parse(text ?? ""); } catch { return null; } };

const REGISTRY = "https://registry.npmjs.org/";
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
// What npm takes for a package name and a version. Checked before an address is built from them: a `/..` or a `#` in either
// would make the expected address one that npm fetches from somewhere else.
const NPM_NAME = /^(@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
// What an entry may ask for as a dependency: a range of versions as semver writes it (comparators, `x` and `*`, ` - `, `||`) or a
// tag (one plain word). Nothing else: npm reads a spec with a `:` or a `/` as an address, a folder or a repo, one that starts
// with `.` as a folder, and one that ends in `.tgz` or `.tar` as a file beside the package that asks.
const PART = /^(?:[<>=~^]*v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?|[<>=~^]+|-|\|\|)$/;
const isRange = (spec) => !/\.(?:tgz|tar\.gz|tar)$/i.test(spec) && (/^[A-Za-z][A-Za-z0-9-]*$/.test(spec) || spec.split(/\s+/).filter(Boolean).every((part) => PART.test(part)));
// Aliases that real dependency trees carry without the app asking: `@isaacs/cliui` (under glob 10 and others) installs the
// CommonJS versions of three packages under a `-cjs` name. Each pair is fixed here; any other alias has to be the app's own.
const KNOWN_ALIASES = { "string-width-cjs": "string-width", "strip-ansi-cjs": "strip-ansi", "wrap-ansi-cjs": "wrap-ansi" };
// And one that real trees ask for as an optional peer only (`@typescript-eslint/typescript-estree`): it gets no entry of its own.
const KNOWN_PEER_ALIASES = { "@typescript/native": "typescript" };
/**
 * What code can say about a lockfile: the package entries that are not what their name says, as "<entry>: <why>" lines. An entry
 * must have a plain npm name and version, install from the npm registry address of exactly that name and version
 * (`<registry>/<name>/-/<name>-<version>.tgz`: a trusted name pointing at another package's tarball is named) and carry an
 * integrity hash. An entry that installs another package under its name (an alias, `name` in the entry) passes only at the top
 * level and only when the app's own `package.json` (`pkgText`, the file beside the lockfile) asks for exactly that alias
 * (`npm:<name>@...`), or it is one of the few `KNOWN_ALIASES`. What the lockfile says about itself (its root entry, another
 * entry's `dependencies`) proves nothing: those lines are written by hand as easily as the entry.
 * The root package is not an entry, and neither is a package bundled inside another's tarball: npm records no source for those
 * (the parent's hash covers them), so `inBundle` counts only for an entry with no `resolved`, nested under a parent package that is
 * itself listed, whose place is a plain path and whose `name` and `version` are plainly that package's (npm installs an entry
 * without `resolved` from those two, so a `file:` path, an address or another name there is a source too). A bundled entry that
 * names a source in any of these ways is hand-written and is checked like any other. Every entry, bundled or not, may ask for its
 * own dependencies only as versions of registry packages (a semver range or a tag; an alias only for a known pair): npm follows an address, a folder or a file written there as well, and adds an aliased package by itself. A lockfile that cannot be read this way is one problem itself.
 */
export function lockfileProblems(text, pkgText = null) {
  const lock = readJson(text);
  if (!lock || typeof lock !== "object") return ["not valid JSON"];
  if (!lock.packages || typeof lock.packages !== "object") return ["no `packages` list (an old lockfile format): its entries cannot be checked"];
  const pkg = readJson(pkgText);
  const asked = (alias, name) => DEP_SECTIONS.some((s) => isObject(pkg?.[s]) && Object.hasOwn(pkg[s], alias) && typeof pkg[s][alias] === "string" && pkg[s][alias].startsWith(`npm:${name}@`));
  const out = [];
  for (const [key, e] of Object.entries(lock.packages)) {
    if (key === "") continue;
    const parent = key.includes("/node_modules/") ? key.slice(0, key.lastIndexOf("/node_modules/")) : null;
    const at = key.lastIndexOf("node_modules/");
    const own = at === -1 ? null : key.slice(at + "node_modules/".length);
    // The key is a plain path of package folders: a `..` in it would put the package somewhere else than under its parent.
    const path = key.split(/(?:^|\/)node_modules\//);
    const placed = path[0] === "" && path.length > 1 && path.slice(1).every((part) => NPM_NAME.test(part));
    const knownAlias = (n) => Object.hasOwn(KNOWN_ALIASES, own) && KNOWN_ALIASES[own] === n;
    // What the entry says its own dependencies are: npm follows these too, and fetches from an address or a folder written there.
    const specs = [];
    for (const section of DEP_SECTIONS) {
      if (e?.[section] === undefined) continue;
      if (!isObject(e[section])) {
        specs.push(`its ${section} are not a list`);
        continue;
      }
      for (const [dep, spec] of Object.entries(e[section])) {
        if (typeof spec === "string" && isRange(spec)) continue;
        // An alias here makes npm add the aliased package itself, with no entry to read (an optional peer too, once another entry
        // asks for the same name): only a known pair.
        const to = typeof spec === "string" && spec.startsWith("npm:") && spec.lastIndexOf("@") > 4 ? [spec.slice(4, spec.lastIndexOf("@")), spec.slice(spec.lastIndexOf("@") + 1)] : null;
        const optionalPeer = section === "peerDependencies" && isObject(e.peerDependenciesMeta) && Object.hasOwn(e.peerDependenciesMeta, dep) && e.peerDependenciesMeta[dep]?.optional === true;
        const known = (pairs) => Object.hasOwn(pairs, dep) && pairs[dep] === to[0];
        if (to && NPM_NAME.test(to[0]) && isRange(to[1]) && (known(KNOWN_ALIASES) || (optionalPeer && known(KNOWN_PEER_ALIASES)))) continue;
        specs.push(`asks for ${dep} from ${String(typeof spec === "string" ? spec : JSON.stringify(spec)).slice(0, 80)}, which is not a version of the registry package ${dep}`);
      }
    }
    if (specs.length) {
      out.push(`${key}: ${specs.join("; ")}`);
      continue;
    }
    // Bundled: npm installs an entry with no `resolved` from its `name` and `version`, so those must say nothing but the key's own package.
    if (e?.inBundle === true && e.resolved === undefined && !e.link && parent && Object.hasOwn(lock.packages, parent) && placed && typeof e.version === "string" && SEMVER.test(e.version) && (e.name === undefined || e.name === own || knownAlias(e.name))) continue;
    const why = [];
    if (!placed && own !== null) why.push("its place is not a plain path of package folders");
    const name = typeof e?.name === "string" ? e.name : e?.name === undefined ? own : null;
    const plain = typeof name === "string" && NPM_NAME.test(name) && typeof e?.version === "string" && SEMVER.test(e.version);
    if (typeof e?.resolved !== "string" || !e.resolved.startsWith(REGISTRY)) why.push(e?.link ? "a link to a local folder, not the npm registry" : typeof e?.resolved === "string" ? `comes from ${e.resolved.slice(0, 80)}, not the npm registry` : e?.inBundle === true ? "marked as bundled, but its name or version is not plainly the package its place says (npm would install what they name)" : "names no source");
    else if (e.link) why.push("a link to a local folder, not the npm registry");
    else if (!plain || e.resolved !== `${REGISTRY}${name}/-/${name.slice(name.lastIndexOf("/") + 1)}-${e.version}.tgz`) why.push(`comes from ${e.resolved.slice(0, 120)}, which is not the npm registry address of ${plain ? `${name}@${e.version}` : "a plain package name and version"}`);
    else if (name !== own && !knownAlias(name) && !(key === `node_modules/${own}` && asked(own, name))) why.push(`installs the package ${name} under the name ${own}, and the app's package.json does not ask for that`);
    if (typeof e?.integrity !== "string" || !/^sha(1|256|384|512)-\S+/.test(e.integrity)) why.push("no integrity hash");
    if (why.length) out.push(`${key}: ${why.join("; ")}`);
  }
  return out;
}

const PKG = "package.json";
const isLockfile = (p) => /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(p);
const LOCKFILE_SHOWN = 20;
/**
 * What code found in the lockfiles among `names` (the changed files that are not the harness's own): `problems` as
 * "<file>: <entry>: <why>", and `clean`, the lockfiles that are new in the diff and have none. A deleted lockfile has nothing to read.
 */
export function lockfileCheck(root, from, names) {
  const problems = [];
  const clean = new Set();
  for (const p of names.filter(isLockfile)) {
    const text = git(["show", `HEAD:${p}`], root);
    if (text === null) continue;
    const found = lockfileProblems(text, git(["show", `HEAD:${p.replace(/[^/]+$/, PKG)}`], root)); // aliases are read from the package.json beside it
    for (const x of found) problems.push(`${p}: ${x}`);
    if (!found.length && git(["show", `${from}:${p}`], root) === null) clean.add(p);
  }
  return { problems, clean };
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// One text for a JSON value whatever order its keys are in.
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(",")}]` : isObject(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v));
/**
 * True when `pack add` alone explains the committed `package.json` (`now`): it is written the way code writes it, and it is the
 * base branch's file (`was`; with none, the file `pack add` starts a new app from, named after the lock's app) with nothing taken
 * away or changed and nothing added but entries one of the app's packs ships (`packageJson` in `.claude/packs/<pack>/pack.json`,
 * read through `packFile`, which returns null for a pack file that is not the harness's own). Nothing the app's lock says about
 * `package.json` itself is believed: a script or a dependency written by hand is in no pack, so the file stays under review.
 */
export function packageJsonFromPacks(was, now, lock, packFile) {
  const pkg = readJson(now);
  if (now === null || !isObject(pkg) || now.replace(/\r\n/g, "\n") !== `${JSON.stringify(pkg, null, 2)}\n`) return false;
  const slug = lock?.app?.slug;
  const base = was === null ? (typeof slug === "string" && /^[a-z0-9][a-z0-9-]*$/.test(slug) ? { name: slug, version: "0.0.0", private: true, type: "module", engines: { node: ">=22" } } : null) : readJson(was);
  if (!isObject(base)) return false;
  const offered = new Map(); // "<section>\0<key>" -> the values the app's packs ship for it
  for (const name of Object.keys(lock?.packs ?? {})) {
    const add = readJson(packFile(`.claude/packs/${name}/pack.json`))?.packageJson;
    for (const [section, entries] of Object.entries(isObject(add) ? add : {}))
      for (const [key, value] of Object.entries(isObject(entries) ? entries : {})) offered.set(`${section}\0${key}`, [...(offered.get(`${section}\0${key}`) ?? []), canon(value)]);
  }
  if (Object.keys(base).some((key) => !Object.hasOwn(pkg, key))) return false;
  for (const [section, value] of Object.entries(pkg)) {
    const old = Object.hasOwn(base, section) ? base[section] : undefined;
    if (old !== undefined && canon(old) === canon(value)) continue;
    if (!isObject(value) || (old !== undefined && !isObject(old))) return false;
    if (Object.keys(old ?? {}).some((key) => !Object.hasOwn(value, key))) return false;
    for (const [key, v] of Object.entries(value)) {
      if (old && Object.hasOwn(old, key) ? canon(old[key]) !== canon(v) : !offered.get(`${section}\0${key}`)?.includes(canon(v))) return false;
    }
  }
  return true;
}

/**
 * The changed files that are the harness's own, exactly as the lock at HEAD records them: a managed file or an untouched pack
 * starter file whose committed text has the lock's hash, a managed file the sync removed (in the base lock, gone from this one),
 * and the lock itself. Also `package.json` when code can rebuild it from the base branch's file and the packs
 * (`packageJsonFromPacks`). A lockfile is one only where a pack ships it as a starter file. Read from the commits, not
 * the folder, because the gates judge the commit. Empty where there is no lock (app-studio itself) or the diff does not change the
 * lock (no sync, no pack change: nothing moved a harness file on purpose).
 */
export function harnessFiles(root, ref, names) {
  const out = new Set();
  if (!names.includes(LOCK)) return out;
  const lock = readJson(git(["show", `HEAD:${LOCK}`], root));
  if (!lock) return out;
  const files = lock.files ?? {};
  const starters = lock.starters ?? {};
  const before = readJson(git(["show", `${ref}:${LOCK}`], root))?.files ?? {};
  out.add(LOCK);
  for (const p of names) {
    const want = typeof files[p] === "string" ? files[p] : typeof starters[p]?.installed === "string" ? starters[p].installed : null;
    const text = want || p in before ? git(["show", `HEAD:${p}`], root) : null;
    if (want ? text !== null && hashText(text) === want : p in before && !(p in files) && text === null) out.add(p);
  }
  if (names.includes(PKG) && !out.has(PKG)) {
    const from = (git(["merge-base", ref, "HEAD"], root) ?? "").trim() || ref;
    // A pack's own file counts when this diff left it alone (it was judged when it came in) or it is the lock's.
    const packFile = (p) => (!names.includes(p) || out.has(p) ? git(["show", `HEAD:${p}`], root) : null);
    if (packageJsonFromPacks(git(["show", `${from}:${PKG}`], root), git(["show", `HEAD:${PKG}`], root), lock, packFile)) out.add(PKG);
  }
  return out;
}

/** [{ path, line, text }] for every added line of a unified diff with no context. */
export function addedLines(diff) {
  const out = [];
  let path = null;
  let line = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) path = l === "+++ /dev/null" ? null : l.slice(6);
    else if (l.startsWith("@@")) line = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
    else if (path && l.startsWith("+")) out.push({ path, line: line++, text: l.slice(1) });
  }
  return out;
}

/** Agents whose file this change itself adds (`.claude/agents/<name>.md`, absent on the base), e.g. through a harness sync or
 *  `pack add`. A session lists its agents when it starts, so the one that made the change may not be offered them. */
export function addedAgents(root, range) {
  return (git(["diff", "--name-only", "--diff-filter=A", range, "--", ".claude/agents"], root) ?? "")
    .split("\n")
    .map((n) => /^\.claude\/agents\/([^/]+)\.md$/.exec(n)?.[1])
    .filter(Boolean);
}
/** What to do when the session doesn't offer an agent this change added: the same instructions and model, run through a general-purpose agent. */
export const standIn = (agent) =>
  `\`${agent}\` is new in this change and a session lists its agents when it starts: if the Agent tool doesn't offer it, run a general-purpose agent told to read and follow \`.claude/agents/${agent}.md\`, on the model that file names`;

/** Which reviewer agent a diff needs, decided by code from the packs' "risky" path patterns and the size of the diff. */
export function risk(root, base = "main") {
  const ref = git(["rev-parse", "--verify", "-q", `origin/${base}`], root) ? `origin/${base}` : git(["rev-parse", "--verify", "-q", base], root) ? base : null;
  if (!ref) return { error: `no base branch "${base}" to compare with` };
  // In a shallow clone `...` has no merge base: fall back to comparing with the base tip.
  const range = git(["diff", "--name-only", `${ref}...HEAD`], root) !== null ? `${ref}...HEAD` : `${ref}..HEAD`;
  const all = (git(["diff", "--name-only", range], root) ?? "").split("\n").filter(Boolean);
  // Harness files as the lock records them were reviewed in app-studio: the risk is rated on the rest.
  const harness = harnessFiles(root, ref, all);
  const names = all.filter((n) => !harness.has(n));
  // A lockfile in the diff is read by code. A new one that passes is npm's output, not written code: it does not count for the size.
  const from = (git(["merge-base", ref, "HEAD"], root) ?? "").trim() || ref;
  const { problems: lockfile, clean } = lockfileCheck(root, from, names);
  const lines = (git(["diff", "--numstat", "--no-renames", range], root) ?? "").split("\n").reduce((n, l) => {
    const [plus, minus, path] = l.split("\t");
    return harness.has(path) || clean.has(path) ? n : n + (Number(plus) || 0) + (Number(minus) || 0);
  }, 0);
  const dir = join(root, ".claude", "packs");
  const patterns = [];
  for (const pack of existsSync(dir) ? readdirSync(dir) : []) {
    try { for (const re of JSON.parse(readFileSync(join(dir, pack, "review-rules.json"), "utf8")).risky ?? []) patterns.push({ pack, re: new RegExp(re) }); } catch { /* no rule file */ }
  }
  const paths = names.filter((n) => patterns.some((p) => p.re.test(n)));
  const big = lines > RISK_LINES;
  const high = paths.length > 0 || big || lockfile.length > 0;
  const reviewer = high ? "reviewer-deep" : "reviewer";
  return { risk: high ? "high" : "routine", reviewer, newAgents: addedAgents(root, range), paths, lines, harness: harness.size, lockfile, because: [...(paths.length ? ["risky paths"] : []), ...(big ? [`more than ${RISK_LINES} lines changed`] : []), ...(lockfile.length ? [`${lockfile.length} lockfile ${lockfile.length === 1 ? "entry" : "entries"} not from the npm registry address of its own package, or without an integrity hash`] : [])] };
}

export function renderRisk(r) {
  if (r.error) return `review-precheck: ${r.error}`;
  const out = [`risk: ${r.risk}`, `Run the \`${r.reviewer}\` agent (${r.lines} lines changed${r.because.length ? `; ${r.because.join(", ")}` : ""}).`];
  if (r.newAgents?.includes(r.reviewer)) out.push(`${standIn(r.reviewer)}.`);
  for (const p of r.paths) out.push(`- ${p}`);
  for (const p of (r.lockfile ?? []).slice(0, LOCKFILE_SHOWN)) out.push(`- ${p}`);
  if ((r.lockfile?.length ?? 0) > LOCKFILE_SHOWN) out.push(`- and ${r.lockfile.length - LOCKFILE_SHOWN} more lockfile entries`);
  if (r.harness) out.push(`Not counted: ${r.harness} harness file(s) exactly as ${LOCK} records them (a sync, an install or a pack change; reviewed in app-studio).`);
  return out.join("\n");
}

function packRules(root) {
  const dir = join(root, ".claude", "packs");
  const packs = existsSync(dir) ? readdirSync(dir).filter((n) => existsSync(join(dir, n))) : [];
  const rules = [];
  for (const pack of packs) {
    const f = join(dir, pack, "review-rules.json");
    if (!existsSync(f)) continue;
    try {
      for (const r of JSON.parse(readFileSync(f, "utf8")).rules ?? []) rules.push({ ...r, pack });
    } catch (e) {
      rules.push({ id: "bad-rules-file", severity: "check", message: `${pack}/review-rules.json is not valid JSON`, pack, broken: true });
    }
  }
  return { packs, rules };
}

/** Leads for the reviewer's "does the scenario test this change" judgement. Empty outside app-studio. */
export function scenarioLeads(root, ref, names) {
  if (!names.some((n) => n === "releases/scenarios.json" || /^releases\/\d[^/]*\.json$/.test(n))) return [];
  const read = (txt) => { try { return JSON.parse(txt ?? "{}"); } catch { return {}; } };
  const now = read(existsSync(join(root, "releases/scenarios.json")) ? readFileSync(join(root, "releases/scenarios.json"), "utf8") : null).scenarios ?? [];
  const before = new Map((read(git(["show", `${ref}:releases/scenarios.json`], root)).scenarios ?? []).map((s) => [s.id, JSON.stringify(s)]));
  const byId = new Map(now.map((s) => [s.id, s]));
  const out = [];
  const changed = now.filter((s) => before.get(s.id) !== JSON.stringify(s));
  for (const s of changed) out.push({ id: "scenario-added", where: `releases/scenarios.json (${s.id}, ${s.where})`, message: `${before.has(s.id) ? "changed" : "new"} scenario: "${s.title}". Prompt: ${String(s.prompt).slice(0, 300)}` });
  const named = new Set();
  for (const n of names.filter((x) => /^releases\/\d[^/]*\.json$/.test(x))) {
    const c = read(existsSync(join(root, n)) ? readFileSync(join(root, n), "utf8") : null).checks ?? {};
    for (const id of [...(Array.isArray(c.branch) ? c.branch : []), ...(Array.isArray(c.main) ? c.main : [])]) if (typeof id === "string") named.add(id);
  }
  for (const id of named) {
    if (!byId.has(id)) out.push({ id: "scenario-unknown", where: id, message: "the release record names a scenario that is not in releases/scenarios.json" });
    else if (!changed.some((s) => s.id === id)) out.push({ id: "scenario-reused", where: id, message: `the release record reuses existing scenario "${byId.get(id).title}": judge whether it exercises this change` });
  }
  if (out.length && !names.some(isTest)) out.push({ id: "no-test-file", where: "diff", message: "scenarios are involved but no test file changed: where does a unit test prove the change?" });
  return out;
}

export function precheck(root, base = "main") {
  const findings = [];
  const add = (severity, id, where, message) => findings.push({ severity, id, where, message });
  const ref = git(["rev-parse", "--verify", "-q", base], root) ? base : git(["rev-parse", "--verify", "-q", `origin/${base}`], root) ? `origin/${base}` : null;
  if (!ref) return { error: `no base branch "${base}" to compare with`, findings };

  const range = `${ref}...HEAD`;
  const names = (git(["diff", "--name-only", range], root) ?? "").split("\n").filter(Boolean);
  const newFiles = (git(["diff", "--name-only", "--diff-filter=A", range], root) ?? "").split("\n").filter(Boolean);
  const modified = (git(["diff", "--name-only", "--diff-filter=M", range], root) ?? "").split("\n").filter(Boolean);
  const added = addedLines(git(["diff", "-U0", "--no-color", range], root) ?? "");
  const { packs, rules } = packRules(root);
  const harness = harnessFiles(root, ref, names);
  // A sync or pack change with nothing else but docs and harness notes beside it: not a change to the app's own behaviour.
  const syncOnly = harness.size > 0 && names.every((n) => harness.has(n) || /\.md$|^\.claude\//.test(n));

  // Process: commits.
  const log = git(["log", "--no-merges", "--format=%h%x1f%B%x1e", `${ref}..HEAD`], root) ?? "";
  for (const entry of log.split("\x1e").map((s) => s.trim()).filter(Boolean)) {
    const [hash, msg] = entry.split("\x1f");
    if (!CONVENTIONAL.test(msg.split("\n")[0])) add("check", "commit-format", hash, "commit subject is not a Conventional Commit");
    if (!/^Refs?:\s*\S/m.test(msg)) add("check", "commit-refs", hash, "commit has no `Refs:` line with the backlog item id");
  }
  // Process: CHANGELOG and harness-managed files.
  if (names.length && !names.includes("CHANGELOG.md") && !syncOnly) add("check", "changelog", "CHANGELOG.md", "the diff does not touch CHANGELOG.md (an entry under Unreleased is expected)");
  const lock = join(root, LOCK);
  if (existsSync(lock)) {
    let managed = [];
    try { managed = Object.keys(JSON.parse(readFileSync(lock, "utf8")).files ?? {}); } catch { /* unreadable lock: the health check says so */ }
    for (const p of names.filter((n) => managed.includes(n) && !harness.has(n))) add("blocking", "managed-file-edited", p, "edits a harness file managed by .claude/studio/lock.json (change it in app-studio, not here)");
  }

  // Security greps over added lines (docs and lockfiles are not code).
  const code = added.filter((a) => !/\.(md|lock)$|package-lock\.json$/.test(a.path));
  for (const a of code) {
    if (/\.innerHTML\s*[+]?=|insertAdjacentHTML\s*\(/.test(a.text) && !isTest(a.path)) add("check", "inner-html", `${a.path}:${a.line}`, "innerHTML / insertAdjacentHTML: textContent unless the text is a fixed literal");
    for (const [re, what] of SECRETS) {
      if (re.test(a.text)) { add(isTest(a.path) ? "check" : "blocking", "secret-like", `${a.path}:${a.line}`, `looks like ${what}`); break; }
    }
  }
  {
    const from = (git(["merge-base", ref, "HEAD"], root) ?? "").trim() || ref;
    const bad = lockfileCheck(root, from, names.filter((n) => !harness.has(n))).problems;
    for (const p of bad.slice(0, LOCKFILE_SHOWN)) add("blocking", "lockfile-source", p.slice(0, p.indexOf(": ")), p.slice(p.indexOf(": ") + 2));
    if (bad.length > LOCKFILE_SHOWN) add("blocking", "lockfile-source", "lockfiles", `and ${bad.length - LOCKFILE_SHOWN} more entries not from the npm registry address of its own package, or without an integrity hash`);
  }
  if (names.includes(".env") || newFiles.some((f) => /(^|\/)\.env(\.|$)/.test(f) && !/\.example$/.test(f))) add("blocking", "env-file", ".env", "an env file is part of the diff");

  // Scenario fit (app-studio only: apps have no releases/scenarios.json). Gather the inputs; the reviewer judges.
  const scen = scenarioLeads(root, ref, names);
  for (const l of scen) add("check", l.id, l.where, l.message);

  // Pack rules.
  for (const rule of rules) {
    if (rule.broken) { add(rule.severity, rule.id, `${rule.pack}`, rule.message); continue; }
    if ((rule.unlessPack ?? []).some((p) => packs.includes(p))) continue;
    const inPaths = (p) => (!rule.paths || rule.paths.some((re) => new RegExp(re).test(p))) && !(rule.except ?? []).some((re) => new RegExp(re).test(p));
    const tag = `[${rule.pack}] ${rule.message}`;
    if (rule.newTopLevelNotIn) {
      const f = join(root, rule.newTopLevelNotIn);
      const listed = existsSync(f) ? readFileSync(f, "utf8") : "";
      const seen = new Set();
      for (const p of newFiles.filter(inPaths)) {
        const top = p.split("/")[0];
        const key = p.includes("/") ? `${top}/` : top;
        if (seen.has(key) || listed.includes(key) || listed.includes(p)) continue;
        seen.add(key);
        add(rule.severity ?? "check", rule.id, p, tag);
      }
      continue;
    }
    if (rule.modifiedFiles) {
      for (const p of modified.filter(inPaths)) add(rule.severity ?? "check", rule.id, p, tag);
      continue;
    }
    if (rule.hostsExcept) {
      for (const a of added.filter((x) => inPaths(x.path))) {
        for (const m of a.text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
          const host = m[1].toLowerCase();
          if (host === "localhost" || host === "w3.org" || host.endsWith(".w3.org")) continue;
          if (!rule.hostsExcept.some((h) => host === h || host.endsWith(`.${h}`))) { add(rule.severity ?? "check", rule.id, `${a.path}:${a.line}`, `${tag} (${host})`); break; }
        }
      }
      continue;
    }
    if (!rule.added) continue;
    const re = new RegExp(rule.added);
    for (const a of added.filter((x) => inPaths(x.path) && re.test(x.text))) add(rule.severity ?? "check", rule.id, `${a.path}:${a.line}`, tag);
  }
  return { base: ref, files: names.length, harness: harness.size, findings };
}

export function render(result) {
  if (result.error) return `review-precheck: ${result.error}`;
  const f = result.findings;
  const lines = [`review-precheck: ${f.length} lead(s) in ${result.files} changed file(s) against ${result.base}. Leads, not verdicts: you judge each and its severity.`];
  for (const x of [...f].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1))) lines.push(`- ${x.severity.toUpperCase()} ${x.id} ${x.where}: ${x.message}`);
  if (!f.length) lines.push("- nothing mechanical found");
  if (result.harness) lines.push(`Not leads: ${result.harness} harness file(s) exactly as ${LOCK} records them (a sync or a pack change; reviewed in app-studio, nothing to review here).`);
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const a = process.argv.slice(2);
  const base = a.includes("--base") ? a[a.indexOf("--base") + 1] : "main";
  if (a[0] === "risk") {
    const r = risk(process.cwd(), base);
    console.log(a.includes("--json") ? JSON.stringify(r, null, 2) : renderRisk(r));
    process.exit(0);
  }
  const result = precheck(process.cwd(), base);
  console.log(a.includes("--json") ? JSON.stringify(result, null, 2) : render(result));
}

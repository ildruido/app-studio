// Claude Code hook runner. Cross-platform (Windows + Linux cloud sessions).
//   node .claude/hooks/check.mjs lint  -> PostToolUse: ESLint the file that was just edited
//   node .claude/hooks/check.mjs test  -> Stop: ESLint the TS/JS files changed since the last push (however they were
//                                          edited, also by shell commands), then run the unit tests before the turn ends
//   node .claude/hooks/check.mjs commit -> PreToolUse (Bash): run the harness health check before a git commit.
//                                          Also judges every GitHub call the command makes through the gh command line
//                                          (`gh api` with a method and a path, `gh pr merge`, `gh pr review`): a merge,
//                                          switching on auto-merge, a review and a file write get the same rules as the
//                                          merge and write modes below. A gh call whose target can't be read is refused.
//   node .claude/hooks/check.mjs merge  -> PreToolUse (GitHub merge tool): block a merge of this app's PR unless its
//                                          checks were read after the last push and all finished green
//                                          Also blocks it without a passing review and QA result for HEAD (verdict.mjs).
//                                          Also refuses, in every repo listed in the App profile's "Owner-merged repos" row,
//                                          a merge, switching on auto-merge and approving a PR: only the App Creator does that there.
//   node .claude/hooks/check.mjs write  -> PreToolUse (GitHub file-write tools): block writes to this app's repo that
//                                          skip the local clone (and so the health check)
//   Every mode that touches GitHub also refuses writes to the harness repo itself (app-studio): an app Project only files
//   `harness-idea` issues there, whatever anyone approves. Issues and issue comments stay allowed.
// Exit code 2 sends the output back to Claude as a blocking error to fix.
// Shared studio harness file: change it in app-studio, not in an app.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const mode = process.argv[2];

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}") ?? {};
  if (typeof input !== "object") input = {};
} catch {
  // No or invalid stdin: treat as an empty event.
}

// Any `git commit`, also inside a chain (`git add -A && git commit`) or with options (`git -C . commit`).
const isCommit = (cmd) => /(^|[\s;&|(])git(\s+-{1,2}\S+(\s+[^\s-]\S*)?)*\s+commit\b/.test(cmd ?? "");

/** True when `owner/repo` (or just `repo`) names the harness repo. */
const isHarnessRepo = (owner, repo) => /^app-studio$/i.test(`${repo ?? ""}`) && !!owner;
const HARNESS_MSG =
  "Blocked: nobody changes app-studio from an app Project, whoever approves it, and this includes marking a release as passed. " +
  "Changes to the harness happen only inside the app-studio Project. Decline, and offer the route that works: file a `harness-idea` issue (the harness-idea skill) " +
  "and point the App Creator to the app-studio Project.";

/** "owner/repo" from a remote URL, or null. */
const repoOf = (url) => {
  const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(`${url ?? ""}`.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
};
const isUrl = (word) => /^(\w+:\/\/|[\w.-]+@[\w.-]+:)/.test(word);

/**
 * Where the command substitution that starts at text[i] (`$(` or a backtick) ends: the index of its closing `)` or
 * backtick, or text.length when it never closes. Quotes and backslashes inside it are read, so a `)` in a quoted string does not end it.
 */
function subEnd(text, i) {
  const tick = text[i] === "`";
  let end = i + 1;
  let inner = null;
  for (let open = 0; end < text.length; end++) {
    const c = text[end];
    if (inner === "'") {
      if (c === "'") inner = null;
    } else if (c === "\\") end++;
    else if (inner === "$") {
      if (c === "'") inner = null;
    } else if (inner === '"') {
      if (c === '"') inner = null;
    } else if (tick) {
      if (c === "`") break; // inside backticks a quote hides nothing: the next backtick ends it
    } else if (c === "$" && text[end + 1] === "'") {
      inner = "$";
      end++;
    } else if (c === "'" || c === '"') inner = c;
    else if (c === "(") open++;
    else if (c === ")" && --open === 0) break;
  }
  return Math.min(end, text.length);
}

/** The command substitutions in a here-document body, as { inner, closed }: the command text inside each, and whether it ends. The words around them are text, never commands. */
function bodySubs(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") i++;
    else if ((body[i] === "$" && body[i + 1] === "(") || body[i] === "`") {
      const end = subEnd(body, i);
      out.push({ inner: body.slice(i + (body[i] === "`" ? 1 : 2), end), closed: end < body.length });
      i = end;
    }
  }
  return out;
}

const SHELL_READS = /(^|[;&|(])\s*(\w+=\S*\s+)*(\S*\/)?((ba|da|z|k)?sh|eval|source|\.)(\s|$)/;
const SHELL_NAME = /^(.*[\\/])?((ba|da|z|k)?sh|eval|source|\.)$/;
// Words that run the command written after them (`timeout 60 gh ...`): each with the options of its own that take a
// value, and how many words of its own (`words`: a duration, say) come before that command.
const WRAPPERS = {
  sudo: { valued: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir", "-R", "--chroot", "-T", "--command-timeout", "-U", "--other-user", "-r", "--role", "-t", "--type"] },
  doas: { valued: ["-u", "-C"] },
  env: { valued: ["-u", "--unset", "-C", "--chdir"] },
  time: { valued: ["-f", "--format", "-o", "--output"] },
  timeout: { valued: ["-s", "--signal", "-k", "--kill-after"], words: 1 },
  nice: { valued: ["-n", "--adjustment"] },
  ionice: { valued: ["-c", "--class", "-n", "--classdata", "-p", "--pid"] },
  stdbuf: { valued: ["-i", "--input", "-o", "--output", "-e", "--error"] },
  xargs: { valued: ["-I", "-n", "--max-args", "-P", "--max-procs", "-L", "--max-lines", "-d", "--delimiter", "-a", "--arg-file", "-E", "-s", "--max-chars"] },
  exec: { valued: ["-a"] },
  nohup: {},
  setsid: {},
  command: {},
  builtin: {},
  chronic: {},
  unbuffer: {},
};
// Shell words a command may follow, and the ones that take options and assignments of their own (`declare -x GH_REPO=...`).
const KEYWORDS = new Set(["{", "!", "then", "do", "else", "if", "elif", "while", "until", "export", "declare", "typeset", "readonly", "local"]);
const baseName = (word) => `${word ?? ""}`.split(/[\\/]/).pop();

/**
 * True when a shell reads the here-document that starts on this line (its text outside quotes), so its body is commands:
 * the shell is the command itself (`bash <<EOF`), or stands anywhere behind a keyword or a wrapper
 * (`then bash <<EOF`, `sudo -u app bash <<EOF`, `timeout 60 bash <<EOF`).
 */
function shellReadsBody(line) {
  for (const part of line.split(/[;&|()]/)) {
    const ws = part.trim().split(/\s+/).filter(Boolean);
    while (ws.length && (KEYWORDS.has(ws[0]) || /^[A-Za-z_]\w*=/.test(ws[0]))) ws.shift();
    if (!ws.length) continue;
    if (SHELL_NAME.test(ws[0])) return true;
    if (Object.hasOwn(WRAPPERS, baseName(ws[0])) && ws.slice(1).some((w) => SHELL_NAME.test(w))) return true;
  }
  return false;
}

/**
 * A command line without its here-document bodies, read the way the shell does: `<<WORD` starts one only where it is an
 * operator (not in quotes, a comment, `<<<` or after a backslash), also inside a command substitution. A body a shell
 * reads (`bash <<EOF`) stays, as commands. Under an unquoted word the shell still runs the body's command substitutions:
 * their command text goes to `subs`, to be read on its own, so no quote in the body's text can reach the commands after it.
 */
function dropHeredocs(command, subs) {
  const n = command.length;
  // `bare`: the current line's text outside quotes, at this level of substitution: what names the command that reads a body.
  const stack = [{ quote: null, depth: 0, tick: false, bare: "" }];
  const pending = [];
  let out = "";
  for (let i = 0; i < n; ) {
    const ch = command[i];
    const c = stack[stack.length - 1];
    const take = (count = 1) => {
      out += command.slice(i, i + count);
      i += count;
    };
    if (c.quote === "'") {
      if (ch === "'") c.quote = null;
      take();
    } else if (ch === "\\") take(2);
    else if (c.quote === "$") {
      if (ch === "'") c.quote = null;
      take();
    } else if (ch === "$" && command[i + 1] === "'" && c.quote === null) {
      c.quote = "$";
      take(2);
    } else if (ch === "$" && command[i + 1] === "(") {
      stack.push({ quote: null, depth: 0, tick: false, bare: "" });
      take(2);
    } else if (ch === "`") {
      if (c.tick) stack.pop();
      else stack.push({ quote: null, depth: 0, tick: true, bare: "" });
      take();
    } else if (c.quote === '"') {
      if (ch === '"') c.quote = null;
      take();
    } else if (ch === "'" || ch === '"') {
      c.quote = ch;
      take();
    } else if (ch === "#" && (i === 0 || /[\s;&|()]/.test(command[i - 1]))) {
      const nl = command.indexOf("\n", i);
      take((nl < 0 ? n : nl) - i);
    } else if (ch === "(") {
      c.depth++;
      c.bare += ch;
      take();
    } else if (ch === ")") {
      if (c.depth > 0) c.depth--;
      else if (stack.length > 1 && !c.tick) stack.pop();
      take();
    } else if (ch === "<" && command[i + 1] === "<" && command[i + 2] === "<") take(3);
    else if (ch === "<" && command[i + 1] === "<") {
      // The closing word is a whole shell word (`RELEASE-NOTES`, 'PR-BODY'); one this check can't read whole (mixed quoting, a `$`) is refused.
      const m = /^<<-?[ \t]*(?:(['"])([^'"\n]+)\1|(\\?)([^\s;&|<>()'"`$\\]+))(?=[\s;&|<>()]|$)/.exec(command.slice(i, i + 300));
      if (m) pending.push({ word: m[2] ?? m[4], quoted: Boolean(m[1] || m[3]), tabs: /^<<-/.test(m[0]) });
      else subs.open = true;
      i += m ? m[0].length : 2; // the operator itself is no word of the command
    } else if (ch === "\n" && pending.length && shellReadsBody(c.bare)) {
      pending.length = 0; // a shell reads this body: it stays, as commands
      c.bare = "";
      take();
    } else if (ch === "\n" && pending.length) {
      let at = i;
      for (const doc of pending.splice(0)) {
        const lines = [];
        for (let j = at + 1; ; ) {
          const nl = j > n ? -1 : command.indexOf("\n", j);
          const end = nl < 0 ? n : nl;
          const line = command.slice(Math.min(j, n), end);
          // The shell closes a body only on the word alone on its line (after leading tabs, for `<<-`).
          const plain = doc.tabs ? line.replace(/^\t+/, "") : line;
          const closes = plain === doc.word;
          // Inside `$(...)` the shell also closes the body on the word followed by the closing `)`.
          if (!closes && stack.length > 1 && plain.startsWith(`${doc.word})`)) {
            at = end - (plain.length - doc.word.length); // the `)` and what follows it are read on
            break;
          }
          if (closes || nl < 0) {
            // No closing line (also `1 << 3` read as a here-document): what follows can't be read for sure.
            if (!closes) subs.open = true;
            at = end;
            break;
          }
          lines.push(line);
          j = nl + 1;
        }
        if (!doc.quoted)
          for (const sub of bodySubs(lines.join("\n"))) {
            if (sub.closed) subs.push(sub.inner);
            else subs.open = true; // it never closes: the command can't be read for sure
          }
      }
      i = at; // the new line after the closing word comes next, as an ordinary one
    } else {
      if (ch === "\n") c.bare = "";
      else c.bare += ch;
      take();
    }
  }
  return out;
}

/**
 * Shell words and operators of a command line: quotes and backslashes are read, nothing is expanded or run.
 * With `subs` (an array), a command substitution does not end the command it sits in: it stays in its word as the
 * text `$(...)`, and its own command text is added to `subs` to be read separately.
 */
function shellTokens(command, subs = null) {
  // A here-document's body is text for the command, not commands: drop it, keep the rest of its first line.
  // Unless a shell reads it (`bash <<EOF`, `cat <<EOF | sh`): then the body is commands, and it stays.
  const plain = () =>
    command.replace(/<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (all, _q, _word, rest, at) => {
      const line = command.slice(command.lastIndexOf("\n", at) + 1, at) + rest;
      return SHELL_READS.test(line) ? all : rest;
    });
  const text = subs ? dropHeredocs(command, subs) : plain();
  const out = [];
  let word = null;
  let quote = null;
  let skip = false; // the next word is a redirect's target, no word of the command
  const end = () => {
    if (word !== null) {
      if (skip) skip = false;
      else out.push({ word });
    }
    word = null;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    // An unquoted redirect (`> out.json`, `2>&1`, `&>log`, `>|`, `<<< text`), read here because only here is quoting known:
    // it ends the word before it (a number glued to it is its file descriptor) and its target is skipped.
    // `<(...)` and `>(...)` stand for a file name inside the word, like a command substitution: read the same way.
    if (subs && quote === null && (ch === "<" || ch === ">") && text[i + 1] === "(") {
      const close = subEnd(text, i);
      if (close >= text.length) subs.open = true;
      subs.push(text.slice(i + 2, close));
      word = (word ?? "") + "$(...)";
      i = close;
      continue;
    }
    if (subs && quote === null && (ch === "<" || ch === ">" || (ch === "&" && text[i + 1] === ">"))) {
      if (word !== null && /^(\d+|\{[A-Za-z_]\w*\})$/.test(word)) word = null;
      end();
      while (i + 1 < text.length && "<>".includes(text[i + 1]) && text[i + 2] !== "(") i++;
      if (text[i + 1] === "&" || text[i + 1] === "|") i++;
      skip = true;
      continue;
    }
    // $'...': a quoted string in which a backslash escapes the next character, an apostrophe too.
    if (subs && quote === null && ch === "$" && text[i + 1] === "'") {
      quote = "$";
      word ??= "";
      i++;
      continue;
    }
    if (quote === "$") {
      if (ch === "\\" && i + 1 < text.length) word += text[++i];
      else if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (subs && quote !== "'" && ((ch === "$" && text[i + 1] === "(") || ch === "`")) {
      const end = subEnd(text, i);
      if (end >= text.length) subs.open = true; // it never closed: the command can't be read for sure
      subs.push(text.slice(i + (ch === "`" ? 1 : 2), end));
      word = (word ?? "") + "$(...)";
      i = end;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
    } else if (ch === "\\" && i + 1 < text.length) {
      if (text[++i] !== "\n") word = (word ?? "") + text[i];
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else word += ch;
    } else if (ch === "#" && word === null) {
      // A comment runs to the end of its line (an apostrophe in it opens no quote).
      const nl = text.indexOf("\n", i);
      i = (nl < 0 ? text.length : nl) - 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (ch === "$" && text[i + 1] === "(") {
      end();
      out.push({ op: "(", rest: text.slice(i).split(/&&|;|\n/)[0] });
      i++;
    } else if (ch === "`") {
      end();
      out.push({ op: ";", rest: text.slice(i).split(/&&|;|\n/)[0] });
    } else if (ch === "\n") {
      end();
      skip = false;
      out.push({ op: ";" });
    } else if (/\s/.test(ch)) {
      end();
    } else if (ch === "&" && (text[i - 1] === ">" || text[i + 1] === ">")) {
      word = (word ?? "") + ch; // a redirect (2>&1, &>file), not a separator
    } else if (";&|()".includes(ch)) {
      end();
      skip = false;
      out.push({ op: ch });
      if ((ch === "&" || ch === "|") && text[i + 1] === ch) i++;
    } else {
      word = (word ?? "") + ch;
    }
  }
  end();
  if (subs && quote) subs.open = true; // a quote never closed
  return out;
}

/** The folder `to` names when typed in `from`: { path }, or { raw } when it holds something only the shell can expand. */
function folderFrom(from, to) {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  let t = `${to ?? ""}`;
  if (home) t = t.replace(/^~(?=$|[\\/])/, home).replace(/\$HOME\b|\$\{HOME\}/g, home);
  if (!t || t === "-" || /[$`*?]|^~/.test(t)) return { raw: to ?? "" };
  if (from.path === undefined && !/^([\\/]|[A-Za-z]:[\\/])/.test(t)) return { raw: `${from.raw}/${t}` };
  return { path: resolve(from.path ?? "/", t) };
}

/**
 * The command text a shell is handed as an option: `bash -c '...'`, with its other options in any form (`-cx`, `-xc`,
 * `-euo pipefail -c`). { script } when there is one, { hidden: true } when its options can't be read, else {}.
 */
function shellScript(ws) {
  let c = false;
  for (let i = 1; i < ws.length; i++) {
    const w = ws[i];
    if (w === "--") return c && ws[i + 1] !== undefined ? { script: ws[i + 1] } : {};
    if (/^--(rcfile|init-file)$/.test(w)) i++;
    else if (/^[-+][A-Za-z]+$/.test(w)) {
      if (w[0] === "-" && w.includes("c")) c = true;
      i += (w.match(/[oO]/g) ?? []).length; // `-o pipefail`, `-O extglob`: each takes the next word
    } else if (/^--[a-z-]+$/.test(w)) continue;
    else if (/^[-+]./.test(w)) return { hidden: true }; // options only the shell can expand (`-$FLAGS`)
    else return c ? { script: w } : {};
  }
  return {};
}

/** The command text `su` hands to a shell (`su -c '...'`, `su app -lc '...'`, `--command=...`), or undefined. */
function suScript(ws) {
  for (let i = 1; i < ws.length; i++) {
    const long = /^--(session-)?command(=([\s\S]*))?$/.exec(ws[i]);
    if (long) return long[2] !== undefined ? long[3] : ws[i + 1];
    if (/^-[A-Za-z]*c$/.test(ws[i])) return ws[i + 1];
  }
  return undefined;
}

/** True for a command text this check cannot read: nothing but variables and command substitutions. */
const unreadableScript = (script) => /^(\s|\$\(\.\.\.\)|\$\{?[\w@*#?!-]+\}?|\$\{[^}]*\})+$/.test(script) && /\S/.test(script);
const isCd = (word) => /^(cd|pushd)$/.test(`${word ?? ""}`.split(/[\\/]/).pop());
const GIT_VALUE_OPTIONS = new Set(["-c", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);

/**
 * Every `git commit` and `git push` in a command line, with the folder it really runs in: the hook's folder, moved by
 * each `cd` before it (joined by `&&`, `;`, a new line; a subshell's `cd` ends with it), by `git -C` and by
 * `--git-dir` / `GIT_DIR=`. Looks inside `sh -c "..."` and `eval` too.
 */
function gitWrites(cmd, start, depth = 0, keep = false) {
  const found = [];
  const stack = [];
  let here = start;
  const pushed = []; // folders left with pushd, for popd
  const added = {}; // remotes this same command line adds or re-points (`git remote add|set-url <name> <url>`), not yet in the config
  let exported = null; // GIT_DIR set for the commands that follow (`export GIT_DIR=...`, or an assignment on its own)
  let exportedRepo = null; // GH_REPO set the same way: the repository gh uses for `{owner}/{repo}` and `gh pr`
  let words = [];
  // A command text handed to a shell (`bash -c`, `eval`, `su -c`, `env -S`): read as commands, or marked when it can't be.
  const read = (script) => {
    if (typeof script !== "string" || !script.trim()) return;
    // Only variables and command substitutions: what it runs can't be read. The gh rules refuse it (ghGate).
    if (keep && unreadableScript(script)) found.push({ what: "open", open: true, hidden: true });
    else if (depth < 3) found.push(...gitWrites(script, here, depth + 1, keep));
    else if (keep && /\bgh\b/i.test(script)) found.push({ what: "open", open: true, deep: true }); // nested deeper than this check reads, naming gh
  };
  const flush = () => {
    const ws = words;
    words = [];
    simple(ws, true);
  };
  /** One command, as its words. `top`: it stands in the command line itself, so its `cd` and its assignments last. */
  const simple = (all, top = false) => {
    let ws = all;
    let gitDir = exported;
    let ghRepo = exportedRepo;
    let from = here;
    // Past the words a command may follow: keywords, assignments, and wrappers with their own options and words.
    for (;;) {
      const first = ws[0];
      if (first === undefined) break;
      if (/^[A-Za-z_]\w*=/.test(first)) {
        if (first.startsWith("GIT_DIR=")) gitDir = folderFrom(here, first.slice(8));
        if (first.startsWith("GH_REPO=")) ghRepo = first.slice(8);
        ws = ws.slice(1);
        continue;
      }
      const wrapper = Object.hasOwn(WRAPPERS, baseName(first)) ? WRAPPERS[baseName(first)] : null;
      if (!wrapper && !KEYWORDS.has(first)) break;
      const env = baseName(first) === "env";
      ws = ws.slice(1);
      while (ws[0]?.startsWith("-") && ws[0] !== "-") {
        const opt = ws[0];
        if (opt === "--") {
          ws = ws.slice(1);
          break;
        }
        // `env -S 'gh api ...'`: env splits the text into the command it runs.
        const split = env ? /^(?:-[A-Za-z]*S|--split-string(?:=|$))([\s\S]*)$/.exec(opt) : null;
        if (split) {
          read([split[1] || ws[1], ...ws.slice(split[1] ? 1 : 2)].join(" "));
          return;
        }
        if (env && /^(-C|--chdir)$/.test(opt)) from = folderFrom(here, ws[1]);
        else if (env && opt.startsWith("--chdir=")) from = folderFrom(here, opt.slice(8));
        ws = ws.slice(wrapper?.valued?.includes(opt) ? 2 : 1);
      }
      if (wrapper?.words) ws = ws.slice(wrapper.words);
    }
    if (!ws.length) {
      if (top) {
        exported = gitDir;
        exportedRepo = ghRepo;
      }
      return;
    }
    const name = baseName(ws[0]);
    if (name === "popd") {
      if (top) here = pushed.pop() ?? here;
      return;
    }
    if (name === "cd" || name === "pushd") {
      const to = ws.slice(1).find((w) => !/^-[LPe@]*$/.test(w) && w !== "--");
      if (!top) return;
      if (name === "pushd") pushed.push(here);
      here = folderFrom(here, to ?? "~");
      return;
    }
    if (name === "eval") return read(ws.slice(1).join(" "));
    if (/^(ba|da|z|k)?sh$/.test(name)) {
      const shell = shellScript(ws);
      if (shell.hidden && keep) found.push({ what: "open", open: true, hidden: true });
      return read(shell.script);
    }
    if (name === "su") return read(suScript(ws));
    if (name === "watch") {
      let i = 1;
      while (ws[i]?.startsWith("-")) i += /^(-n|--interval)$/.test(ws[i]) ? 2 : 1;
      return read(ws.slice(i).join(" "));
    }
    if (name === "find") {
      // `find ... -exec <command> ;`: each command it runs is read like any other.
      for (let i = 1; i < ws.length; i++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(ws[i])) continue;
        let end = i + 1;
        while (end < ws.length && ws[end] !== ";" && ws[end] !== "+") end++;
        simple(ws.slice(i + 1, end));
        i = end;
      }
      return;
    }
    // A GitHub call through the gh command line: kept with its folder, for the merge and write rules (ghAction).
    if (/^gh(\.exe)?$/i.test(name)) {
      found.push({ what: "gh", dir: from, args: ws.slice(1), ghRepo });
      return;
    }
    // Behind a command this check does not know as a wrapper (`mytool bash -c '...'`, `mytool gh api ...`): a shell handed
    // a command text is still read, and `gh` is a call only when its own command follows it (`gh api`, `gh pr`), so the
    // word gh among another command's arguments (`grep gh -rn .`, `apt install gh -y`) is no call.
    for (let i = 1; i < ws.length; i++) {
      const word = baseName(ws[i]);
      if (/^(ba|da|z|k)?sh$/.test(word) && ws.slice(i + 1).some((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w))) {
        simple(ws.slice(i));
        break;
      }
      if (/^gh(\.exe)?$/i.test(word) && /^(api|pr)$/.test(ws[i + 1] ?? "")) {
        found.push({ what: "gh", dir: from, args: ws.slice(i + 1), ghRepo });
        break;
      }
    }
    const g = ws.findIndex((w) => /(^|[\\/])git(\.exe)?$/.test(w));
    if (g < 0) return;
    let dir = from;
    let i = g + 1;
    for (; i < ws.length && ws[i].startsWith("-"); i++) {
      if (ws[i] === "-C") dir = folderFrom(dir, ws[++i]);
      else if (ws[i] === "--git-dir") gitDir = folderFrom(dir, ws[++i]);
      else if (ws[i].startsWith("--git-dir=")) gitDir = folderFrom(dir, ws[i].slice(10));
      else if (GIT_VALUE_OPTIONS.has(ws[i])) i++;
    }
    if (ws[i] === "remote" && /^(add|set-url)$/.test(ws[i + 1] ?? "")) {
      const [name, url] = ws.slice(i + 2).filter((w, n, all) => !w.startsWith("-") && !/^(-t|-m|--track|--master)$/.test(all[n - 1] ?? ""));
      if (name && url) added[name] = url;
    }
    if (ws[i] !== "commit" && ws[i] !== "push") return;
    found.push({ what: ws[i], dir, gitDir, args: ws.slice(i + 1), added: { ...added } });
  };
  const subs = keep ? [] : null;
  for (const t of shellTokens(cmd, subs)) {
    if (t.word !== undefined) {
      words.push(t.word);
      continue;
    }
    // `cd $(...)` or cd `...`: only the shell knows that folder, so keep its text to judge.
    const cdTo = t.rest !== undefined && words.length && isCd(words[words.length - 1]) ? { raw: t.rest } : null;
    if (cdTo) words = [];
    else flush();
    // A subshell's `cd` and its GH_REPO end with it.
    if (t.op === "(") stack.push({ here: cdTo ?? here, exportedRepo });
    if (cdTo) here = cdTo;
    else if (t.op === ")") {
      const back = stack.pop();
      here = back?.here ?? here;
      if (back) exportedRepo = back.exportedRepo;
    }
  }
  flush();
  // The commands inside command substitutions, each read whole as well.
  // (A quote left open inside one of them breaks only that substitution: it hides nothing after it.)
  if (subs && depth < 3) for (const body of subs) found.push(...gitWrites(body, here, depth + 1, true).filter((f) => !f.open || f.deep || f.hidden));
  // Nested deeper than this check reads: refused when what is left unread names gh.
  if (subs && depth >= 3 && subs.some((body) => /\bgh\b/i.test(body))) found.push({ what: "open", open: true, deep: true });
  if (subs?.open || found.some((f) => f.open)) found.push({ what: "open", open: true });
  return found;
}

/**
 * Best effort: why a command's git push/commit would change app-studio, or null. Judges the folder each one really runs in
 * (see gitWrites) by its `origin`, the remote a push names, and a URL on the command line. One line, for the block message.
 */
function bashTouchesHarness(cmd, cwd) {
  if (typeof cmd !== "string" || !/\bgit\b[^;&|]*\b(push|commit)\b/.test(cmd)) return null;
  const base = resolve(typeof cwd === "string" && cwd ? cwd : root);
  if ((originRepo() ?? "").endsWith("/app-studio")) return null;
  const remote = (where, name) => {
    const res = spawnSync("git", [...where, "remote", "get-url", "--push", name], { encoding: "utf8" });
    const r = res.status === 0 ? repoOf(res.stdout) : null;
    return r && isHarnessRepo(r.owner, r.repo) ? `${r.owner}/${r.repo}` : null;
  };
  const writes = gitWrites(cmd, { path: base }).filter((w) => w.what === "commit" || w.what === "push");
  // Nothing readable as a git command (it is hidden in a quoted string, say): judge the hook's own folder and any URL, as before.
  if (!writes.length) {
    const url = /github\.com[/:]([^/\s]+)\/app-studio(\.git)?(\s|$|["'])/i.exec(cmd);
    if (url) return `a URL on the command line, ${url[1]}/app-studio`;
    writes.push({ what: "push or commit", dir: { path: base }, gitDir: null, args: [] });
  }
  for (const w of writes) {
    const run = `\`git ${w.what}\``;
    const at = w.gitDir ?? w.dir;
    if (at.path === undefined) {
      if (/app-studio/i.test(at.raw)) return `${run} in a folder this check could not resolve, "${at.raw}"`;
      continue;
    }
    const where = w.gitDir ? ["--git-dir", at.path] : ["-C", at.path];
    const origin = remote(where, "origin");
    if (origin) return `${run} in ${at.path}, whose origin is ${origin}`;
    if (w.what !== "push") continue;
    // What the push names: skip options and their values; `--repo=<x>` names it too. A URL anywhere among them is judged.
    const names = w.args.filter((a, n) => !a.startsWith("-") && !/^(-o|--push-option|--receive-pack|--exec)$/.test(w.args[n - 1] ?? ""));
    names.unshift(...w.args.filter((a) => a.startsWith("--repo=")).map((a) => a.slice(7)));
    const named = names.filter(isUrl).map(repoOf).find((r) => r && isHarnessRepo(r.owner, r.repo));
    if (named) return `${run} to a URL on the command line, ${named.owner}/${named.repo}`;
    const to = names[0];
    const fresh = repoOf(w.added?.[to ?? "origin"]);
    if (fresh && isHarnessRepo(fresh.owner, fresh.repo)) return `${run} in ${at.path} to the remote "${to ?? "origin"}" this command points at ${fresh.owner}/${fresh.repo}`;
    const other = !to || isUrl(to) ? null : remote(where, to);
    if (other) return `${run} in ${at.path} to its remote "${to}", which is ${other}`;
  }
  return null;
}

/** "owner/repo" of this app's origin remote, lower case, or null. */
function originRepo() {
  const res = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" });
  const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec((res.stdout ?? "").trim());
  return res.status === 0 && m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}
// Used by the merge gate's reads from GitHub (#474); declared here because the old-tool route above the gh section uses them too.
const GH_BUDGET_MS = 36000;
const ghStarted = Date.now();
const ghSaid = (res) => (`${res.stderr ?? ""}`.trim().split("\n")[0] || (res.error ? (res.error.code === "ENOENT" ? "the gh command line was not found" : res.error.code === "ETIMEDOUT" ? "GitHub took too long to answer" : String(res.error.message)) : `gh exited ${res.status}`)).slice(0, 200);
/** The checks the gate read for the merge it is judging, for the hook log. */
let checksRead = "";
const PASSED = ["success", "skipped", "neutral"];
const block = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
};

if (mode === "write") {
  await githubRules({ kind: "write", owner: input.tool_input?.owner, repo: input.tool_input?.repo });
  process.exit(0);
}

/** Repos from the App profile's "Owner-merged repos" row (`owner/repo`, comma-separated; `none` or empty means none), lower case. */
function ownerMergedRepos() {
  let text = "";
  try {
    text = readFileSync(join(root, "CLAUDE.md"), "utf8");
  } catch {
    return [];
  }
  const start = text.indexOf("## App profile");
  if (start < 0) return [];
  const end = text.indexOf("\n## ", start + 5);
  for (const line of text.slice(start, end < 0 ? undefined : end).split("\n")) {
    const cells = line.replace(/\\\|/g, "\u0000").split("|").map((c) => c.replace(/\u0000/g, "|").trim());
    if (cells[0] === "" && cells[1] === "Owner-merged repos")
      return (cells[2] ?? "").replace(/`/g, "").split(/[,\s]+/).map((r) => r.toLowerCase()).filter((r) => /^[^/\s]+\/[^/\s]+$/.test(r));
  }
  return [];
}

/**
 * The merge and write rules, for one GitHub action whichever way it is made (a GitHub tool, or the gh command line).
 * kind: "merge" | "merges" (the branch-merge endpoint) | "automerge" | "review" | "write". Blocks (exit 2) or returns.
 */
async function githubRules({ kind, owner, repo, pullNumber, sha, approves, route, transcript, form }) {
  const mine = originRepo();
  const key = `${owner}/${repo}`.toLowerCase();
  if (isHarnessRepo(owner, repo) && !(mine ?? "").endsWith("/app-studio")) block(HARNESS_MSG);
  const here = Boolean(mine && owner && repo && key === mine);
  if (kind === "ref" && !here && !(owner && repo && ownerMergedRepos().includes(key))) return;
  if (kind === "write" || (kind === "ref" && here)) {
    if (here)
      block(
        "Blocked: don't write files to this app's repo through the GitHub API, because that skips the harness health check. " +
          "Edit the local clone, commit with git (the pre-commit check runs) and push.",
      );
    return;
  }
  // Owner-merged repos: Claude never merges, switches on auto-merge or approves there, whatever the checks say.
  if (owner && repo && ownerMergedRepos().includes(key)) {
    // Moving a branch to another commit through the API is a merge in effect.
    if ((kind !== "review" && kind !== "write") || approves || kind === "ref")
      block(
        `Blocked: only the App Creator merges in ${owner}/${repo} (App profile, Owner-merged repos). ` +
          "Don't merge, switch on auto-merge or approve this PR; open it ready for review, tell the App Creator it waits for them, and stop.",
      );
    if (approves === null)
      block(
        `Blocked: this check could not tell whether this review approves a PR in ${owner}/${repo}, where only the App Creator approves (App profile, Owner-merged repos). ` +
          "Pass the review's event literally in the command (`-f event=COMMENT`), not in a file or a variable.",
      );
  }
  // Both gates below are only for merging this app's own PRs. Switching on auto-merge needs the review and QA
  // results too (it is the usual way a PR merges); only a direct merge also needs the checks read first.
  if (kind === "review" || !here) return;
  if (kind === "merges")
    block(`Merge blocked: merge this app's work through its pull request (\`gh api -X PUT repos/${owner}/${repo}/pulls/<number>/merge\`), so its checks and its review and QA results are judged.`);
  const verdict = kind === "automerge" ? "" : mergeVerdict(transcript, { owner, repo, pullNumber, sha, form }, route);
  if (verdict) {
    const number = /^\d+$/.test(`${pullNumber ?? ""}`) ? pullNumber : "<number>";
    block(
      route === "gh"
        ? `Merge blocked: ${verdict}. This check reads the checks of the commit the merge names itself, from GitHub, at the moment of the merge ` +
            `(\`gh api repos/${owner}/${repo}/commits/<head sha>/check-runs\` shows what it reads). ` +
            "Merge only when every required check has finished green (CI for code, Harness for Markdown, .claude/ and workflows; a PR may have one or both), and name the PR's head commit: " +
            `\`gh api -X PUT repos/${owner}/${repo}/pulls/${number}/merge -f merge_method=squash -f sha=<head sha>\`. Wait for running checks; fix red ones.`
        : `Merge blocked: ${verdict}. Right before merging, read the checks of the PR's head commit, alone in one command: ` +
            `\`gh api repos/${owner}/${repo}/commits/<head sha>/check-runs --jq '{check_runs: [.check_runs[] | {id, name, status, conclusion}]}'\`. ` +
            "Merge only when every check has finished green (CI for code, Harness for Markdown, .claude/ and workflows; a PR may have one or both), and merge that same commit: " +
            `\`gh api -X PUT repos/${owner}/${repo}/pulls/${number}/merge -f merge_method=squash -f sha=<head sha>\`. Wait for running checks; fix red ones.`,
    );
  }
  const results = (await import("./verdict.mjs")).verdictProblems(root);
  if (results.length) block(`Merge blocked: the review and QA results don't cover this commit.\n${results.map((r) => `- ${r}`).join("\n")}`);
  // An allowed merge through gh leaves one line in the hook log: what was merged and the checks this hook read for it (#474).
  if (route === "gh" && kind === "merge" && checksRead) {
    try {
      appendFileSync(process.env.STUDIO_HOOK_LOG || "/tmp/studio-hooks.log", `${new Date().toISOString()} merge allowed: ${owner}/${repo}#${pullNumber ?? "?"} at ${sha}, checks read from GitHub by the gate: ${checksRead}\n`);
    } catch {
      // The log must never break a hook.
    }
  }
}

if (mode === "merge") {
  const pr = input.tool_input ?? {};
  const tool = String(input.tool_name ?? "");
  // No tool name (an old wiring): judged as a merge.
  const kind = /pull_request_review_write$/.test(tool) ? "review" : /enable_pr_auto_merge$/.test(tool) ? "automerge" : /merge_pull_request$/.test(tool) || !tool ? "merge" : "review";
  await githubRules({ kind, owner: pr.owner, repo: pr.repo, pullNumber: pr.pullNumber, approves: /pull_request_review_write$/.test(tool) && /approve/i.test(`${pr.event ?? ""}`), transcript: input.transcript_path });
  process.exit(0);
}

// ---- GitHub calls made through the gh command line (#464): threads without the GitHub tools reach GitHub only this way ----

/** True for a word this check cannot read: missing, or holding something only the shell can expand. */
const vague = (s) => typeof s !== "string" || s === "" || /[$`*<>]|^~/.test(s); // `<` and `>`: a redirect glued to the word

/** Options and other words of a gh subcommand; `valued` lists the options that take a value. */
function ghOptions(args, valued) {
  const opts = [];
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      opts.push([name, valued.includes(name) ? (eq < 0 ? args[++i] : a.slice(eq + 1)) : true]);
    } else if (/^-[A-Za-z]/.test(a)) {
      for (let j = 1; j < a.length; j++) {
        if (valued.includes(`-${a[j]}`)) {
          opts.push([`-${a[j]}`, a.slice(j + 1).replace(/^=/, "") || args[++i]]);
          break;
        }
        opts.push([`-${a[j]}`, true]);
      }
    } else rest.push(a);
  }
  return { opts, rest };
}

/** { owner, repo } from `[host/]owner/repo`, or null. */
const namedRepo = (text) => {
  if (vague(text)) return null;
  const parts = text.replace(/\.git$/, "").split("/").filter(Boolean);
  return parts.length >= 2 ? { owner: parts.at(-2), repo: parts.at(-1) } : null;
};

/**
 * The repositories gh itself may use for a call that names none (`{owner}/{repo}`, `gh pr`): { repos } or { why }.
 * GH_REPO wins. Otherwise gh reads the remotes of the folder the call runs in and prefers one by rules of its own
 * (`upstream` before `origin`, a remote marked as the default), so a clone with several remotes gives every repository
 * they name: the call is judged for each, and refused when the rules refuse it for any.
 */
function ghRepoHere(call) {
  const named = call.ghRepo ?? process.env.GH_REPO;
  if (named) {
    const repo = namedRepo(named);
    return repo ? { repos: [repo] } : { why: "GH_REPO, which names the repository for this call, can't be read" };
  }
  const literal = originRepo() ? ` (\`repos/${originRepo()}/...\`, or \`-R ${originRepo()}\` with \`gh pr\`)` : "";
  const fix = `write the owner and the repository literally${literal}`;
  if (call.dir.path === undefined) return { why: `the call names no repository and the folder it runs in can't be read; ${fix}` };
  const list = spawnSync("git", ["-C", call.dir.path, "remote"], { encoding: "utf8" });
  // A Project thread starts in the folder above its repos: gh itself can't fill `{owner}/{repo}` there.
  if (list.status !== 0) return { why: `the call names no repository and ${call.dir.path}, the folder it runs in, is not inside a clone, so gh can't fill one in either; ${fix}` };
  const seen = new Map();
  for (const name of list.stdout.split("\n").map((n) => n.trim()).filter(Boolean)) {
    const res = spawnSync("git", ["-C", call.dir.path, "remote", "get-url", name], { encoding: "utf8" });
    const repo = res.status === 0 ? repoOf(res.stdout) : null;
    if (repo) seen.set(`${repo.owner}/${repo.repo}`.toLowerCase(), repo);
  }
  if (!seen.size) return { why: `the call names no repository and the clone in ${call.dir.path} has no remote that names one; ${fix}` };
  return { repos: [...seen.values()] };
}

const GH_API_VALUED = ["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview"];
const GH_PR_VALUED = ["-R", "--repo", "-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email", "--match-head-commit"];

/**
 * Which rule a write to this path (after the repository) falls under: a kind, null (none), or "unsure" when a word the
 * check can't read (it may stand for several path segments) could make it one.
 */
function kindOf(tail, method) {
  const t = tail.map((w) => w.toLowerCase());
  const exact = () => {
    if (t[0] === "pulls" && t.length === 3 && t[2] === "merge") return "merge";
    if (t.length === 1 && t[0] === "merges") return "merges";
    if (t[0] === "pulls" && t.length === 4 && t[2] === "ccr" && t[3] === "auto_merge") return method === "DELETE" ? null : "automerge";
    if (t[0] === "pulls" && t.length >= 3 && t[2] === "reviews") return "review";
    if (t[0] === "contents" && t.length >= 2) return "write";
    if (t[0] === "git" && ["blobs", "trees", "commits", "tags"].includes(t[1])) return "write";
    if (t[0] === "git" && t[1] === "refs" && method !== "POST" && method !== "DELETE") return "ref";
    return null;
  };
  const dim = tail.map(vague);
  if (!dim.some(Boolean)) return exact();
  if (dim[0]) return "unsure";
  if (t[0] === "contents") return "write";
  if (!["pulls", "git", "merges"].includes(t[0])) return null; // no word after `issues/`, say, can turn it into a merge or a write
  // GitHub has no PATCH that merges, switches on auto-merge or reviews a PR: editing `pulls/$N` is none of them.
  if (t[0] === "pulls" && method === "PATCH") return null;
  // A PR number in a variable is fine when plain words follow it; anything else can't be placed.
  return t[0] === "pulls" && tail.length >= 3 && dim[1] && !dim.slice(2).some(Boolean) ? exact() : "unsure";
}

/**
 * What one gh call does on GitHub, as far as the merge and write rules care: null (a read, or nothing they cover), or
 * { kind, repo, pullNumber, sha, approves, text } with `unknown` (a reason) or `unclear` (true) when it can't be read for sure.
 */
function ghAction(call) {
  const [group, ...args] = call.args;
  // gh also takes a command's options before the command itself (`gh -R owner/repo pr merge 3`, `gh -X PUT api ...`): not read here, so refused.
  if (group !== undefined && vague(group)) return { text: "gh", unknown: "its command can't be read" };
  if (`${group ?? ""}`.startsWith("-") && !/^(--help|-h|--version)$/.test(group)) return { text: "gh", unknown: "its options come before its command; write them after `gh api` or `gh pr <subcommand>`" };
  if (group === "pr") {
    // Options may come before the subcommand (`gh pr -R owner/repo merge 3`).
    const parsed = ghOptions(args, GH_PR_VALUED);
    const { opts } = parsed;
    const sub = parsed.rest[0];
    const rest = parsed.rest.slice(1);
    if (sub !== undefined && vague(sub)) return { text: "gh pr", unknown: "its subcommand can't be read" };
    if (sub !== "merge" && sub !== "review") return null;
    // One word at most names the PR: a further word the check can't read may expand to options.
    if (rest.length > 1 && rest.some(vague)) return { text: `gh pr ${sub}`, unknown: "a variable or command substitution stands where its options may be" };
    const has = (...names) => opts.some(([n]) => names.includes(n));
    const value = (...names) => opts.filter(([n]) => names.includes(n)).map(([, v]) => v).pop();
    if (sub === "merge" && has("--disable-auto")) return null;
    const named = value("-R", "--repo");
    // Only a real URL names another repository: without its scheme, gh reads the word as a branch of this one.
    const url = /^https?:\/\/[^/\s]*github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i.exec(rest[0] ?? "");
    // gh takes the repository from a PR's URL, whatever `-R` says: with both, this check can't be sure which one gh uses.
    if (named !== undefined && url) return { text: `gh pr ${sub}`, unknown: "it names the repository twice, with `-R` and with the PR's URL; write only one of them" };
    const here = named !== undefined || url ? null : ghRepoHere(call);
    const repo = named !== undefined ? namedRepo(named) : url ? { owner: url[1], repo: url[2] } : (here.repos?.[0] ?? null);
    return {
      kind: sub === "review" ? "review" : has("--auto") ? "automerge" : "merge",
      repo,
      repos: here?.repos,
      noRepo: here?.why,
      pullNumber: url?.[3] ?? `${rest[0] ?? ""}`.replace(/^#(?=\d+$)/, ""),
      // A merge has to name the PR by its number (or its URL), so this check can read that PR's head and required checks.
      form: sub === "merge" && !has("--auto") && !url && !/^#?\d+$/.test(rest[0] ?? "") ? "the merge call does not name the PR by its number (`gh pr merge <number> ...`; not a branch name, a variable or nothing), so this check can't read which PR it merges" : undefined,
      sha: value("--match-head-commit"),
      approves: sub === "review" && has("-a", "--approve"),
      text: `gh pr ${sub}`,
    };
  }
  if (group !== "api") return null;
  const { opts, rest } = ghOptions(args, GH_API_VALUED);
  const values = (...names) => opts.filter(([n]) => names.includes(n)).map(([, v]) => `${v ?? ""}`);
  const fields = values("-f", "--raw-field", "-F", "--field");
  const input = values("--input").length > 0;
  const named = values("-X", "--method").pop();
  // gh's own default: POST when the call carries fields or a body, GET otherwise.
  const method = named === undefined ? (fields.length || input ? "POST" : "GET") : vague(named) ? null : named.toUpperCase();
  // gh api takes one word, the path: a second one, or a bare command substitution, may expand to options (`$(echo -X PUT)`).
  if ((rest.length > 1 && rest.some(vague)) || rest.some((w) => w.startsWith("$(...)"))) return { text: "gh api", unknown: "a variable or command substitution stands where its options may be" };
  if (method === "GET" || method === "HEAD" || rest[0] === undefined) return null;
  const path = rest[0].replace(/^https?:\/\/[^/]+\/(api\/v3\/)?/i, "").replace(/^\/(?!\/)/, "").replace(/[?#].*$/, "");
  const text = `gh api ${method ?? "(a method this check can't read)"} ${path}`;
  const segs = path.split("/");
  // GitHub reads `%70ulls`, `./` and `//` as the plain path: a path not written plainly is not judged, it is refused.
  if (/%/.test(path) || segs.some((w) => w === "" || w === "." || w === "..")) return { text, unknown: "its path is not written plainly (it holds `%`, `//`, `./` or `..`)" };
  segs[0] = segs[0].toLowerCase();
  if (segs[0] === "graphql") {
    const query = fields.find((f) => f.startsWith("query="))?.slice(6);
    if (query !== undefined && !query.startsWith("@") && !/^\$\{?\w+\}?$/.test(query) && !/\bmutation\b/.test(query)) return null;
    return { text, unknown: "a GraphQL call that may change something names no repository this check can read; use the REST path (`gh api -X <METHOD> repos/<owner>/<repo>/...`)" };
  }
  if (vague(segs[0])) return { text, unknown: "its path can't be read" };
  if (segs[0] !== "repos" && segs[0] !== "repositories") return null; // not a call on a repository
  if (segs[0] === "repositories" || segs.length < 3) return segs.length < 3 && segs[0] === "repos" && !segs.slice(1).some(vague) ? null : { text, repo: null };
  let repo = null;
  let here = null;
  const holder = (w, name) => w === `{${name}}` || w === `:${name}`;
  if (holder(segs[1], "owner") && holder(segs[2], "repo")) {
    here = ghRepoHere(call);
    repo = here.repos?.[0] ?? null;
  } else if (!vague(segs[1]) && !vague(segs[2]) && !/[{}:]/.test(segs[1] + segs[2])) repo = { owner: segs[1], repo: segs[2].replace(/\.git$/i, "") };
  // A write whose owner or repository can't be read is never judged by guessing: ghGate refuses it.
  if (!repo) return { text, repo: null, noRepo: here?.why };
  const tail = segs.slice(3);
  const kind = kindOf(tail, method);
  if (!kind) return null;
  if (kind === "unsure") return { text, repo, repos: here?.repos, unclear: true };
  const field = (name) => fields.filter((f) => f.startsWith(`${name}=`)).pop()?.slice(name.length + 1);
  let approves = false;
  if (kind === "review" && (tail.length === 3 || (tail.length === 5 && tail[4].toLowerCase() === "events"))) {
    const event = field("event");
    approves = input ? null : event === undefined ? false : vague(event) || event.startsWith("@") ? null : /^approve$/i.test(event);
  }
  // A merge whose PR or commit GitHub may read differently from this check (#474 review): the PR number not written as a
  // number, a body file (gh then sends the fields in the query string and the file as the body), or the commit given twice.
  let form;
  if (kind === "merge") {
    if (!/^\d+$/.test(tail[1] ?? "")) form = "the merge call does not write the PR number as a number (`pulls/<number>/merge`; not a variable), so this check can't read which PR it merges";
    else if (/[?#]/.test(rest[0])) form = "the merge call carries a query string in its path, so this check can't read what GitHub is asked to merge; pass the fields in the command (`-f merge_method=squash -f sha=<head sha>`)";
    else if (input) form = "the merge call takes its body from a file (`--input`), so this check can't read which commit it merges; pass the fields in the command (`-f merge_method=squash -f sha=<head sha>`)";
    else if (fields.filter((f) => f.startsWith("sha=")).length > 1) form = "the merge call names the commit more than once, so this check can't tell which one GitHub merges; write `-f sha=<head sha>` once";
  }
  return { kind, repo, repos: here?.repos, pullNumber: tail[0].toLowerCase() === "pulls" ? tail[1] : undefined, sha: field("sha"), approves, unclear: method === null, text, form };
}

/** Applies the merge and write rules to every gh call in a Bash command. Blocks (exit 2) or returns. */
async function ghGate(cmd, cwd, transcript) {
  if (typeof cmd !== "string" || !/\bgh(\.exe)?\b/i.test(cmd)) return;
  const base = resolve(typeof cwd === "string" && cwd ? cwd : root);
  const mine = originRepo();
  // Read with command substitutions kept in their words, so a call that holds one is still judged whole.
  const calls = gitWrites(cmd, { path: base }, 0, true);
  if (calls.some((w) => w.hidden))
    block("Blocked: this command names gh and starts a shell (`bash -c`, `sh -c`, `eval`, `su -c`) on a text made only of a variable or a command substitution, so this check can't read which GitHub calls it makes. Write the commands out in the text, or write the GitHub call as its own command, then run it again.");
  if (calls.some((w) => w.deep))
    block("Blocked: this command names gh inside commands nested deeper than this check reads, so it can't tell which GitHub calls it makes. Write the GitHub call as its own command, then run it again.");
  if (calls.some((w) => w.open))
    block("Blocked: this command names gh and holds a quote, a command substitution or a here-document that never closes, so this check can't read which GitHub calls it makes. Close it, or write the GitHub call as its own command, then run it again.");
  for (const call of calls.filter((w) => w.what === "gh")) {
    const a = ghAction(call);
    if (!a) continue;
    const undetermined = (why) =>
      block(
        `Blocked: this check could not tell what \`${a.text}\` changes on GitHub (${why}), so it can't apply the merge and write rules. ` +
          "Write the method, the owner, the repository and the path literally in the command (no variables, no command substitution), one GitHub call per command, then run it again.",
      );
    if (a.unknown) undetermined(a.unknown);
    if (!a.repo) undetermined(a.noRepo ?? "the repository can't be read from the command or from the folder it runs in");
    // A call that leaves the repository to gh, in a clone whose remotes name several: judged for each of them.
    // app-studio first, then the Owner-merged repos, then this app's own: the refusal names the strictest rule that applies.
    const rank = (r) => (isHarnessRepo(r.owner, r.repo) ? 0 : ownerMergedRepos().includes(`${r.owner}/${r.repo}`.toLowerCase()) ? 1 : 2);
    for (const repo of [...(a.repos ?? [a.repo])].sort((x, y) => rank(x) - rank(y))) {
      const key = `${repo.owner}/${repo.repo}`.toLowerCase();
      // The rules cover three kinds of repository only: app-studio, the Owner-merged repos and this app's own.
      const covered = (isHarnessRepo(repo.owner, repo.repo) && !(mine ?? "").endsWith("/app-studio")) || key === mine || ownerMergedRepos().includes(key);
      if (!covered) continue;
      if (a.unclear) undetermined("the method or the path holds something only the shell can expand");
      await githubRules({ kind: a.kind, owner: repo.owner, repo: repo.repo, pullNumber: a.pullNumber, sha: a.sha, approves: a.approves, route: "gh", transcript, form: a.form });
    }
  }
}

// ---- What the merge gate reads from GitHub itself (#474) ----
// No transcript and no file a session writes is involved, so the answer can't be missing, stale or hand-made.
// The hook must answer well inside its own time limit (a hook that times out lets the call through), so every read
// shares one budget: one retry per read while there is time, then a clean refusal.
/** One GET through the gh command line (the thread's own sign-in, so a private repo reads like a public one). Returns { body } or { error, http }. */
function ghGet(path) {
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = GH_BUDGET_MS - (Date.now() - ghStarted);
    if (left < 1000) return { error: res ? ghSaid(res) : "GitHub took too long to answer" };
    res = spawnSync("gh", ["api", path], { encoding: "utf8", timeout: Math.min(9000, left), maxBuffer: 32 * 1024 * 1024 });
    if (res.status === 0) break;
    // An answer from GitHub that says no (not found, no access) is final; only a failed connection is tried again.
    if (/HTTP 4\d\d/.test(`${res.stderr ?? ""}`)) break;
  }
  if (res.status !== 0) return { error: ghSaid(res), http: Number(/HTTP (\d{3})/.exec(`${res.stderr ?? ""}`)?.[1]) || null };
  try {
    return { body: JSON.parse(res.stdout) };
  } catch {
    return { error: "GitHub's answer was not JSON" };
  }
}

/** Every check run of a commit, all pages. Returns { runs } or { error }. */
function readCheckRuns(R, sha) {
  const runs = [];
  for (let page = 1; page <= 10; page++) {
    const got = ghGet(`${R}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    if (got.error) return got;
    if (!Array.isArray(got.body?.check_runs)) return { error: "GitHub's answer holds no list of check runs" };
    runs.push(...got.body.check_runs);
    if (!got.body.check_runs.length || runs.length >= Number(got.body.total_count ?? 0)) return { runs };
  }
  return { error: "the commit has more than 1000 check runs" };
}


/**
 * Why a merge through gh must wait, or "" when it may go: read from GitHub at the moment of the merge.
 * Which checks count: those the rulesets of the PR's base branch require, each one's latest run, a skipped one counted
 * as passed (as GitHub does). A repository whose rulesets require none, or whose rulesets can't be read (GitHub answers
 * 403 or 404, as for a private repository on a plan without rulesets), has every check of the commit counted instead.
 */
function ghMergeVerdict(pr, sha) {
  if (![pr.owner, pr.repo].every((x) => /^[\w.-]+$/.test(`${x ?? ""}`))) return "the owner or the repository name in the merge call can't be read";
  const R = `repos/${pr.owner}/${pr.repo}`;
  const unread = (what, got) => `this check could not read ${what} from GitHub (${got.error}), so the PR's checks can't be confirmed. Nothing was merged; try again when GitHub answers, or tell the App Creator what it said`;
  // The PR: its head (the commit named must be it) and its base branch (whose rulesets say which checks are required).
  let base = null;
  if (/^\d+$/.test(`${pr.pullNumber ?? ""}`)) {
    const pull = ghGet(`${R}/pulls/${pr.pullNumber}`);
    if (pull.error) return unread(`PR #${pr.pullNumber} of ${pr.owner}/${pr.repo}`, pull);
    const head = `${pull.body?.head?.sha ?? ""}`.toLowerCase();
    if (!head) return unread(`PR #${pr.pullNumber} of ${pr.owner}/${pr.repo}`, { error: "GitHub's answer names no head commit" });
    if (!head.startsWith(sha)) return `the commit the merge names (${sha.slice(0, 12)}) is not the head of PR #${pr.pullNumber} (${head.slice(0, 12)}): something was pushed since. Read the PR again and judge the checks of its head commit`;
    base = pull.body?.base?.ref ?? null;
    // From here on the full head commit is read, never a short form GitHub could take for a branch or tag of that name.
    sha = head;
  }
  let required = [];
  if (base) {
    const rules = ghGet(`${R}/rules/branches/${base.split("/").map(encodeURIComponent).join("/")}?per_page=100`);
    if (rules.error && ![403, 404].includes(rules.http)) return unread(`the rules of ${base}`, rules);
    for (const rule of Array.isArray(rules.body) ? rules.body : [])
      if (rule?.type === "required_status_checks") for (const c of rule.parameters?.required_status_checks ?? []) if (c?.context && !required.includes(c.context)) required.push(c.context);
  }
  const got = readCheckRuns(R, sha);
  if (got.error) return unread(`the checks of ${sha.slice(0, 12)}`, got);
  // Only each check's latest run counts, as on GitHub: a re-run, or the run that replaced a draft's, supersedes the older one.
  const latest = new Map();
  for (const r of got.runs) {
    const prev = latest.get(r.name);
    if (!prev || (r.id != null && prev.id != null && Number(r.id) > Number(prev.id))) latest.set(r.name, r);
  }
  const state = (r) => (r.status === "completed" ? r.conclusion : r.status);
  if (!required.length) {
    checksRead = `no ruleset names required checks, so every check counts: ${[...latest.values()].map((r) => `${r.name}=${state(r)}`).join(", ")}`;
    return runsVerdict(got.runs);
  }
  // A required check can also be reported as a commit status (an outside service): read those only when one is not among the check runs.
  const found = new Map(required.filter((n) => latest.has(n)).map((n) => [n, state(latest.get(n))]));
  if (found.size < required.length) {
    const st = ghGet(`${R}/commits/${sha}/status?per_page=100`);
    if (st.error) return unread(`the statuses of ${sha.slice(0, 12)}`, st);
    for (const x of st.body?.statuses ?? []) if (required.includes(x.context) && !found.has(x.context)) found.set(x.context, x.state === "pending" ? "in_progress" : x.state);
  }
  checksRead = `required by the rules of ${base}: ${required.map((n) => `${n}=${found.get(n) ?? "missing"}`).join(", ")}`;
  const names = (list) => list.map((n) => `"${n}"`).join(", ");
  const missing = required.filter((n) => !found.has(n));
  if (missing.length) return `the rules of ${base} require ${names(required)}, and ${names(missing)} ${missing.length === 1 ? "has" : "have"} not run on ${sha.slice(0, 12)} (not started yet, or this PR's workflows never start ${missing.length === 1 ? "it" : "them"})`;
  const pending = required.filter((n) => ["queued", "in_progress", "waiting", "requested", "pending"].includes(found.get(n)));
  if (pending.length) return `required checks still running: ${pending.join(", ")}`;
  const red = required.filter((n) => !PASSED.includes(found.get(n)));
  if (red.length) return `required checks not green: ${red.map((n) => `${n} (${found.get(n)})`).join(", ")}. Open the red check, fix what it reports and push`;
  if (![...latest.values()].some((r) => r.conclusion === "success") && ![...found.values()].includes("success")) return "no check has passed yet (all were skipped)";
  return "";
}

/** Why a list of check runs is not all green, or "" when it is. Every check counts. */
function runsVerdict(runs) {
  if (!Array.isArray(runs) || !runs.length) return "the PR has no checks yet (they may not have started)";
  // Only each check's latest run counts, as on GitHub: a re-run, or the run that replaced a draft's,
  // supersedes the older one (the higher id is newer; without ids, GitHub lists the newest first).
  const latest = new Map();
  for (const r of runs) {
    const prev = latest.get(r.name);
    if (!prev || (r.id != null && prev.id != null && Number(r.id) > Number(prev.id))) latest.set(r.name, r);
  }
  runs = [...latest.values()];
  const pending = runs.filter((r) => r.status !== "completed").map((r) => r.name);
  if (pending.length) return `checks still running: ${pending.join(", ")}`;
  const red = runs.filter((r) => !PASSED.includes(r.conclusion)).map((r) => `${r.name} (${r.conclusion})`);
  if (red.length) return `checks not green: ${red.join(", ")}`;
  if (!runs.some((r) => r.conclusion === "success")) return "no check has passed yet (all were skipped)";
  return "";
}

/**
 * Why the merge must wait, or "" when its checks are green. Through gh the hook reads them from GitHub itself
 * (`ghMergeVerdict`). Through the old GitHub tools (a backstop: threads no longer have them) it looks for the latest
 * check read, after the last push, in the session transcript.
 */
function mergeVerdict(transcript, pr, route) {
  // Through gh, checks belong to a commit, not to a PR number: the merge has to name the commit it merges.
  const sha = /^[0-9a-f]{7,40}$/i.test(`${pr.sha ?? ""}`) ? `${pr.sha}`.toLowerCase() : null;
  if (route === "gh") {
    if (!sha) return "the merge call does not name the commit it merges, written out literally (`-f sha=<head sha>`, or `--match-head-commit <head sha>` with `gh pr merge`; not a variable), so its checks can't be matched to it";
    if (pr.form) return pr.form;
    // Anything unexpected in GitHub's answers refuses: a hook that crashes (exit 1) would let the merge through.
    try {
      return ghMergeVerdict(pr, sha);
    } catch (e) {
      return `this check could not judge what GitHub answered about the PR's checks (${String(e?.message ?? e).slice(0, 120)}), so they can't be confirmed. Nothing was merged`;
    }
  }
  const sameRepo = (owner, repo) => `${owner}/${repo}`.toLowerCase() === `${pr.owner}/${pr.repo}`.toLowerCase();
  if (!transcript || !existsSync(transcript)) return "the session transcript can't be read, so the PR's checks can't be confirmed";
  const uses = new Map();
  let lastPush = -1;
  let lastRead = null;
  let lines;
  try {
    lines = readFileSync(transcript, "utf8").split("\n");
  } catch {
    return "the session transcript can't be read, so the PR's checks can't be confirmed";
  }
  lines.forEach((line, i) => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      const content = entry?.message?.content;
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (b?.type === "tool_use") {
          uses.set(b.id, b);
          if (/^Bash$/.test(b.name) && /\bgit\b[^\n]*\bpush\b/.test(b.input?.command ?? "")) lastPush = i;
        } else if (b?.type === "tool_result") {
          const use = uses.get(b.tool_use_id);
          const inp = use?.input ?? {};
          const viaTool =
            /pull_request_read$/.test(use?.name ?? "") &&
            inp.method === "get_check_runs" &&
            /^\d+$/.test(`${pr.pullNumber ?? ""}`) &&
            Number(inp.pullNumber) === Number(pr.pullNumber) &&
            sameRepo(inp.owner, inp.repo);
          if (viaTool) {
            const text = typeof b.content === "string" ? b.content : (b.content ?? []).map((c) => c?.text ?? "").join("");
            lastRead = { i, text };
          }
        }
      }
    });
  if (!lastRead) return "this session hasn't read the PR's checks";
  if (lastRead.i < lastPush) return "there was a push after the last time the PR's checks were read";
  let runs;
  try {
    runs = JSON.parse(lastRead.text).check_runs;
  } catch {
    try {
      // A shell result may carry other lines around the JSON.
      runs = JSON.parse(lastRead.text.slice(lastRead.text.indexOf("{"), lastRead.text.lastIndexOf("}") + 1)).check_runs;
    } catch {
      return "the last read of the PR's checks couldn't be understood";
    }
  }
  return runsVerdict(runs);
}

if (mode === "commit") {
  const judged = bashTouchesHarness(input.tool_input?.command, input.cwd);
  if (judged) {
    process.stderr.write(`${HARNESS_MSG}\nJudged: ${judged}.\n`);
    process.exit(2);
  }
  // Anything unexpected while judging a gh call refuses it: a hook that crashes (exit 1) would let the call through.
  try {
    await ghGate(input.tool_input?.command, input.cwd, input.transcript_path);
  } catch (e) {
    block(`Blocked: this check failed while reading the GitHub calls in this command (${String(e?.message ?? e).slice(0, 160)}), so it can't apply the merge and write rules. Write the GitHub call as its own plain command and run it again; if it fails again, tell the App Creator and file a \`harness-idea\` issue.`);
  }
  // Needs no dependencies: the health check uses Node built-ins only.
  if (!isCommit(input.tool_input?.command)) process.exit(0);
  const sync = join(root, ".claude", "studio", "studio-sync.mjs");
  const res = existsSync(sync)
    ? spawnSync(process.execPath, [sync, "health"], { cwd: root, encoding: "utf8" })
    : { status: 1, stdout: `${relative(root, sync)} is missing.` };
  if (res.status !== 0) {
    process.stderr.write(
      `Commit blocked: the harness isn't healthy. Fix this first (the harness-sync skill helps), then commit again:\n${`${res.stdout ?? ""}${res.stderr ?? ""}`.trim()}\n`,
    );
    process.exit(2);
  }
  process.exit(0);
}

// Dependencies not installed yet (fresh clone): nothing to check.
if (!existsSync(join(root, "node_modules"))) process.exit(0);

const hasBin = (name) =>
  existsSync(join(root, "node_modules", ".bin", name)) ||
  existsSync(join(root, "node_modules", ".bin", `${name}.cmd`));

/**
 * Short failure text for Claude: what failed, file:line and message, plus where the full output was saved.
 * Falls back to the last 4,000 characters if the summary helper is missing (an old app copy).
 */
async function failureText(label, out) {
  let logPath = "";
  try {
    logPath = join(tmpdir(), `studio-${label.toLowerCase().replace(/\W+/g, "-")}-failure.log`);
    writeFileSync(logPath, out);
  } catch {
    logPath = "";
  }
  try {
    const { summarize } = await import("./failure-summary.mjs");
    return summarize(out, { label, logPath });
  } catch {
    return out.slice(-4000);
  }
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: root, encoding: "utf8", shell: true });
  return { ok: res.status === 0, out: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim() };
}

/** True for a TS/JS source file inside the app that ESLint should see (not build output or dependencies). */
const lintable = (rel) =>
  /\.(c|m)?(t|j)sx?$/.test(rel) && !rel.startsWith("..") && !/(^|[\\/])(dist[^\\/]*|node_modules)[\\/]/.test(rel);

/** TS/JS files changed since the last push, however they were edited: uncommitted, untracked and unpushed commits. */
function changedFiles() {
  const git = (...args) => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    return r.status === 0 ? (r.stdout ?? "").split("\n").filter(Boolean) : [];
  };
  const names = new Set([
    ...git("diff", "--name-only", "--relative", "HEAD"),
    ...git("ls-files", "--others", "--exclude-standard"),
    ...git("diff", "--name-only", "--relative", "@{upstream}...HEAD"),
  ]);
  return [...names].filter((f) => lintable(f) && existsSync(join(root, f)));
}

if (mode === "lint") {
  const file = input.tool_input?.file_path;
  if (!file) process.exit(0);
  const rel = relative(root, file);
  if (!lintable(rel)) process.exit(0);
  if (!hasBin("eslint")) process.exit(0);
  const { ok, out } = run("npx", ["eslint", "--max-warnings=0", "--no-warn-ignored", JSON.stringify(rel)]);
  if (!ok) {
    process.stderr.write(`Fix before continuing (${rel}):\n${await failureText("ESLint", out)}\n`);
    process.exit(2);
  }
  process.exit(0);
}

if (mode === "test") {
  // Avoid an endless loop if Claude is already continuing because of this hook.
  if (input.stop_hook_active) process.exit(0);
  // Files changed through shell commands (heredocs, scripts) skip the per-edit lint hook: lint them here.
  const files = hasBin("eslint") ? changedFiles() : [];
  if (files.length) {
    const lint = run("npx", ["eslint", "--max-warnings=0", "--no-warn-ignored", ...files.map((f) => JSON.stringify(f))]);
    if (!lint.ok) {
      process.stderr.write(`Fix before finishing (files changed this session):\n${await failureText("ESLint", lint.out)}\n`);
      process.exit(2);
    }
  }
  // Vitest with the compact reporter when the app uses it, otherwise the app's own test script.
  let scripts = {};
  try {
    scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};
  } catch {
    // No package.json: nothing to test.
  }
  let cmd;
  if (hasBin("vitest")) cmd = ["npx", ["vitest", "run", "--reporter=dot"]];
  else if (scripts.test && !/no test specified/.test(scripts.test)) cmd = ["npm", ["test", "--silent"]];
  else process.exit(0);
  const { ok, out } = run(...cmd);
  if (!ok) {
    process.stderr.write(`Fix before finishing:\n${await failureText("Unit tests", out)}\n`);
    process.exit(2);
  }
  process.exit(0);
}

process.stderr.write(`Unknown hook mode: ${mode}\n`);
process.exit(1);

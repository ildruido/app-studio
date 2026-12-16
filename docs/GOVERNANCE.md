# How app-studio evolves

This is the rulebook for changing app-studio itself. It is permanent: change it only through a PR, and a change to a rule needs the App-Studio Owner's OK (section 5). It is a short core that every studio thread reads. Sections 3 to 9 keep their numbers and point to **on-demand files in `docs/governance/`**: read one only when your task needs it. For the history behind these rules, see the archived [handover](archive/HANDOVER-2026-11.md).

> **Two scopes**
> - **The studio Project** (this repo) evolves and governs the harness. Its rules are this file and `docs/studio-project-instructions.md`.
> - **App Projects** build apps with the harness, pull harness updates, and send `harness-idea` issues here. Their rules are the app template: `plugins/studio/templates/project-instructions.md` and `CLAUDE.md`.
> - A change to one scope's rules does not change the other's. Changing the app template changes what apps get at their next sync.

## 1. What app-studio is, and who decides

- **app-studio is the master copy of the harness** that every app is built with: skills, agents, hooks, templates, stack packs, and the loader that brings them into Claude Code Project threads. Nothing in it is about one app.
- **App-Studio Owner (product owner of the harness)** decides what changes and when it ships to apps. The App-Studio Owner doesn't read code and judges by how the workflow behaves.
- **Claude (engineer)** proposes, builds, tests and documents every change, and asks the App-Studio Owner only product decisions, one at a time, each with a recommended answer.
- **Personal setup** (account, laptop and environment notes) is not part of the harness and is never changed from here.

## 2. Where app-studio changes

- **Only in the "app-studio" Claude Code Project** (its instructions are in [studio-project-instructions.md](studio-project-instructions.md)), or, as a fallback, a cloud session with only app-studio attached.
- **Never from an app's Project or session, with no exception:** no approval lifts it, and that includes marking a release `Live check: passed` (only the studio Project does that). Apps send ideas (section 3) and pull released changes (section 6). The harness's write, merge and git hooks refuse writes, merges, approvals and pushes to app-studio from an app (issues stay open for `harness-idea`). Claude's GitHub access is the person's own, so this is a strong guard, not a lock.
- **One exception, the live-check mailbox:** a thread may post reviews and comments on the two never-merged draft PRs of `studio-scratch`, and nothing else there ([live-checks.md](governance/live-checks.md)).
- The app-studio Project runs on its own cloud environment, **"app-studio"**, whose setup script is `scripts/env-setup.sh` (the same file as "app-studio apps"). In a checkout of app-studio itself the loader wires only the Stop hook that keeps `finish` running until DONE; it never loads the harness as if app-studio were an app. "app-studio apps" is for apps; Default stays untouched.

## 3. How ideas come in

One queue: **GitHub issues on app-studio**, labelled `harness-idea` (sent by an app, not yet triaged) or `studio-backlog` (accepted). Ideas from the App-Studio Owner in conversation become a `studio-backlog` issue first, so nothing lives only in a chat. Filing rules and the label rule: [intake.md](governance/intake.md).

## 4. Triage

The coordinator triages open `harness-idea` issues when the App-Studio Owner asks or at the start of a batch: accept (relabel `studio-backlog`), merge (comment on the other issue, close as duplicate) or decline (close with a one-line reason). Closing always leaves exactly one comment, and the trail rules are in [intake.md](governance/intake.md).

Claude recommends; the App-Studio Owner decides anything that changes how they work or what apps do. The order of work is the order the App-Studio Owner gives; without one, issues that hurt every app's daily use come first, then safety, then new capability. `node scripts/coordinator.mjs next` prints that order, dependencies, blocking PRs and likely duplicates, and `coordinator.mjs triage` prints the exact label change and trail comment ([intake.md](governance/intake.md)).

## 5. Building a change

- **One thread per issue**, on the standard thread model. The review model only for risky designs, or after a thread fails twice; the strongest model only when the App-Studio Owner or a plan asks for it. One table maps each role to a model: "Models" in [harness.md](../plugins/studio/skills/harness-sync/harness.md). Read the issue, this file and the files involved before changing anything.
- **Keep the core generic:** app facts go in an app's App profile, stack facts in a stack pack. `node scripts/core-lint.mjs` must pass.
- **When the build is done, run `node scripts/finish.mjs start`** with only the judgement inputs (summary, what changes for the App Creator, scenario ids, what wasn't verified; `node scripts/finish.mjs start --help` lists them), then `node scripts/finish.mjs next` and make exactly the calls it prints until DONE. Every post-build step is code: the change's unreleased entry, checks, PR (always opened as a draft, so CI runs once, when `finish` marks it ready: at once for an internal change, after its live check for one apps receive; apps are told the opposite, never a draft, because nothing in an app marks a draft ready), live check, merge by tier. Report status only from `finish.mjs status`. The inputs and what the code does: [building.md](governance/building.md).
- **Releases come in batches.** A PR never raises the plugin version: its change waits as one small entry in `releases/unreleased/`. A release is cut on purpose, about weekly or when the App-Studio Owner asks, with `node scripts/finish.mjs release`: one version, one changelog section and one release record for every waiting change. Apps get releases only, never what merged since the last one, and no release is cut while a change still waits for its `main` check.
- **Who approves: one table, three classes.** CI sets a PR's tier from what it changes and prints it on the run. The same table lives in code (`scripts/approval-model.mjs`), which the tier rules and CI read, and a test fails when this copy differs.

<!-- approval-rules:start -->
| Kind of change | Who approves | How it is recorded |
| --- | --- | --- |
| A product decision, spending money, closing or deleting work, anything outside this repo | **Owner** | The App-Studio Owner's own message in the thread |
| A release cut | **Owner** | The App-Studio Owner's own message in the thread, before the cut is run |
| A change that asks apps or the Admin to do something by hand (an **App action** or **Admin action**) | **Owner** | The Owner's OK in the thread, then the label `owner-ok` |
| A change to the approval rules themselves: this table and the rules under it, or its copy in code (`scripts/approval-model.mjs`) | **Owner** | The Owner's OK in the thread, then the label `owner-ok` |
| The loader and the setup script | **Independent review** | The review's verdict on the PR, then the label `review-ok`, added by the review thread |
| CI, the tier rules, the merge queue, live checks, and the scripts that finish, merge and release a change | **Independent review** | The review's verdict on the PR, then the label `review-ok`, added by the review thread |
| A safety hook, or the settings that wire the hooks | **Independent review** | The review's verdict on the PR, then the label `review-ok`, added by the review thread |
| A rule file (this file, `docs/studio-project-instructions.md`, `docs/governance/`), unless only its wording changed | **Independent review** | The review's verdict on the PR, then the label `review-ok`, added by the review thread |
| A removed, skipped or weakened test | **Independent review** | The review's verdict on the PR, then the label `review-ok`, added by the review thread |
| What apps get: skills, agents, templates, stack packs, the sync tool | **Automatic** | The green `check` on the PR, which waits for the branch live check |
| Everything else that follows its issue and can be undone by a normal PR: docs, tests, release data, a wording-only edit of a rule file, a file of no known kind, a change of any size | **Automatic** | The green `check` on the PR |

- **Owner:** `owner-ok` records only the App-Studio Owner's own OK, written in the thread for that PR's own changes and never for a later change to them. No session gives an OK on the Owner's behalf, and an approval kept in project memory counts for nothing.
- **Independent review:** the coordinator starts a read-only review thread on a different model from the one that built the change. It returns approve, reject or escalate with one line of reason. It may not approve what it could not check, and it must escalate when the change alters what a rule means, weakens or removes a guard, or goes beyond its issue. On approve, the review thread posts its verdict on the PR and adds `review-ok` itself; no session adds that label on another's word. On reject, the change goes back to its build thread. On escalate, or when the review thread cannot add the label, the verdict goes to the Owner in three plain lines (what changes in how the Owner or the apps work, what could go wrong, the recommendation) and the Owner's own OK decides.
- **Automatic:** merges when `check` is green, never around a required check or approval.
- A thread can raise a PR's class with the label `tier:owner` or `tier:review`, never lower it.
- **Changing this model:** the three classes are a starting point. When they ask for too much approval or too little, the Owner moves a kind of change to another class: one PR that changes this table and its copy in code together, with the Owner's own OK. What to watch: how often an independent review escalates, and how often the Owner's OK was a formality ([ci-and-merge.md](governance/ci-and-merge.md) says how to count both).
<!-- approval-rules:end -->

- **Reviews:** the model review, the coherence review and the harness audit are three sections of one page, [reviews.md](governance/reviews.md): one trigger (a new default model for app threads, or the App-Studio Owner asking), what each checks and costs, how to run it. The coordinator proposes one in a line with its cost and it runs only after the App-Studio Owner says yes; none is scheduled. The harness audit is never proposed by itself.
- **Also in [building.md](governance/building.md):** the checks before a PR, how skills are drafted (skill-creator) and how scenarios are written.

## 6. How changes reach apps

The loader reaches every app at the next thread; harness content only when an app runs `harness-sync`; pack starter files only into new apps; the setup script only after an Admin paste. Avoid changing `scripts/env-setup.sh`, and keep the loader working with every app copy from 0.6.0 on. The table, the loader rules and the rollout rules: [rollout.md](governance/rollout.md).

## 7. Verifying in a real Project

Changes that apps experience (the loader, the bootstrap, the merge flow, the app template's instructions) are verified live on the branch in the **studio-scratch** Project before they merge, and loader or setup changes again on `main`; `finish` requests and reads the checks by code. Changes to app-studio's own instructions or rules (this file, `docs/studio-project-instructions.md`) get no studio-scratch check, because it never sees them: when the change matters, check it with a fresh thread in the app-studio Project. Steps and the mailbox: [live-checks.md](governance/live-checks.md).

## 8. Ways of working (studio Project; the app template has its own copy)

- One thread per issue; never resume a thread that has been idle for over an hour. Start a new one that reads the issue and the PR.
- **A thread stays inside its issue.** When the work is done or blocked it hands back and stops; it never proposes, plans or starts the next issue or phase. Only the coordinator proposes the next issue and starts its thread.
- The coordinator picks the next issue from `node scripts/coordinator.mjs next` rather than reading every issue.
- The coordinator posts to the App-Studio Owner only when something is done, blocked, or needs a decision.
- **Point, don't repeat.** When a thread hands back something for the App-Studio Owner to act on (a test, an OK, a live-check prompt, a manual step), the coordinator sends one short line with a link to that thread and what is needed, instead of repeating the thread's report. A product decision about a thread's own work is asked and answered in that thread. The coordinator summarizes instead when several threads are in parallel and one merged action or recap is more efficient, or when the matter spans more than one thread (ordering, the next issue). The App-Studio Owner can ask the thread for a shorter recap.
- Plain English for the App-Studio Owner: lead with the outcome and its impact; no step-by-step narration; say plainly what wasn't verified.
- Before big work, a short plan and the App-Studio Owner's OK.
- **The Admin does a manual step only when Claude genuinely can't.** Anything Claude can do itself it does, without handing the Admin paste or click instructions (e.g. the coordinator applies the Project instructions itself). It can't edit the Project's "What do you want to work on?" text, repo Settings or delete branches. When a manual step is really needed, give exact, complete, copy-ready instructions.
- Never put secrets in the repo, issues or chat.

## 9. Repo settings that protect `main`

The Admin set GitHub's merge settings and the `main` ruleset once; CI's `check` decides the rest: the tier, the `owner-ok` and `review-ok` labels (section 5), the branch live-check gate, the merge queue and the off switch (`ALL_NEED_OWNER`). A PR can't change how it is judged: `ci.yml` runs only from `main`, any change under `.github/` needs an independent review, and a change to the approval model needs the Owner. Details and settings: [ci-and-merge.md](governance/ci-and-merge.md).

## 10. Two standing rules for what changes

- **A harness change needs a report from a real app.** A change to the harness starts from a `harness-idea` that says what happened in an app (section 3). Internal improvements that no app reported wait for a batch the App-Studio Owner opens. Two exemptions: a safety fix, and a red loader canary.
- **A written rule becomes code when the model has broken it, or when a mistake would be costly; not to save tokens.** Where a hook enforces a rule, the prose says it in one line. Code never sets a verdict that needs judgement. The harness audit ([reviews.md](governance/reviews.md)) stays available and is never proposed by itself.

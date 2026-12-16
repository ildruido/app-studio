# Reviews: model review, coherence review, harness audit

Three reviews of app-studio itself, on one page. **All three are guidance only, run only after the App-Studio Owner says yes, and are never scheduled or run on their own** (a scheduled run costs usage whether or not anything changed). No CI check enforces them. The cheap, mechanical part of the coherence review runs by itself on every PR (`scripts/coherence-lint.mjs`, inside the required `check`).

## When to propose one (the shared trigger)

- **A new Claude model becomes the standard thread model** for app threads (all three), **or**
- **the App-Studio Owner asks** (any one), **or**
- a model review is also due after about 15 releases since the last one (named in "Reviews done"), and a coherence review after a change to `docs/GOVERNANCE.md`, a skill's behaviour or description, the app template's instructions (`plugins/studio/templates/`) or the coordinator routing.

The coordinator (or the thread that made the change) proposes it in **one line with its cost**, taken from the section below. It runs only after the App-Studio Owner says yes in that thread (GOVERNANCE section 4: Claude recommends, the Owner decides).

| Review | Checks | Measured cost | Run it |
|---|---|---|---|
| Model review | which workarounds a better model no longer needs | one thread, about an hour, 15 short headless runs (14 on the standard thread model), about 3 US dollars of use (#363) | by hand, scratch app |
| Coherence review | whether skills, agents, the app template and module docs still agree with GOVERNANCE and each other | one thread, about 250 KB (roughly 65K tokens) of rule text read once; the optional routing test is 77 short calls per run (#364) | by hand in one thread, or the saved workflow `coherence-review` or the skill `coherence-review` |
| Harness audit | which prose steps could become code | 8 slice agents on the standard thread model plus one synthesis agent, roughly 150-250K tokens | the saved workflow `harness-audit` |

## Model review: keep the harness as small as the model allows

Guidance only (App-Studio Owner, 2026-11-25). Every part of the harness encodes an assumption about what the model can't do alone; a better model makes some of those assumptions false.

Cost: see the table at the top (no live-check scenario is used).

### What

**The removal test**, only for the workaround list below. Per row: turn the workaround off in a scratch app, run the same task with and without it, and keep the removal only if the result is as good. Test only what the new model plausibly fixes.

- **Test on the standard thread model**, whatever model the review thread itself runs on: a workaround can go only when the model that app threads normally use no longer needs it.
- **How a row is run** (what the first review did; no live-check scenario covers a workaround, so none is used):
  1. Build a scratch app outside the repo: `node scripts/studio-sync.mjs install --app <dir> --live-check`, then `pack add artifact`, fill the App profile with two or three domain rules, and add one backlog item with numbered acceptance criteria.
  2. For a review row, commit a small feature on a branch with **known defects** (the first review seeded 10: a broken domain rule, an off-by-one, unsafe HTML, a missing confirmation, weak tests, dead code and so on) and write the list down before any run.
  3. Run each arm headless from the scratch app, on the standard thread model: `claude -p "Run the <agent> agent on ..." --model <id> --output-format stream-json --verbose --allowedTools "Agent,Read,Grep,Glob,Bash(node .claude/hooks/*),Bash(git diff *),Bash(git log *),Bash(npm run *)"`. Change one thing per arm (one frontmatter line, or one sentence), in a fresh copy of the app, at least twice per arm.
  4. Read the facts from the saved stream, not from the summary: which model ran the agent, which files it read, how many of the known defects it found, the cost and the time.
- **A workaround that guards against the platform, not the model, is not a row.** A model review cannot test it; it goes when the platform changes.

The audit for prose that code could do (the third review on this page) is **not part of the review**. It is optional and runs only when the App-Studio Owner asks for it.

### Where the model is named

- **One table maps each role to a model:** "Models" in `plugins/studio/skills/harness-sync/harness.md`, which every app gets. The roles are **the standard thread model**, **the review model** and **the strongest model** (a third tier that runs only when the App-Studio Owner, an App Creator or a written plan asks for it; decided 2026-11-27).
- **Rules name the role, never the model:** this repo's governance pages, the app template, skills, agents and packs. `coherence-lint` rule 8 fails on a model name in those files, and on an agent that pins a model the table does not list.
- **Frontmatter pins it for helpers:** `model:` and `effort:` in `plugins/studio/agents/*.md`, `packs/*/agents/*.md` and each `SKILL.md`.
- **Read from the table by code:** the settings lines of `app-setup.mjs project-report`.
- **Named for another reason (not thread models):** `CLAUDE_CODE_SUBAGENT_MODEL` in `plugins/studio/templates/settings.json` (the fallback for an agent with no pin), the two saved workflows in `.claude/workflows/`, `scripts/routing-test/run.py`, and the `ai-web` pack (the models an app's own AI feature calls).

A model upgrade is therefore: the table, the agents' `model:` lines, and the settings fallback. It triggers this review.

### Workarounds to test (short on purpose)

| Component | Exists because the model once... | Test by |
|---|---|---|
| Agents told to read the App profile only when it is not already in their context (`coherence-lint` rule 6 forbids an unconditional read) | re-read `CLAUDE.md` in every helper agent | in a live Project thread: ask a helper agent to quote the App profile without a tool. If it can't, drop rule 6 and tell agents to read it |
| Pinned efforts of `planner` and `reviewer` (`effort: high`) | needed more effort to plan and review well | lowering one step, comparing runs on the same seeded diff and item |
| Pinned model of `reviewer-deep` and `research-skeptic` (the review model) | missed defects in risky diffs on the standard model | running the same seeded diff on the standard thread model; needs a diff hard enough that the standard reviewer misses something |
| Pinned effort of `qa` (`effort: medium`) | did shallow QA at low effort | lowering one step in a scratch app with dependencies and a browser installed |
| `effort: low` pins on mechanical skills (release, harness-sync, test-handoff, harness-idea, human-docs) | wasted effort on mechanical work | already low; one real run of each on a new model, checked against the skill's steps |
| Prose rules that repeat what a hook already enforces | skipped the rule | deleting the prose, keeping the hook, running the action the hook guards (the first list went to #365) |
| The `finish` reminder at the end of a turn in app-studio (Stop hook) | stopped before the merge | one internal PR on the standard thread model with the reminder off; needs a way to switch it off for one thread, which does not exist yet |

Not rows (platform guards, see "What"): the second delivery of a Stop-hook failure at the next tool call (the turn can end although the hook blocked it, #214).

Add a row when you add a workaround; remove it when the test shows it is no longer needed.

### Reviews done

| Date | Model | Result |
|---|---|---|
| 2026-11-27 | Tested on Sonnet 5.5 (thread on Fable 5.2), Claude Code 2.1.332, #363 | No workaround removed: one reworded so it is safe either way, the others kept; details below. Model names in prose replaced by roles and one table. |

#### What the first review taught (2026-11-27)

Result per workaround, on a scratch app with 10 seeded defects:

| Workaround | What was run | Result |
|---|---|---|
| Agents told "`CLAUDE.md` is already in your context, don't read it again" (and `coherence-lint` rule 6) | 12 agent runs with and without the sentence, and probes asking a session to quote the App profile without tools | **Reworded, rule kept, premise not settled.** The scratch app never had `CLAUDE.md` in context, not even in the main session (a headless run in a cloud container does not trust the folder), so the runs could not show whether a helper agent gets it in a real thread. They did show what happens when it is missing: `reviewer` and `reviewer-deep` read the file anyway (7 of 8 runs), while `planner` and `qa` obeyed the sentence and worked without the App profile (2 of 2 runs each). The agents now say "read the App profile unless it is already in your context", which costs nothing when it is there. Checked once after the change: the reworded `planner` read it and planned to the domain rules. |
| `reviewer` at `effort: high` | the seeded diff, 4 runs at high and 2 at medium | **Kept, not settled.** Medium found 10 of 10 defects in both runs, as high did, for about a third less cost and half the time. The diff was too easy to separate them, so the pin stays until a harder diff is tried. |
| `reviewer-deep` on the review model | the same diff once on the review model, compared with the 4 standard-model runs | **Kept.** Both found 10 of 10. The review model also found a data-loss path and a two-tab overwrite that the standard runs rated lower or missed, at about three times the cost. One easy diff does not justify moving risky reviews down. |
| `planner` at `effort: high` | the item planned once at high and once at medium | **Kept, not settled.** The two plans covered the same criteria and risks; one run each proves little. |
| `qa` at `effort: medium` | once at medium, once at low | **Kept.** The seeded diff did not build, so neither run reached the browser. Medium still listed every uncovered criterion; low said it could not tell. |
| `effort: low` on mechanical skills | no run of its own; the real `harness-sync` of #359 ran on the standard model | **Kept.** `harness-sync` was followed in a real 76-release update. `release`, `test-handoff`, `harness-idea` and `human-docs` were not tested. |
| Prose that repeats a hook | not tested, by the issue's own instruction | The list of candidates went to #365. |
| The `finish` reminder (Stop hook) | not tested | It can't be switched off for one thread without changing the loader, and a fair test is a real merge on the standard model. The row now says so. |

What changed in this page because of the run:

- **The procedure said to run "the live-check scenarios that cover" a workaround. None does.** The removal test is now a scratch app, seeded defects and headless runs, written out under "What".
- **Rows were regrouped by what one test can answer:** the single row "pinned agent models and efforts" became three, because effort and model need different tests and `qa` needs an app that builds.
- **Two rows were missing:** `research-skeptic` (pinned to the review model) and `human-docs` (`effort: low`). Both are added, not tested.
- **The Stop-hook row mixed two things.** The reminder is a model workaround; the second delivery of a missed failure guards against the platform (#214) and is no longer a row.
- **"Only in frontmatter" was not true.** The section now lists every place a model is named, and a lint rule keeps prose to roles.
- **Next time, make the seeded diff harder and make it build.** Ten plain defects were found by every arm, and one of them (unused code) broke the build and stopped both `qa` runs. Seed defects that need reasoning across files, and check `npm run build` before the first run.
- **The harness's own verdict step fails in a headless run:** the agents could not pipe JSON into `verdict.mjs` under a tool allowlist. It does not affect the findings; allow `Write` to the scratch app next time.
- **A headless run in a cloud container does not load the scratch app's `CLAUDE.md`,** so any row about what is "already in context" cannot be tested this way. Test it in a live Project thread instead: ask a helper agent to quote the App profile without using a tool.
- **Check the test bed before the first arm:** ask the main session the same question. This run found the gap only after all the arms had run.


## Coherence review: keep skills, agents and the template coherent

The judgement part of keeping the skills, agents, app template and module docs coherent. Trigger and cost: see the top of this page; its cost line is "Last run" below.

### Steps

1. **Run the cheap check first:** `node scripts/coherence-lint.mjs`. Fix what it finds before reading anything.
2. **Read everything apps receive, in one thread** (the step that found the real problems in both reviews): the app template, every skill and agent of the core and of each module, and each module's managed docs, against GOVERNANCE and against each other. It is about 250 KB, so one thread holds it all, and the contradictions sit between files. Run the checks in `docs/audits/harness-audit.json` (`coherence.checks`): scope and roles, contradictions, modules against the core, who tells the App Creator, and rules said twice.
3. **Apply the lenses and checks below to every finding** before ranking it.
4. **Optional, costs usage, ask again before running:** the routing test, `scripts/routing-test/run.py`. It builds a fixture app from this repo (all skills loaded together, the core's and the ones modules ship, the app template and coordinator routing, a small backlog) and sends the prompts in `queries.json` (77 on 2026-11-27: casual user phrasing and coordinator-style briefs, plus read-only negatives). Requests for a discovery skill run in a second fixture that is still in discovery. Each run leaves its score and misses in `scripts/routing-test/results/<date>.json`: commit that file with the PR. Use it after description or routing changes, not per PR. Notes: run 3 workers at most; an error is not "no skill"; review misses by hand because a label can be wrong; add a query whenever a real routing miss is reported; keep `queries.json` in step with the template.
5. **Write the result** as a short report: findings ranked by product impact, each with its verdict, the fix, its tier, whether it needs a live check, and **what was not verified**. Fix wording, pointers and anything a lint rule can hold in the review's own PR (an issue and a thread each would cost more than the fix); file as `studio-backlog` issues only what changes behaviour, needs a design or needs a product decision.
6. **Feed the run back:** update "Last run" below, drop or merge a check that found nothing twice running, add a check for a kind of finding that was only spotted by reading, and turn every mechanical finding into a `coherence-lint.mjs` rule with a test.

### Lenses (keep app-studio and apps apart)

| | app-studio (the harness) | an app |
|---|---|---|
| Rulebook | `docs/GOVERNANCE.md`, `docs/studio-project-instructions.md` | the app template (`CLAUDE.md`, `project-instructions.md`) and the app's own decision log |
| Who runs the text | studio threads follow GOVERNANCE; skills are content there | the app's Claude runs the skills |
| Merging | tiers, `owner-ok`, live check | the app's own merge rules |

For every finding ask:
1. Whose rulebook applies to the actor in the finding?
2. Who reads this text: an app Claude (applier) or a studio thread (maintainer)?
3. Is the text shipped to apps, or does it only live in app-studio?
4. Does the "contradiction" compare two rules of the same scope?
5. Which role is named (App-Studio Owner, App Creator, Tester, Admin) and does it exist in that scope? "Owner" inside an app is not the App-Studio Owner.

The areas to sweep: apps vs app-studio scope; sync (sender side vs receiver side: pinned copy, `lock.json`, live-check gate); ideas (proposer: an app files `harness-idea` and may not edit the harness; triager: the studio coordinator accepts, merges or declines and leaves the trail comment); governance (evolving app-studio vs building apps); roles.

Verdict per finding: Confirmed, Refined, Downgraded, Wrong (scope mix-up), Added.

### Keep out of the review

The full skill-creator loop over all skills (hundreds of calls) and scenario dry-runs as proof. Dry-runs are fine as a fixed list for stop rules. Skill changes still follow GOVERNANCE section 5.

### Running it as a workflow

Steps 2-3 also exist as the saved workflow `.claude/workflows/coherence-review.js` (one agent per check and one for the report; rough cost in its description), and the harness audit as `harness-audit.js`. Both read their checks and slices from `docs/audits/harness-audit.json`, passed as the workflow's `args`. Same rule: run only after the App-Studio Owner says yes. Prefer one thread reading by hand while the text fits in one context: each workflow agent reads most of the same files again and cannot see a contradiction that spans two checks. Use the workflow when a read independent of the thread that made the changes is wanted.

### Last run: 2026-11-27 (issue #364, before 1.0, with the discovery, research and human-docs modules)

- **Cost, for the next one-line proposal:** one thread, no helper agents, about 250 KB (roughly 65K tokens) of rule text read once, fixes included in the same session. The routing test is 77 short calls on the standard thread model per run; this review used about 190 because the fixture and the scoring were being repaired. Token counts are estimates: the thread could not meter itself.
- **Found by reading, fixed in the same PR:**
  - a discovery document's PR waits for sign-off while the always-loaded merge rule says "merge on green"; nothing said the wait is an exception, who merges a late approval, or that studies do not wait;
  - the merge rule named a required check a discovery app does not have;
  - four skills still sent test scripts, plans or questions "through the coordinator" after the template moved them into the thread;
  - two skills pointed at sections of `CLAUDE.md` that had moved to `harness.md`;
  - five places described a model by strength ("a strong model", "the strongest model the session offers"), one of them starting the strongest model without being asked;
  - the template said the coordinator "proposes" the next discovery document without saying whether it waits;
  - the draft-PR rule is opposite in the two scopes and neither said so;
  - the discovery folder is called history although the decision log in it stays live; the handoff skill read app-studio's pack list with no fallback; the module's STACK.md repeated its WORKFLOW.md.
- **Checks that found nothing:** scope leaks and roles. Merged into one check and kept (its entry says why).
- **Missed by the old checks, now covered:** "modules against the core" and "who tells the App Creator" are new checks; `copied-rules` became `said-twice` and covers module docs.
- **Now caught by `coherence-lint.mjs`:** rule 9 (a pointer to a `CLAUDE.md` section the template does not have) and rule 10 (a model described by strength).
- **Routing test** (every core and module skill loaded together, 77 requests, one run each): 73 of 77 without the template and 70 of 77 with it handed to each run (`scripts/routing-test/results/2026-11-27.json`). **No request reached a wrong skill in either run**, and every request for a module skill (discovery, research, human-docs) was right. Every miss is a build or sync request where the model looked at the repo before loading the skill (a traced run read `build-feature` on its third move). The request #405 found never reaching `exit-gate` now does, 3 of 3, once the discovery requests run in a fixture that is in discovery. Read the score as: wrong-skill routes must be zero; "looked first" misses of up to about one in ten are the noise of a bare fixture (70 to 76 of 77 over four runs with unchanged descriptions).
- **Not verified:** whether a build thread in a real app loads `build-feature` before it starts work (the fixture has no code, so the model explores it; a fixture with a small real app is a follow-up issue); a headless run in the cloud container does not load the fixture's `CLAUDE.md`, so `run.py` now hands it over as system prompt text, which is close to a real thread but not the same; no skill was run end to end; the wording changes were not tried in a live Project (checked by hand at the 1.0 checkpoints).

## Harness audit

What prose the harness reads every run could become deterministic code. It is **not part of the model review or the coherence review** and is never proposed by itself: run it only when the App-Studio Owner asks (usually after a batch of harness changes or a model upgrade).

- **How:** the saved workflow `.claude/workflows/harness-audit.js`, with the JSON of `docs/audits/harness-audit.json` as its `args`: 8 slice agents (standard model, low effort) and one synthesis agent that ranks the findings and groups them into proposed issues. Read-only: it files nothing.
- **Rule for what moves to code** (GOVERNANCE section 10): a written rule becomes code when the model has broken it or when a mistake would be costly, not to save tokens; where a hook enforces a rule the prose is one line; code never sets a verdict that needs judgement.
- **History:** the 2026-11-18 audit and its findings stay in `docs/audits/deterministic-code/` (start at `INDEX.md`); they are records, not rules.

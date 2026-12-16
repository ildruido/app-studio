// The one place that maps each GitHub action the harness needs to its `gh api` call (REST only: GraphQL and `gh pr ...` are refused
// in threads). Scripts and skills name the action; this file knows the call. The merge gate and write block (plugins/studio/hooks/check.mjs)
// read these forms, so keep a call's method and path written out plainly (no variables) and the merge naming its commit.
// Draft, auto-merge and review-thread actions live under repos/{owner}/{repo}/pulls/{n}/ccr/.

const repoPath = ({ owner, repo }) => `repos/${owner}/${repo}`;
/** A call with a JSON body: the body goes in on stdin, so no quoting of titles or Markdown can break it. */
const withBody = (method, path, body) => `gh api -X ${method} ${path} --input - <<'JSON'\n${JSON.stringify(body)}\nJSON`;

export const gh = {
  /** Open a PR (a draft by default: finish marks it ready when CI should run). */
  createPr: (R, { title, head, base = "main", draft = true, body }) => withBody("POST", `${repoPath(R)}/pulls`, { title, head, base, draft, body }),
  readPr: (R, n) => `gh api ${repoPath(R)}/pulls/${n}`,
  /** Check runs of one commit, whole and unfiltered (an app's merge gate reads the same from GitHub itself when a thread merges, #474). */
  checkRuns: (R, sha) => `gh api ${repoPath(R)}/commits/${sha}/check-runs`,
  /** One CI job (its steps with their conclusions); the id is a check run's id. */
  readJob: (R, jobId) => `gh api ${repoPath(R)}/actions/jobs/${jobId}`,
  jobLogs: (R, jobId) => `gh api ${repoPath(R)}/actions/jobs/${jobId}/logs`,
  /** A PR's conversation comments (the newest are on the last page when there are over 100). */
  comments: (R, n) => `gh api '${repoPath(R)}/issues/${n}/comments?per_page=100'`,
  reviews: (R, n) => `gh api '${repoPath(R)}/pulls/${n}/reviews?per_page=100'`,
  assign: (R, n, login) => withBody("POST", `${repoPath(R)}/issues/${n}/assignees`, { assignees: [login] }),
  requestReview: (R, n, login) => withBody("POST", `${repoPath(R)}/pulls/${n}/requested_reviewers`, { reviewers: [login] }),
  markReady: (R, n) => `gh api -X POST ${repoPath(R)}/pulls/${n}/ccr/ready_for_review`,
  convertToDraft: (R, n) => `gh api -X POST ${repoPath(R)}/pulls/${n}/ccr/convert_to_draft`,
  /** Squash-merge, naming the commit merged (written out literally: the merge gate matches the checks to it). */
  merge: (R, n, sha) => `gh api -X PUT ${repoPath(R)}/pulls/${n}/merge -f merge_method=squash -f sha=${sha}`,
  autoMerge: (R, n) => `gh api -X PUT ${repoPath(R)}/pulls/${n}/ccr/auto_merge -f merge_method=squash`,
  /** Adds a label (keeps the others). */
  addLabel: (R, n, label) => withBody("POST", `${repoPath(R)}/issues/${n}/labels`, { labels: [label] }),
  comment: (R, n, body) => withBody("POST", `${repoPath(R)}/issues/${n}/comments`, { body }),
  /** A review (comment only) on a PR: the live-check mailbox. */
  postReview: (R, n, body) => withBody("POST", `${repoPath(R)}/pulls/${n}/reviews`, { event: "COMMENT", body }),
  runWorkflow: (R, file, ref = "main") => `gh api -X POST ${repoPath(R)}/actions/workflows/${file}/dispatches -f ref=${ref}`,
  /** Open issues carrying one label (the queue read; page 1 of 100 is enough for the harness queue). */
  listIssues: (R, label) => `gh api '${repoPath(R)}/issues?state=open&labels=${label}&per_page=100'`,
  listPrs: (R) => `gh api '${repoPath(R)}/pulls?state=open&per_page=30'`,
  /** Replaces the issue's whole label list. */
  setLabels: (R, n, labels) => withBody("PUT", `${repoPath(R)}/issues/${n}/labels`, { labels }),
  closeIssue: (R, n, reason) => withBody("PATCH", `${repoPath(R)}/issues/${n}`, { state: "closed", state_reason: reason }),
  rulesets: (R) => `gh api ${repoPath(R)}/rulesets`,
};

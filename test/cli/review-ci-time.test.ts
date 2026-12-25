// Review wait, rounds of review, and CI duration.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Ci } from "../../cli/ci.ts";
import { loadGitHub, type PullRequest, type WorkflowRun } from "../../cli/github/load.ts";
import type { GitHubRequest } from "../../cli/github/source.ts";
import type { LinkedWork, Ticket } from "../../cli/linker.ts";
import { ciDuration } from "../../cli/metrics/ci-duration.ts";
import { reviewRounds, reviewWait } from "../../cli/metrics/review-wait.ts";

const at = (hour: number) => new Date(Date.UTC(2026, 9, 1, hour));
const review = (hour: number, state: string, byBot = false, byAuthor = false) => ({ at: at(hour), state, byBot, byAuthor });

function pr(number: number, extra: Partial<PullRequest> = {}): PullRequest {
  return { number, createdAt: at(0), mergedAt: at(40), headRefName: `b${String(number)}`, reviews: [], ...extra } as unknown as PullRequest;
}

const run = (sha: string, hour: number, minutes?: number, firstAttemptConclusion = "success"): WorkflowRun =>
  ({ id: hour, path: "check.yml", event: "pull_request", headBranch: "b1", headSha: sha, createdAt: at(hour), firstAttemptConclusion, firstAttemptMs: minutes === undefined ? undefined : minutes * 60_000 }) as WorkflowRun;

function work(prs: PullRequest[], runs: WorkflowRun[] = []): LinkedWork {
  const tickets = prs.map((p) => ({ id: `PR #${String(p.number)}`, pullRequests: [p] }) as unknown as Ticket);
  const ci: Ci = { defaultBranch: "main", mainWorkflow: "check.yml", runs: [...runs].reverse() };
  return { tickets, ci } as unknown as LinkedWork;
}

describe("review wait", () => {
  it("starts a draft PR's wait when it was marked ready, and skips bots' reviews", () => {
    const draft = pr(1, { readyAt: [at(10)], reviews: [review(5, "COMMENTED"), review(11, "COMMENTED", true), review(13, "APPROVED")] });
    const value = reviewWait.compute(work([draft])).value;
    assert.notEqual(value, "unknown");
    if (value === "unknown") return;

    assert.deepEqual(value.perPullRequest, [{ pullRequest: 1, hours: 3, rounds: 1 }]);
  });

  it("keeps the review of a PR later turned back to draft, and times one after that from when it was ready again", () => {
    const kept = pr(1, { readyAt: [at(0), at(20)], reviews: [review(1, "COMMENTED"), review(21, "APPROVED")] });
    const later = pr(2, { readyAt: [at(0), at(20)], reviews: [review(22, "APPROVED")] });
    const value = reviewWait.compute(work([kept, later])).value;
    assert.ok(value !== "unknown");

    assert.deepEqual(value.perPullRequest?.map((row) => row.hours), [1, 2]);
  });

  it("counts neither the author's own comments nor a review after the merge", () => {
    const own = pr(1, { reviews: [review(1, "COMMENTED", false, true), review(4, "COMMENTED")] });
    const after = pr(2, { reviews: [review(41, "CHANGES_REQUESTED")] });
    const value = reviewWait.compute(work([own, after])).value;
    assert.ok(value !== "unknown");

    assert.deepEqual(value.perPullRequest, [{ pullRequest: 1, hours: 4, rounds: 1 }]);
    assert.equal(value.unreviewed, 1);
    assert.equal(reviewRounds(after, work([after]).ci), 0);
  });

  it("is unknown, not zero, for a PR never reviewed", () => {
    assert.equal(reviewWait.compute(work([pr(1)])).value, "unknown");
    const value = reviewWait.compute(work([pr(1), pr(2, { reviews: [review(2, "APPROVED")] })])).value;
    assert.ok(value !== "unknown");
    assert.equal(value.unreviewed, 1);
    assert.equal(value.reviewed, 1);
  });

  it("counts a round per stretch between pushes that holds a review asking for changes", () => {
    const reviewed = pr(1, { reviews: [review(2, "CHANGES_REQUESTED"), review(3, "COMMENTED"), review(6, "CHANGES_REQUESTED"), review(9, "APPROVED")] });
    const runs = [run("a", 1), run("a", 1), run("b", 5), run("c", 8)];

    assert.equal(reviewRounds(reviewed, work([reviewed], runs).ci), 2);
  });
});

describe("CI duration", () => {
  it("adds up the main workflow's first attempts per PR", () => {
    const value = ciDuration.compute(work([pr(1)], [run("a", 1, 4), run("b", 5, 6), run("c", 6)])).value;
    assert.ok(value !== "unknown");

    assert.deepEqual(value.perPullRequest, [{ pullRequest: 1, runs: 2, minutes: 10 }]);
    assert.equal(value.p50Minutes, 4);
  });

  it("counts a PR that delivers two tickets once", () => {
    const shared = pr(1);
    const linked = work([shared, shared], [run("a", 1, 10)]);
    const { value, coverage } = ciDuration.compute(linked);
    assert.ok(value !== "unknown");

    assert.equal(value.runs, 1);
    assert.equal(value.totalMinutes, 10);
    assert.deepEqual(coverage, { tickets: 2, of: 2 });
  });

  it("leaves out runs that gave no result", () => {
    const value = ciDuration.compute(work([pr(1)], [run("a", 1, 1, "cancelled"), run("b", 2, 0, "skipped"), run("c", 3, 10), run("d", 4, 12, "failure")])).value;
    assert.ok(value !== "unknown");

    assert.equal(value.runs, 2);
    assert.equal(value.p50Minutes, 10);
  });

  it("reads who reviewed, and when a PR was ready, from its timeline", async () => {
    const opened = "2026-10-01T00:00:00Z";
    const events = (...list: [string, string][]) => ({ nodes: list.map(([__typename, createdAt]) => ({ __typename, createdAt })) });
    const raw = (number: number, timelineItems: unknown) => ({
      number, title: "", url: "", body: "", createdAt: opened, mergedAt: "2026-10-09T00:00:00Z", baseRefName: "main", headRefName: "b", author: { login: "ada" },
      closingIssuesReferences: { nodes: [] }, timelineItems,
      reviews: { nodes: [{ submittedAt: opened, state: "COMMENTED", author: { __typename: "User", login: "ada" } }, { submittedAt: opened, state: "APPROVED", author: { __typename: "User", login: "bob" } }] },
    });
    const page = (key: string, nodes: unknown[] = []) => [{ data: { repository: { [key]: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } }];
    const answers: Record<GitHubRequest, unknown> = {
      repo: { full_name: "o/r", default_branch: "main", private: false, html_url: "" },
      "pull-requests": page("pullRequests", [
        raw(1, events()),
        raw(2, events(["ReadyForReviewEvent", "2026-10-02T00:00:00Z"])),
        raw(3, events(["ConvertToDraftEvent", "2026-10-02T00:00:00Z"], ["ReadyForReviewEvent", "2026-10-03T00:00:00Z"])),
      ]),
      "closed-pull-requests": page("pullRequests"), issues: page("issues"), regressions: page("issues"), "workflow-runs": [{ total_count: 0, workflow_runs: [] }],
    };
    const { pullRequests } = await loadGitHub({ read: (request) => Promise.resolve(answers[request]) });

    assert.deepEqual(pullRequests.map((one) => one.readyAt?.map((date) => date.getUTCDate())), [[1], [2], [1, 3]]);
    assert.deepEqual(pullRequests[0]?.reviews?.map((one) => one.byAuthor), [true, false]);
  });

  it("times a re-run by its first attempt, not its latest", async () => {
    const empty = (key: string) => [{ data: { repository: { [key]: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }];
    const answers: Record<GitHubRequest, unknown> = {
      repo: { full_name: "o/r", default_branch: "main", private: false, html_url: "" },
      "pull-requests": empty("pullRequests"),
      "closed-pull-requests": empty("pullRequests"),
      issues: empty("issues"),
      regressions: empty("issues"),
      "workflow-runs": [
        {
          total_count: 1,
          workflow_runs: [
            {
              id: 1, name: "Check", path: "check.yml", event: "pull_request", head_branch: "b", head_sha: "a", status: "completed", conclusion: "success",
              created_at: "2026-10-01T00:00:00Z", run_attempt: 2, run_started_at: "2026-10-01T05:00:00Z", updated_at: "2026-10-01T05:30:00Z",
              first_attempt: { status: "completed", conclusion: "failure", run_started_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:10:00Z" },
            },
          ],
        },
      ],
    };
    const data = await loadGitHub({ read: (request) => Promise.resolve(answers[request]) });

    assert.equal(data.workflowRuns[0]?.firstAttemptMs, 10 * 60_000);
  });
});

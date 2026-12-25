// On-demand enrichment (docs/adr/0002): for one ticket, what its conventions
// already say and what tracing found, so that the `enrich` skill can propose
// the missing ones; and, once a person accepts some, writing exactly those to
// GitHub as the ordinary conventions. Nothing the model concludes is stored
// anywhere else: an accepted proposal is a declared fact like any other.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { KINDS, kindOf, type Kind } from "./conventions.ts";
import { isBugFix } from "./inferred-regressions.ts";
import type { GitHubData } from "./github/load.ts";
import type { LinkedWork, Ticket } from "./linker.ts";
import { REGRESSION_LABEL } from "./conventions.ts";

export interface EnrichContext {
  /** `#104` or `PR #136`. */
  ticket: string;
  /** The issue to write conventions on; undefined for a PR that is its own ticket. */
  issue: number | undefined;
  /** Its delivered PRs. */
  pullRequests: number[];
  /** Its current kind of change, from its labels. */
  kind: Kind | "unknown" | "conflicting";
  /** Whether it looks like a bug fix (bug label, `fix:` title, `fix/` branch). */
  bugFix: boolean;
  /** `caused-by:` lines already on its issue. */
  declaredCauses: number[];
  /** What reverts and blame found its fix regressed: the only causes a proposal may name. */
  candidates: { ticket: string; /** The fix that shows it, not the cause's own PR. */ pullRequest: number; how: "revert" | "blame" }[];
  /** Its PRs that close no issue: candidates for a `Closes #N` line. */
  unlinkedPullRequests: number[];
  /** What a proposal may add. */
  kinds: readonly Kind[];
}

/** The ticket `#N` names, as an issue or as one of its PRs. */
function findTicket(work: LinkedWork, number: number): Ticket | undefined {
  return (
    work.tickets.find((ticket) => ticket.issue?.number === number) ??
    work.tickets.find((ticket) => ticket.pullRequests.some((pr) => pr.number === number))
  );
}

export function enrichContext(work: LinkedWork, data: GitHubData, bugLabel: string, number: number): EnrichContext {
  const ticket = findTicket(work, number);
  if (!ticket) throw new Error(`#${String(number)} is no delivered ticket or PR of ${data.repo.fullName}`);
  const issues = new Map(data.issues.map((issue) => [issue.number, issue]));
  const regression = data.regressions.find((bug) => bug.number === ticket.issue?.number);
  const prs = new Set(ticket.pullRequests);
  return {
    ticket: ticket.id,
    issue: ticket.issue?.number,
    pullRequests: ticket.pullRequests.map((pr) => pr.number),
    kind: kindOf(ticket.issue?.labels, ticket.pullRequests.flatMap((pr) => pr.labels)),
    bugFix: ticket.pullRequests.some((pr) => isBugFix(pr, issues, bugLabel)) || (ticket.issue?.labels.includes(bugLabel) ?? false),
    declaredCauses: regression?.causedBy ?? [],
    candidates: (work.inferredRegressions ?? [])
      .filter(({ by, cause }) => prs.has(by) && cause !== ticket)
      .map(({ cause, by, how }) => ({ ticket: cause.id, pullRequest: by.number, how })),
    unlinkedPullRequests: ticket.issue ? [] : ticket.pullRequests.filter((pr) => pr.closes.length === 0).map((pr) => pr.number),
    kinds: KINDS,
  };
}

/** The proposals a person accepted, to write. */
export interface Accepted {
  kind?: Kind | undefined;
  /** The ticket or PR number its regression came from: must be one of the context's candidates. */
  causedBy?: number | undefined;
  /** For an unlinked PR: the issue it delivers. */
  closes?: { pullRequest: number; issue: number } | undefined;
}

/** What `enrich-apply` writes to GitHub with. */
export interface GitHubWriter {
  addLabel(number: number, label: string): Promise<void>;
  comment(issue: number, body: string): Promise<void>;
  /** Adds `text` as a line of its own; false when the description already has it. */
  appendToPullRequestBody(pullRequest: number, text: string): Promise<boolean>;
}

/**
 * Writes the accepted proposals for the ticket of `context` as conventions;
 * returns the lines to report. Everything is checked before anything is
 * written: it refuses a cause tracing did not find, a kind outside the six or
 * other than the one already set, and an issue not in `issues` (the repo's).
 * What is already set is not written again, so a run that failed halfway can
 * be repeated.
 */
export async function applyAccepted(context: EnrichContext, accepted: Accepted, writer: GitHubWriter, issues: ReadonlySet<number>): Promise<string[]> {
  if (accepted.kind !== undefined && !KINDS.includes(accepted.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  if (accepted.kind !== undefined && context.kind !== "unknown" && context.kind !== accepted.kind) {
    throw new Error(context.kind === "conflicting" ? `${context.ticket} has several kind:* labels: remove the wrong ones on GitHub` : `${context.ticket} is already labelled kind:${context.kind}`);
  }
  const candidates = new Set(context.candidates.map((candidate) => candidate.ticket));
  if (accepted.causedBy !== undefined && !candidates.has(`#${String(accepted.causedBy)}`) && !candidates.has(`PR #${String(accepted.causedBy)}`)) {
    throw new Error(`#${String(accepted.causedBy)} is not a cause tracing found for ${context.ticket}`);
  }
  if (accepted.closes && !context.unlinkedPullRequests.includes(accepted.closes.pullRequest)) {
    throw new Error(`PR #${String(accepted.closes.pullRequest)} is not an unlinked PR of ${context.ticket}`);
  }
  if (accepted.causedBy !== undefined && context.issue === undefined) throw new Error(`${context.ticket} has no issue to write caused-by on`);
  if (accepted.closes && !issues.has(accepted.closes.issue)) throw new Error(`#${String(accepted.closes.issue)} is not an issue of this repo`);

  const target = context.issue ?? context.pullRequests[0];
  const lines: string[] = [];
  try {
    if (accepted.kind !== undefined && target !== undefined) {
      if (context.kind === accepted.kind) lines.push(`#${String(target)}: already kind:${accepted.kind}`);
      else {
        await writer.addLabel(target, `kind:${accepted.kind}`);
        lines.push(`#${String(target)}: labelled kind:${accepted.kind}`);
      }
    }
    if (accepted.causedBy !== undefined && context.issue !== undefined) {
      const cause = `caused-by: #${String(accepted.causedBy)}`;
      if (context.declaredCauses.includes(accepted.causedBy)) lines.push(`#${String(context.issue)}: already ${cause}`);
      else {
        // The label first: a cause is only read on a labelled issue, so a comment left without it would be written again.
        await writer.addLabel(context.issue, REGRESSION_LABEL);
        lines.push(`#${String(context.issue)}: labelled ${REGRESSION_LABEL}`);
        await writer.comment(context.issue, cause);
        lines.push(`#${String(context.issue)}: ${cause}`);
      }
    }
    if (accepted.closes) {
      const closes = `Closes #${String(accepted.closes.issue)}`;
      const added = await writer.appendToPullRequestBody(accepted.closes.pullRequest, closes);
      lines.push(`PR #${String(accepted.closes.pullRequest)}: ${added ? "" : "already "}${closes}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const done = lines.length > 0 ? ["Done before that:", ...lines] : ["Nothing was written."];
    throw new Error([message, ...done].join("\n"), { cause: error });
  }
  if (lines.length === 0) lines.push("nothing accepted: nothing written");
  return lines;
}

const run = promisify(execFile);

/**
 * `GitHubWriter` through the `gh` CLI. As in `ghSource`, so that what is read
 * and what is written are one repo: `repo` is `owner/name`; without it, `gh`
 * resolves the repo from `cwd`.
 */
export function ghWriter(options: { cwd: string; repo?: string | undefined }): GitHubWriter {
  const env = options.repo ? { ...process.env, GH_REPO: options.repo } : process.env;
  const gh = async (args: string[]) => (await run("gh", args, { cwd: options.cwd, env })).stdout;
  return {
    // The issues endpoint labels issues and PRs alike.
    async addLabel(number, label) {
      await gh(["api", "-X", "POST", `repos/{owner}/{repo}/issues/${String(number)}/labels`, "-f", `labels[]=${label}`]);
    },
    async comment(issue, body) {
      await gh(["issue", "comment", String(issue), "--body", body]);
    },
    async appendToPullRequestBody(pullRequest, text) {
      const body = (JSON.parse(await gh(["pr", "view", String(pullRequest), "--json", "body"])) as { body: string }).body;
      if (body.split("\n").some((line) => line.trim() === text)) return false;
      await gh(["pr", "edit", String(pullRequest), "--body", `${body.trimEnd()}\n\n${text}\n`]);
      return true;
    },
  };
}

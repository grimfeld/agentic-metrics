// On-demand enrichment: the context the skill reads, and writing only what was accepted.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { applyAccepted, ghWriter, type EnrichContext, type GitHubWriter } from "../../cli/enrich.ts";
import { main } from "../../cli/main.ts";
import { fixtureSource } from "../../cli/github/source.ts";

function recording(): { writer: GitHubWriter; writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    writer: {
      addLabel: (number, label) => Promise.resolve(void writes.push(`label #${String(number)} ${label}`)),
      comment: (issue, body) => Promise.resolve(void writes.push(`comment #${String(issue)} ${body}`)),
      appendToPullRequestBody: (pr, text) => Promise.resolve((writes.push(`body #${String(pr)} ${text}`), true)),
    },
  };
}

const ISSUES = new Set([31, 50, 104]);

const context: EnrichContext = {
  ticket: "#50",
  issue: 50,
  pullRequests: [60],
  kind: "unknown",
  bugFix: true,
  declaredCauses: [],
  candidates: [{ ticket: "#31", pullRequest: 60, how: "blame" }],
  unlinkedPullRequests: [],
  kinds: ["feature", "fix", "refactor", "chore", "docs", "test"],
};

describe("enrich: applying", () => {
  it("writes the accepted proposals as conventions", async () => {
    const { writer, writes } = recording();
    await applyAccepted(context, { kind: "fix", causedBy: 31 }, writer, ISSUES);

    assert.deepEqual(writes, ["label #50 kind:fix", "label #50 regression", "comment #50 caused-by: #31"]);
  });

  it("writes nothing when every proposal was rejected", async () => {
    const { writer, writes } = recording();
    assert.deepEqual(await applyAccepted(context, {}, writer, ISSUES), ["nothing accepted: nothing written"]);
    assert.deepEqual(writes, []);
  });

  it("refuses a cause tracing did not find, and writes nothing", async () => {
    const { writer, writes } = recording();
    await assert.rejects(applyAccepted(context, { kind: "fix", causedBy: 7 }, writer, ISSUES), /not a cause tracing found/);
    assert.deepEqual(writes, []);
  });

  it("refuses the fixing PR as its own cause", async () => {
    const { writer, writes } = recording();
    await assert.rejects(applyAccepted(context, { causedBy: 60 }, writer, ISSUES), /not a cause tracing found/);
    assert.deepEqual(writes, []);
  });

  it("refuses to change a kind already set, and writes nothing", async () => {
    const { writer, writes } = recording();
    await assert.rejects(applyAccepted({ ...context, kind: "feature" }, { kind: "fix", causedBy: 31 }, writer, ISSUES), /already labelled kind:feature/);
    await assert.rejects(applyAccepted({ ...context, kind: "conflicting" }, { kind: "fix" }, writer, ISSUES), /several kind/);
    assert.deepEqual(writes, []);
  });

  it("writes nothing when a later part is refused", async () => {
    const { writer, writes } = recording();
    const pr = { ...context, ticket: "PR #136", issue: undefined, pullRequests: [136], unlinkedPullRequests: [136] };
    await assert.rejects(applyAccepted(pr, { kind: "fix", causedBy: 31 }, writer, ISSUES), /no issue to write caused-by on/);
    await assert.rejects(applyAccepted(pr, { kind: "fix", closes: { pullRequest: 136, issue: 999999 } }, writer, ISSUES), /#999999 is not an issue/);
    assert.deepEqual(writes, []);
  });

  it("says a Closes line was already there", async () => {
    const pr = { ...context, ticket: "PR #136", issue: undefined, pullRequests: [136], unlinkedPullRequests: [136] };
    const writer = { ...recording().writer, appendToPullRequestBody: () => Promise.resolve(false) };

    assert.deepEqual(await applyAccepted(pr, { closes: { pullRequest: 136, issue: 104 } }, writer, ISSUES), ["PR #136: already Closes #104"]);
  });

  it("says what a run that failed halfway wrote, and repeating it writes only the rest", async () => {
    const { writer, writes } = recording();
    const failing = { ...writer, comment: () => Promise.reject(new Error("HTTP 502")) };
    await assert.rejects(applyAccepted(context, { kind: "fix", causedBy: 31 }, failing, ISSUES), /HTTP 502\nDone before that:\n#50: labelled kind:fix\n#50: labelled regression/);
    writes.length = 0;

    await applyAccepted({ ...context, kind: "fix" }, { kind: "fix", causedBy: 31 }, writer, ISSUES);
    assert.deepEqual(writes, ["label #50 regression", "comment #50 caused-by: #31"]);
    writes.length = 0;

    assert.deepEqual(await applyAccepted({ ...context, kind: "fix", declaredCauses: [31] }, { kind: "fix", causedBy: 31 }, writer, ISSUES), ["#50: already kind:fix", "#50: already caused-by: #31"]);
    assert.deepEqual(writes, []);
  });

  it("adds Closes to an unlinked PR only", async () => {
    const { writer, writes } = recording();
    const unlinked = { ...context, ticket: "PR #136", issue: undefined, pullRequests: [136], unlinkedPullRequests: [136], bugFix: false, candidates: [] };
    await applyAccepted(unlinked, { closes: { pullRequest: 136, issue: 104 } }, writer, ISSUES);
    await assert.rejects(applyAccepted(unlinked, { closes: { pullRequest: 999, issue: 104 } }, writer, ISSUES));

    assert.deepEqual(writes, ["body #136 Closes #104"]);
  });
});

describe("enrich: the repo written to", () => {
  it("is the one --repo names, not the one of the working directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-gh-"));
    const { PATH } = process.env;
    try {
      // A `gh` that notes the repo it was pointed at.
      writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$GH_REPO $1 $2" >> "${join(dir, "log")}"\necho '{"body":""}'\n`);
      chmodSync(join(dir, "gh"), 0o755);
      process.env["PATH"] = `${dir}${delimiter}${PATH ?? ""}`;
      const writer = ghWriter({ cwd: dir, repo: "o/other" });
      await writer.addLabel(1, "kind:fix");
      await writer.comment(1, "caused-by: #2");
      await writer.appendToPullRequestBody(3, "Closes #1");

      assert.deepEqual(readFileSync(join(dir, "log"), "utf8").trim().split("\n"), ["o/other api -X", "o/other issue comment", "o/other pr view", "o/other pr edit"]);
    } finally {
      process.env["PATH"] = PATH;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("enrich: the Closes line", () => {
  it("is added once: a description that has it is left alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-gh-"));
    const { PATH } = process.env;
    try {
      writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$1 $2" >> "${join(dir, "log")}"\ncat "${join(dir, "body.json")}"\n`);
      chmodSync(join(dir, "gh"), 0o755);
      process.env["PATH"] = `${dir}${delimiter}${PATH ?? ""}`;
      const append = (body: string) => {
        writeFileSync(join(dir, "body.json"), JSON.stringify({ body }));
        return ghWriter({ cwd: dir }).appendToPullRequestBody(3, "Closes #1");
      };

      assert.equal(await append("What it does.\r\n\r\nCloses #1\r\n"), false);
      assert.equal(await append("Closes #12"), true);
      assert.deepEqual(readFileSync(join(dir, "log"), "utf8").trim().split("\n"), ["pr view", "pr view", "pr edit"]);
    } finally {
      process.env["PATH"] = PATH;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("enrich: context", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "am-enrich-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("gives a ticket's kind, links and candidates as JSON", async () => {
    let out = "";
    const status = await main(["enrich-context", "#136"], { cwd, github: fixtureSource(join(import.meta.dirname, "../fixtures/github/lifeline")), stdout: (text) => (out += text) });
    assert.equal(status, 0);
    const parsed = JSON.parse(out) as EnrichContext;

    assert.equal(parsed.ticket, "PR #136");
    assert.equal(parsed.kind, "unknown");
    assert.deepEqual(parsed.unlinkedPullRequests, [136]);
  });

  it("apply refuses an issue the repo does not have", async () => {
    const { writer, writes } = recording();
    let err = "";
    const github = fixtureSource(join(import.meta.dirname, "../fixtures/github/lifeline"));
    const status = await main(["enrich-apply", "136", "--kind", "fix", "--closes", "136:999999"], { cwd, writer, github, stdout: () => {}, stderr: (text) => (err += text) });

    assert.notEqual(status, 0);
    assert.match(err, /#999999 is not an issue/);
    assert.deepEqual(writes, []);
  });

  it("apply writes nothing without an acceptance", async () => {
    const { writer, writes } = recording();
    const status = await main(["enrich-apply", "104"], { cwd, writer, github: fixtureSource(join(import.meta.dirname, "../fixtures/github/lifeline")), stdout: () => {} });

    assert.equal(status, 0);
    assert.deepEqual(writes, []);
  });
});

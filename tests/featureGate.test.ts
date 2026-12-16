import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runFeatureGate, runTestsIn, clearTestCache, featureGateFailure } from "@/lib/gates";
import { createFeatureBranch } from "@/lib/git";
import { createProject, createFeature, updateProject, updateFeature } from "@/lib/store";
import { commitFile, git, makeRepo, uid } from "./helpers";

// A project on a real repo, plus a feature on its own integration branch.
async function fixture(testCommand: string) {
  const repo = await makeRepo();
  const project = updateProject(createProject({ name: `FG-${uid()}` }).id, {
    repo_path: repo,
    branch: "main",
    test_command: testCommand,
  })!;
  const created = createFeature({ project_id: project.id, name: `Feat-${uid()}` });
  const branch = `feature/${created.id}`;
  await createFeatureBranch(repo, branch, "main");
  const feature = updateFeature(created.id, { branch })!;
  return { repo, project, feature, branch };
}

beforeEach(() => clearTestCache());

describe("runFeatureGate", () => {
  // The hole this closes: every member task is gated in its own worktree, so a
  // set of individually-green changes could assemble into a red branch and ship
  // with nothing having run the suite against the result.
  it("fails the feature when the assembled branch fails the project's tests", async () => {
    const { repo, project, feature, branch } = await fixture("sh ./check.sh");
    await git(repo, "checkout", "-q", branch);
    await commitFile(repo, "check.sh", "exit 1\n", "a check that fails");
    await git(repo, "checkout", "-q", "main");

    const gate = await runFeatureGate(project, feature);
    expect(gate.ran).toBe(true);
    expect(gate.ok).toBe(false);
    expect(gate.inconclusive).toBeFalsy();
  }, 30_000);

  // The stored output is a tail, and a long suite prints its failing test names
  // (and stderr-only causes) far above it. The report must still carry them.
  it("reports failure lines from the whole output, not just the tail", async () => {
    const { repo, project, feature, branch } = await fixture("sh ./check.sh");
    await git(repo, "checkout", "-q", branch);
    await commitFile(
      repo,
      "check.sh",
      [
        `echo "SCRIPT ERROR: Failed to load script res://sim/world.gd" >&2`,
        `echo "SCRIPT ERROR: Failed to load script res://sim/world.gd" >&2`,
        `i=0; while [ $i -lt 3000 ]; do echo "ok $i some ordinary passing output"; i=$((i+1)); done`,
        `echo "1434 tests, 8 failing"`,
        `exit 1`,
      ].join("\n") + "\n",
      "a long red suite"
    );
    const tip = await git(repo, "rev-parse", "HEAD");
    await git(repo, "checkout", "-q", "main");

    const gate = await runFeatureGate(project, feature);
    expect(gate.ok).toBe(false);
    expect(gate.sha).toBe(tip);
    expect(gate.output).not.toContain("Failed to load script"); // far from the tail
    const report = featureGateFailure(feature, project, gate);
    expect(report.match(/Failed to load script/g)).toHaveLength(1); // de-duplicated
    expect(report).toContain("1434 tests, 8 failing");
    expect(report).not.toContain("ok 5 some ordinary"); // the noise stays out
  }, 30_000);

  it("passes when the assembled branch is green", async () => {
    const { repo, project, feature, branch } = await fixture("sh ./check.sh");
    await git(repo, "checkout", "-q", branch);
    await commitFile(repo, "check.sh", "exit 0\n", "a check that passes");
    await git(repo, "checkout", "-q", "main");

    const gate = await runFeatureGate(project, feature);
    expect(gate.ok).toBe(true);
    expect(gate.ran).toBe(true);
  }, 30_000);

  // It tests the FEATURE branch, not whatever the main tree happens to be on.
  it("reads the feature branch even when main has a passing check", async () => {
    const { repo, project, feature, branch } = await fixture("sh ./check.sh");
    await commitFile(repo, "check.sh", "exit 0\n", "main is green");
    await git(repo, "checkout", "-q", branch);
    await commitFile(repo, "check.sh", "exit 1\n", "the feature is not");
    await git(repo, "checkout", "-q", "main");

    expect((await runFeatureGate(project, feature)).ok).toBe(false);
  }, 30_000);

  it("is a no-op for a project with no test command", async () => {
    const { project, feature } = await fixture("");
    const gate = await runFeatureGate(project, feature);
    expect(gate).toMatchObject({ ok: true, ran: false });
  });

  it("reports inconclusive rather than failure when the branch cannot be checked out", async () => {
    const { project, feature } = await fixture("sh ./check.sh");
    const broken = updateFeature(feature.id, { branch: "no/such/branch" })!;
    const gate = await runFeatureGate(project, broken);
    expect(gate.ok).toBe(false);
    expect(gate.inconclusive).toBe(true);
  }, 30_000);

  // The ship route and autopilot's maybeOpenPr both gate the same feature, and
  // the throwaway worktree path is derived from the feature id alone — so the
  // second run's pre-add cleanup used to delete the tree the first run was still
  // testing in, failing it wherever its suite next touched the filesystem.
  it("shares one run when the same feature is gated twice at once", async () => {
    const probe = path.join(os.tmpdir(), `orch-gate-probe-${uid()}`);
    // Counts invocations, then proves the worktree still exists at the end.
    const { repo, project, feature, branch } = await fixture(
      `echo ran >> ${probe}; sleep 1; cat check.sh > /dev/null`
    );
    await git(repo, "checkout", "-q", branch);
    await commitFile(repo, "check.sh", "exit 0\n", "green");
    await git(repo, "checkout", "-q", "main");

    const [a, b] = await Promise.all([runFeatureGate(project, feature), runFeatureGate(project, feature)]);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect(fs.readFileSync(probe, "utf8").trim().split("\n")).toHaveLength(1);
  }, 30_000);

  it("leaves no worktree behind", async () => {
    const { repo, project, feature, branch } = await fixture("sh ./check.sh");
    await git(repo, "checkout", "-q", branch);
    await commitFile(repo, "check.sh", "exit 0\n", "green");
    await git(repo, "checkout", "-q", "main");

    await runFeatureGate(project, feature);
    const list = await git(repo, "worktree", "list");
    expect(list).not.toContain(".tmp-gate-");
  }, 30_000);
});

describe("test result cache", () => {
  it("reuses a result for an unchanged clean tree", async () => {
    const repo = await makeRepo();
    // Appends a line per run, so the output itself counts the invocations.
    const project = updateProject(createProject({ name: `Cache-${uid()}` }).id, {
      repo_path: repo,
      branch: "main",
      test_command: "echo ran >> /tmp/orch-cache-probe-" + uid() + "; echo done",
    })!;

    const first = await runTestsIn(project, repo);
    const second = await runTestsIn(project, repo);
    expect(first.ok).toBe(true);
    expect(first.cached).toBeUndefined(); // the run that actually ran
    // Served from cache, byte for byte — and marked as such, so the gate's
    // timing log can say "(cached)" instead of reporting a 0.0s suite.
    expect(second).toEqual({ ...first, cached: true });
  }, 30_000);

  it("does not reuse across a commit", async () => {
    const repo = await makeRepo();
    const project = updateProject(createProject({ name: `Cache-${uid()}` }).id, {
      repo_path: repo,
      branch: "main",
      test_command: "git rev-parse HEAD",
    })!;

    const before = await runTestsIn(project, repo);
    await commitFile(repo, "moved.txt", "x\n", "move the tree");
    const after = await runTestsIn(project, repo);

    expect(after.output.trim()).not.toBe(before.output.trim());
  }, 30_000);
});

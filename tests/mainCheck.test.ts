import { beforeEach, describe, expect, it } from "vitest";
import { runTestsIn, clearTestCache } from "@/lib/gates";
import { scheduleMainCheck, MAIN_FIX_PREFIX } from "@/lib/mainCheck";
import { recentTraces } from "@/lib/trace";
import { createProject, updateProject, listFeatures, listTasks } from "@/lib/store";
import { commitFile, makeRepo, uid } from "./helpers";

async function project(testCommand: string) {
  const repo = await makeRepo();
  return updateProject(createProject({ name: `MC-${uid()}` }).id, { repo_path: repo, branch: "main", test_command: testCommand })!;
}

// The check runs in the background; wait for its verdict line on the timeline.
async function verdict(projectId: string, nth = 1): Promise<string> {
  for (let i = 0; i < 300; i++) {
    const lines = recentTraces().filter((l) => /^MAIN-CHECK-(GREEN|RED|TIMEOUT|ERROR)/.test(l.msg) && l.msg.includes(projectId));
    if (lines.length >= nth) return lines[nth - 1].msg;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no main-check verdict");
}

beforeEach(() => clearTestCache());

describe("test scope", () => {
  it("tells the command which run it is, and never answers one scope with another's result", async () => {
    const p = await project(`test "$ORCH_TEST_SCOPE" = main`);
    expect((await runTestsIn(p, p.repo_path, `main:${p.id}`)).ok).toBe(true);
    const asFeature = await runTestsIn(p, p.repo_path, `feature:${p.id}`);
    expect(asFeature.cached).toBeFalsy();
    expect(asFeature.ok).toBe(false);
  }, 30_000);
});

describe("the full suite on main after a ship", () => {
  it("stays quiet when main is green", async () => {
    const p = await project("exit 0");
    scheduleMainCheck(p, "Tide tables");
    expect(await verdict(p.id)).toMatch(/^MAIN-CHECK-GREEN/);
    expect(listFeatures(p.id)).toHaveLength(0);
  }, 30_000);

  // A suite cut off by the clock has not failed a test. Its output carries the
  // runner's own "killed" line, which is all the check goes by.
  it("files nothing when the run was killed at the time limit", async () => {
    const p = await project(`echo "[gate] the test command exceeded 5s and was killed"; exit 1`);
    scheduleMainCheck(p, "Tide tables");
    expect(await verdict(p.id)).toMatch(/^MAIN-CHECK-TIMEOUT/);
    expect(listFeatures(p.id)).toHaveLength(0);
  }, 30_000);

  it("files one fix feature naming what shipped, and no second while it is open", async () => {
    const p = await project("sh ./check.sh");
    await commitFile(p.repo_path, "check.sh", `echo "12 tests, 2 failing"; exit 1\n`, "a red suite");
    scheduleMainCheck(p, "Tide tables");
    expect(await verdict(p.id)).toMatch(/^MAIN-CHECK-RED.*"Tide tables"/);

    const fixes = listFeatures(p.id).filter((f) => f.name.startsWith(MAIN_FIX_PREFIX));
    expect(fixes).toHaveLength(1);
    expect(fixes[0].name).toContain("Tide tables");
    expect(fixes[0].context).toContain("ORCH_TEST_SCOPE=main");
    const [task] = listTasks(p.id).filter((t) => t.feature_id === fixes[0].id);
    expect(task.title).toContain("2 of 12 tests failing");
    expect(task.priority).toBe("hi");

    scheduleMainCheck(p, "Depth map export");
    expect(await verdict(p.id, 2)).toMatch(/fix already open/);
    expect(listFeatures(p.id).filter((f) => f.name.startsWith(MAIN_FIX_PREFIX))).toHaveLength(1);
  }, 30_000);
});

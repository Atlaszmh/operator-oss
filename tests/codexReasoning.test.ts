import { describe, it, expect } from "vitest";
import { EFFORT, runControls } from "@/lib/agents/codex/driver";
import { parseCodexSandbox } from "@/lib/config";
import { CODEX_CAPABILITIES } from "@/lib/agents/codex/capabilities";

// Pins the reasoning-preset → model_reasoning_effort mapping. Every current
// codex model supports exactly low|medium|high|xhigh; "minimal" still exists
// in the SDK's ModelReasoningEffort type but the API rejects the whole turn
// with a 400 (verified live on codex-cli 0.142.5), so it must never be sent.
describe("codex reasoning-effort mapping", () => {
  it("only sends levels every codex model supports (never 'minimal')", () => {
    const supported = new Set(["low", "medium", "high", "xhigh"]);
    for (const [preset, effort] of Object.entries(EFFORT)) {
      expect(supported.has(effort), `${preset} → ${effort}`).toBe(true);
    }
  });

  it("maps the shared presets onto the full codex scale, medium included", () => {
    expect(EFFORT).toEqual({ off: "low", think: "medium", think_hard: "high", ultrathink: "xhigh" });
  });

  it("declares a mapping for every reasoning option the picker offers", () => {
    for (const opt of CODEX_CAPABILITIES.reasoningOptions) {
      expect(EFFORT[opt.value], opt.value).toBeDefined();
    }
  });
});

// Codex's own sandbox confines a task's commands to its worktree. It is the
// default; an instance whose container is the real boundary (and whose
// hardening stops that sandbox from starting at all) turns it off by env.
describe("codex run controls", () => {
  it("keeps commands in codex's workspace sandbox unless the instance says otherwise", () => {
    expect(runControls(null)).toEqual({ sandboxMode: "workspace-write", approvalPolicy: "never", networkAccessEnabled: true });
    expect(runControls("bypassPermissions", "danger-full-access")).toEqual({
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      networkAccessEnabled: true,
    });
  });

  it("plan mode asks for read-only whatever the instance's sandbox", () => {
    expect(runControls("plan", "danger-full-access")).toEqual({ sandboxMode: "read-only", approvalPolicy: "never", networkAccessEnabled: false });
  });

  it("reads CODEX_SANDBOX strictly: only the one named value turns the sandbox off", () => {
    for (const v of [undefined, "", "off", "none", "DANGER-FULL-ACCESS", "full"]) expect(parseCodexSandbox(v), String(v)).toBe("workspace-write");
    expect(parseCodexSandbox("danger-full-access")).toBe("danger-full-access");
  });
});

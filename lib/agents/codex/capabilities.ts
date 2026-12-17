// Codex's capability descriptor — what the agent can do, as data (rendered
// into the UI's pickers via GET /api/agents). Split out of driver.ts so it can
// be read without importing @openai/codex-sdk (an async external under
// Turbopack — see lib/agents/capabilities.ts). Null model = inherit codex's
// built-in default (see DEFAULT_CODEX_MODEL in ./pricing).

import type { AgentCapabilities } from "../types";
import { codexApiKey } from "./auth";

// The catalog's `context_window` per preset: the Sol and Terra lines run a
// 500k window, the rest 272k. This descriptor is what drives the context gauge.
const CTX = 272_000;
const CTX_LONG = 500_000;

export const CODEX_CAPABILITIES: AgentCapabilities = {
  // Mirrors the codex CLI's own model catalog (`codex debug models`, what its
  // `/model` menu lists) as a ChatGPT login sees it, NOT a hand-picked subset:
  // values are the presets' `slug`s, taking those with `visibility: "list"` and
  // no `upgrade` target. Labels are its `display_name`s, subs its descriptions.
  // "Latest" is each line's newest model, in the catalog's `priority` order;
  // "Previous versions" are the ones its descriptions call previous-generation
  // or legacy — still selectable, and worth offering for the same reason Claude
  // pins older versions, but not what a new task should default to. Groups must
  // stay contiguous: the picker opens a new section whenever `group` changes
  // (SessionView.tsx).
  //
  // This list goes stale ON ITS OWN: the catalog is served to the CLI per
  // account, and the image installs the newest CLI on every build, so the
  // models can change with no commit here (the 5.x list this replaced named
  // models the CLI had stopped accepting). Re-check it — and ./pricing.ts —
  // against `codex debug models` whenever a codex task fails on its model.
  // ponytail: a hand-kept copy. If it drifts again, read `codex debug models`
  // at GET /api/agents and keep only the tiers (below) by hand.
  //
  // `tier` marks a delegation target for suggest_task (buildDelegationGuidance
  // in lib/agents/shared.ts), on the CURRENT family only — a pinned previous
  // version is something a human chooses, never something a planner is offered,
  // exactly as Claude leaves its own pinned entries untiered. No "standard"
  // entry: the sparse-tier fold sends ordinary feature work up to the lowest
  // present tier above it, which is 6.2 Sol — the "go-to model for coding and
  // everyday work", precisely that work. So 6.3 Astra keeps the cases that
  // actually need frontier reasoning rather than collecting every routine task
  // by default. Terra is a specialist (visual understanding, computer use), not
  // a rung on that ladder, so it stays picker-only.
  models: [
    { value: "gpt-6.3-astra", label: "GPT-6.3-Astra", sub: "most capable and intuitive model", contextWindow: CTX, group: "Latest", tier: "max" },
    { value: "gpt-6.2-sol", label: "GPT-6.2-Sol", sub: "fast, go-to model for coding and everyday work", contextWindow: CTX_LONG, group: "Latest", tier: "heavy" },
    { value: "gpt-6.1-terra", label: "GPT-6.1 Terra", sub: "efficient; excels at visual understanding and computer use", contextWindow: CTX_LONG, group: "Latest" },
    { value: "gpt-6-luna", label: "GPT-6-Luna", sub: "fast and affordable model for easier tasks", contextWindow: CTX, group: "Latest", tier: "light" },
    { value: "gpt-6.2-astra", label: "GPT-6.2-Astra", sub: "previous generation, for complex coding and professional work", contextWindow: CTX, group: "Previous versions" },
    { value: "gpt-6.1-sol", label: "GPT-6.1-Sol", sub: "previous generation, for coding and everyday work", contextWindow: CTX_LONG, group: "Previous versions" },
    { value: "gpt-6-astra", label: "GPT-6-Astra", sub: "previous generation, for complex coding and professional work", contextWindow: CTX, group: "Previous versions" },
    { value: "gpt-6-sol", label: "GPT-6-Sol", sub: "legacy model for coding and everyday work", contextWindow: CTX, group: "Previous versions" },
    { value: "gpt-5.6-luna", label: "GPT-5.6-Luna", sub: "legacy fast model for simpler tasks", contextWindow: CTX, group: "Previous versions" },
  ],
  // Off/Think/Think hard/Ultrathink → codex's model_reasoning_effort scale
  // (low/medium/high/xhigh — see EFFORT in ./driver.ts; every model above takes
  // all four, and most also take a "max" the presets don't reach for). Codex
  // can't disable reasoning ("minimal" 400s the turn), so "Off" is its floor,
  // "low"; the subs name the actual effort each preset sends so the picker
  // stays honest. A task with no preset inherits the model's own default,
  // which is "low" on most of the 6.x line (it was "medium" on 5.x).
  reasoningOptions: [
    { value: "off", label: "Off", sub: "low effort — codex's minimum" },
    { value: "think", label: "Think", sub: "medium effort" },
    { value: "think_hard", label: "Think hard", sub: "high effort" },
    { value: "ultrathink", label: "Ultrathink", sub: "extra-high effort" },
  ],
  // Only the modes with a real codex analog are declared. bypassPermissions maps
  // to approvals-never (auto-run) in the instance's sandbox (CODEX_SANDBOX —
  // codex's workspace sandbox, or none where the container is the boundary);
  // plan maps to a read-only sandbox. acceptEdits has no distinct codex analog (writes already auto-apply)
  // and on-request approvals can't be answered non-interactively, so neither is
  // offered — both fall back to bypassPermissions.
  permissionModes: [
    { value: "bypassPermissions", label: "Auto-run", sub: "edits and runs commands, no approvals (default)" },
    { value: "plan", label: "Plan mode", sub: "read-only, propose without editing" },
  ],
  // Interactive asks arrive via the MCP bridge's ask_user tool (the card UI and
  // /answer route are shared with Claude's AskUserQuestion flow).
  supportsAsks: true,
  // The orchestrator's suggest_task / expose_service tools reach Codex through
  // the portable stdio MCP bridge (scripts/orch-mcp.mjs), registered per turn
  // by the driver — the same tools the Claude driver mounts in-process.
  supportsMcpTools: true,
  // ChatGPT-plan auth reports tokens only — no billed dollar figure — so the
  // cost the driver emits is an estimate (tokens × published API prices for
  // the resolved model). The descriptor stays honest: reportsCostUsd=false,
  // and costIsEstimated=true has the UI show the figure with an ~.
  reportsCostUsd: false,
  costIsEstimated: true,
  supportsResume: true,
  apiKeyHint: codexApiKey.hint,
  loginStyle: "device_code",
};

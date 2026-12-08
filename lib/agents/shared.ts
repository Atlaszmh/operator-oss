// Agent-agnostic building blocks shared by every driver: the project-context
// prompt, the conflict-resolution prompt, and the normalizers that turn a raw
// tool call/result into the UI's title/detail/peek shape. Nothing in here
// knows which agent is running — drivers reuse these to emit the normalized
// StreamEvent contract (see lib/agents/types.ts).

import type { Project, Task, AskQuestion, AskAnswers, ToolPeek, DiffLine } from "../types";
import type { AgentCapabilities, AgentModelOption, ModelTier } from "./types";
import { getCapabilities } from "./capabilities";
import { listSummaries, getFeature, listFeatures, taskBaseBranch } from "../store";

// ---------- suggest_task delegation guidance ----------
//
// Which model a PROPOSED task should run on. Both the menu and the rubric are
// generated from the agent's capability descriptor (models[].tier) instead of
// written as prose naming models: prose would go on recommending a model after
// it left the picker, and would do so silently.
//
// getCapabilities comes from ./capabilities, never ./registry — see the header
// of that file for why, and tests/importGraph.test.ts for the enforcement.

const TIER_ORDER: ModelTier[] = ["light", "standard", "heavy", "max"];

const TIER_WORK: Record<ModelTier, string> = {
  light: "mechanical, well-scoped edits; docs; renames; test scaffolding; anything with a clear recipe",
  standard: "ordinary feature work in a familiar codebase; straightforward bugfixes",
  heavy: "multi-file refactors, tricky debugging, design and architecture calls, security-sensitive work",
  max: "whole-codebase reasoning, novel architecture, or work that needs the largest context window",
};

/**
 * The model/reasoning paragraph appended to the suggest_task instructions, or
 * "" when the agent declares no tiered models — in which case the tool reads
 * exactly as it did before this feature.
 *
 * Sparse tiers fold rather than leaving a gap: each tier's work description
 * attaches to the lowest PRESENT tier at or above it, and anything above the
 * highest present tier attaches to that highest tier. Codex ships two models
 * and still gives all four categories of work somewhere to go.
 */
export function buildDelegationGuidance(caps: AgentCapabilities): string {
  const tiered = new Map<ModelTier, AgentModelOption>();
  for (const m of caps.models) if (m.tier && !tiered.has(m.tier)) tiered.set(m.tier, m);
  if (tiered.size === 0) return "";

  const work = new Map<string, string[]>();
  const attach = (value: string, descriptions: string[]) => work.set(value, [...(work.get(value) ?? []), ...descriptions]);
  let pending: string[] = [];
  for (const tier of TIER_ORDER) {
    pending.push(TIER_WORK[tier]);
    const m = tiered.get(tier);
    if (!m) continue;
    attach(m.value, pending);
    pending = [];
  }
  if (pending.length) {
    const top = [...TIER_ORDER].reverse().find((t) => tiered.has(t))!;
    attach(tiered.get(top)!.value, pending);
  }

  const lines = [
    `\nWhen you suggest a task, also choose the model it should run on and pass it as \`model\`, ` +
      `so routine work doesn't run on an expensive model and hard work doesn't fail on a cheap one. ` +
      `Default to the cheapest one that fits: a task whose brief names its files and its acceptance test is ` +
      `standard work, and that covers most tasks. Choose a heavier model only for judgement the brief can't ` +
      `supply, and when a cheaper model might struggle, write a tighter brief rather than a pricier model. ` +
      `The options for this project, cheapest first:`,
  ];
  for (const tier of TIER_ORDER) {
    const m = tiered.get(tier);
    if (m) lines.push(`- \`${m.value}\` (${m.label} — ${m.sub}): ${work.get(m.value)!.join("; ")}`);
  }

  // reasoningOptions runs lowest → highest intensity in every descriptor. The
  // first/last picks below depend on that ordering and nothing in the type
  // enforces it, so a new driver that lists them out of order breaks this line.
  const presets = caps.reasoningOptions;
  if (presets.length > 1) {
    const lo = presets[0].value;
    const hi = presets[presets.length - 1].value;
    lines.push(
      `\nYou may also pass \`reasoning\`, one of: ${presets.map((r) => `\`${r.value}\``).join(", ")}. ` +
        `Use \`${lo}\` for mechanical work, and reserve \`${hi}\` for the single hardest task in the plan.`
    );
  }
  lines.push(`Omit either parameter to inherit the project's default.`);
  return lines.join("\n");
}

/**
 * Build the context string that is prepended to every task's session via the
 * agent's system prompt. This is the "write project context once" feature:
 * project description + conventions + the task framing + any prior-session
 * summaries from earlier generations of this task.
 */
export function buildProjectContext(project: Project, task: Task): string {
  const summaries = listSummaries(task.id);
  const ctx = project.context || [project.building, project.conventions].filter(Boolean).join("\n");
  const lines: string[] = [];
  lines.push(`You are working inside the project "${project.name}".`);
  if (ctx) lines.push(`\nWhat we're building (project context):\n${ctx}`);
  // The optional middle layer. Only the feature's own `context` is emitted —
  // `description` is a UI label. This block lands in EVERY turn of EVERY member
  // task, so it's the same token economics as project context, one level down.
  const feature = task.feature_id ? getFeature(task.feature_id) : undefined;
  if (feature) {
    lines.push(`\nThis task is part of the feature "${feature.name}".`);
    if (feature.context) lines.push(`Feature context:\n${feature.context}`);
  }
  // The task's EFFECTIVE base — a feature's integration branch when it has one.
  // Reporting project.branch unconditionally (as this did before features) would
  // actively mislead a session working on a feature branch.
  const baseBranch = taskBaseBranch(task, project);
  if (baseBranch) lines.push(`\nGit branch: ${baseBranch}`);
  lines.push(`\n---\nThe current task is: "${task.title}"`);
  if (task.description) lines.push(`Task details: ${task.description}`);

  if (summaries.length > 0) {
    lines.push(`\n--- Carried context from previous sessions of this task ---`);
    for (const s of summaries) {
      lines.push(`\n[Session ${s.generation} summary]\n${s.summary}`);
    }
    lines.push(`\nContinue this task from where the previous session left off.`);
  }

  lines.push(
    `\n---\nYou have an "orchestrator" MCP tool \`suggest_task\` that creates a task in ` +
      `THIS project. New tasks land in the user's "Suggested" tray for them to review and ` +
      `start later as their own Claude session. Use it two ways:\n` +
      `1. On request — when the user asks you to plan, break down, scope, or roadmap work, ` +
      `call \`suggest_task\` once per task you propose (set a sensible priority for each). ` +
      `Create as many as the plan needs.\n` +
      `2. Proactively — if you notice follow-up work that is out of scope for the CURRENT ` +
      `task, don't do it now; propose it with \`suggest_task\` instead.`
  );
  // Group a breakdown instead of scattering it. Existing feature names are
  // listed so a planner extends one rather than inventing a near-duplicate —
  // the same reason the delegation guidance lists real model values.
  const existing = listFeatures(project.id).filter((f) => !f.archived);
  lines.push(
    `\nWhen a breakdown is ONE coherent piece of work rather than unrelated errands, group it: ` +
      `call \`suggest_feature(name, description, context)\` FIRST with the shared spec — the ` +
      `data model, constraints and decisions every task in it needs — then pass that name as ` +
      `\`feature\` on each \`suggest_task\`. Feature context is prepended to every member task's ` +
      `session, so writing it once there beats repeating it in twenty task descriptions. Keep it ` +
      `spec-sized: it's re-sent on every turn of every task in the feature.` +
      `\nAutopilot runs a feature's tasks in parallel wherever their dependencies allow, so set \`blocked_by\` ` +
      `only when a task needs another's output, not to preserve plan order. Put tasks that edit the same files ` +
      `in one chain, so they don't conflict. Fold "run the suite and confirm" steps into the task that makes ` +
      `the change rather than filing them as their own task.` +
      (existing.length
        ? `\nFeatures that already exist in this project (reuse a name to file work into it, ` +
          `and calling \`suggest_feature\` with an existing name UPDATES it rather than duplicating): ` +
          existing.map((f) => `"${f.name}"`).join(", ") + `.`
        : ``)
  );
  // Model/reasoning routing for the tasks it proposes. Built from the agent the
  // SUGGESTED task will run under — suggest_task sets no agent, so createTask
  // falls back to projects.default_agent (lib/store.ts) — NOT from the planner's
  // own task.agent, which would offer Claude values to a plan destined for Codex.
  const delegation = buildDelegationGuidance(getCapabilities(project.default_agent));
  if (delegation) lines.push(delegation);
  lines.push(
    `\nYou also have an \`expose_service\` MCP tool. When you start a long-running server ` +
      `(dev server, API, preview, Storybook, etc.) and it's listening, call ` +
      `\`expose_service(name, port)\` to register it — it appears in the project's Services ` +
      `panel and the tool RETURNS the URL the user can open (on a hosted instance that is a ` +
      `real public hostname like <name>--<instance-host>; reply with that exact URL so ` +
      `the user can verify your work live). Names are slugified to lowercase [a-z0-9-]. Prefer ` +
      `the PORT environment variable the orchestrator injected ` +
      `(${project.port ? `PORT=${project.port}` : "set per project"}) so the address is stable. ` +
      `Because the URL is proxied under that hostname, allow it in dev-server host checks when ` +
      `you scaffold or configure an app: Vite → \`server.allowedHosts: [process.env.ORCH_PUBLIC_HOST]\` ` +
      `(or \`true\`), Next dev → \`allowedDevOrigins: [process.env.ORCH_PUBLIC_HOST]\` in next.config, ` +
      `CRA/webpack-dev-server is pre-cleared via env. ORCH_PUBLIC_HOST is injected into services ` +
      `the orchestrator starts.`
  );
  lines.push(TEST_LOOP_INSTRUCTION);
  lines.push(NO_CHANGES_INSTRUCTION);
  lines.push(OUTCOME_INSTRUCTION);
  return lines.join("\n");
}

// ---------- how to spend time on tests ----------
//
// Measured on a 700-task project: about half of all agent wall time went on
// running test suites and on waiting for them — suites re-run in full after
// every small edit, long runs backgrounded and then polled with sleep/tail/grep,
// and 21 wait loops that never ended because `pgrep -f` matched the loop's own
// command line. The gate re-runs the project's test command anyway.

export const TEST_LOOP_INSTRUCTION =
  `\n---\nTests: while iterating, run only the tests your change touches; run the full suite once, at the end. ` +
  `If this task is under autopilot, its gate runs the project's test command again before merging, so a ` +
  `repeated full run buys nothing. Run long commands in the foreground with a long timeout rather than ` +
  `backgrounding them and polling. If you must wait on a background process, wait on its PID ` +
  `(\`wait $pid\`, or \`while kill -0 $pid\`) — never on \`pgrep -f\` or \`grep\` for text that also appears in ` +
  `your own command line, which matches itself and never finishes.`;

// ---------- the business-facing outcome line ----------
//
// A task's transcript answers "what did the agent do"; nobody scrolls one to
// answer "what did we get". So every turn asks for one plain-language sentence
// on a marked line, and extractOutcome lifts it off the assistant text into
// tasks.outcome, which the task card and the feature page render.
//
// A marked line rather than an MCP tool ON PURPOSE: a tool would need a
// definition per driver plus a bridge route, and would only ever fire for
// agents that got it. Text works identically for Claude, Codex, and whatever
// driver lands next — the instruction rides the same project context they all
// already receive.

export const OUTCOME_INSTRUCTION =
  `\n---\nWhenever you finish the task — or a self-contained chunk of it — end that message with ` +
  `a single line, on its own, in exactly this form:\n` +
  `OUTCOME: <one sentence>\n` +
  `Write it for someone who will never read the code or this transcript: what the business or the ` +
  `user can now DO that they couldn't before, or what problem stopped happening. No file names, no ` +
  `function names, no framework names, no "refactored"/"implemented"/"added a handler". ` +
  `Bad: "Refactored checkout.ts to use the new PaymentIntent API." ` +
  `Good: "Customers can now pay with Apple Pay, so mobile checkout stops losing card-less buyers." ` +
  `Restate it each time you finish more work — the latest line replaces the previous one.`;

// Tolerant of the markdown agents reach for unprompted (**Outcome:**, ## Outcome,
// "> OUTCOME:"). The `m` flag anchors per line so the marker is never matched
// mid-sentence, and the LAST match in the message wins — a message that walks
// through the work before reporting ends on the real line.
const OUTCOME_RE = /^[ \t>#*_-]*outcome[ \t*_]*:[ \t]*(\S.*?)[ \t]*$/gim;

// Long enough for a real sentence, short enough that a runaway paragraph can't
// bloat the task row or the card that renders it.
const OUTCOME_MAX = 300;

/**
 * Pull the business-facing outcome line out of one assistant message.
 * Returns "" when the message doesn't report one (most messages don't).
 */
export function extractOutcome(text: string): string {
  let found = "";
  for (const m of text.matchAll(OUTCOME_RE)) found = m[1];
  // Strip the markdown the sentence itself may be wrapped in (**…**, `…`).
  found = found.replace(/^[*_`]+|[*_`]+$/g, "").trim();
  return found.length > OUTCOME_MAX ? found.slice(0, OUTCOME_MAX - 1).trimEnd() + "…" : found;
}

// ---------- the "nothing to change" claim ----------
//
// The gate treats an empty diff as an interrupted turn and sends it back
// (lib/gates.ts). That is right for a killed process and wrong for a task whose
// whole job was to check something — a validation step that came back clean, a
// fix that already landed via another task. Before this marker those looped
// three times on "no changes at all" and blocked: 12 of the 14 autopilot blocks
// in one 700-task project, and most of the user's manual "just close it" nudges.
// The claim is explicit and goes to the reviewer, so it can't become the silent
// no-op merge the empty-diff rule exists to prevent.

export const NO_CHANGES_INSTRUCTION =
  `\nIf you finish and the task genuinely needs no file changes — a verification whose checks came back ` +
  `clean, work that is already on the branch — explain why, then add a line on its own in exactly this form:\n` +
  `NO CHANGES NEEDED: <one sentence saying why>\n` +
  `Without that line, autopilot treats an empty diff as an interrupted turn and sends the task back.`;

const NO_CHANGES_RE = /^[ \t>#*_-]*no changes needed[ \t*_]*:[ \t]*(\S.*?)[ \t]*$/gim;

/** The last "NO CHANGES NEEDED: …" reason in one message, or "". */
export function extractNoChangesClaim(text: string): string {
  let found = "";
  for (const m of text.matchAll(NO_CHANGES_RE)) found = m[1];
  return found.replace(/^[*_`]+|[*_`]+$/g, "").trim().slice(0, OUTCOME_MAX);
}

/**
 * Prompt for an AI conflict-resolution turn. The task's base branch has been
 * trial-merged into its work branch (in the isolated worktree), leaving conflict
 * markers in the listed files. The agent resolves them in place. Completion
 * (commit + land into base) is handled by the app on the user's Accept, so we
 * tell it not to commit — though the flow is robust if it does anyway.
 */
export function buildConflictPrompt(baseBranch: string, conflicts: string[]): string {
  const files = conflicts.map((f) => `  - ${f}`).join("\n");
  return [
    `I merged \`${baseBranch}\` into this branch and hit merge conflicts. Please resolve every conflict.`,
    ``,
    `Conflicted files:`,
    files,
    ``,
    `For each file, remove all conflict markers (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`) and produce a`,
    `correct merged result that preserves the intent of BOTH sides — don't blindly pick one side.`,
    `Read the surrounding code and, where the two changes are independent, keep both. Run \`git diff\``,
    `or inspect the files as needed to understand each side.`,
    ``,
    `Do NOT run \`git commit\`, \`git merge --continue\`, or \`git add\` — just edit the files to a clean,`,
    `marker-free state. I'll review your resolution and land the merge myself.`,
  ].join("\n");
}

/**
 * The brief for a feature-conflict RESOLUTION TASK (lib/featureSync.ts).
 *
 * Different job from buildConflictPrompt above: that one is sent mid-session to
 * a task whose merge just failed, so "this branch" already exists and the agent
 * owns its state. This one is the OPENING brief of a task created for the
 * purpose — its worktree is cut fresh from the feature branch, no merge has
 * been attempted in it, so the agent must run the merge itself before there is
 * anything to resolve. Same no-commit rule, same reason: the merge lands
 * through review + the normal merge path, not from inside the session.
 */
/**
 * The mirror of the above, one level down: a member task's own branch cannot be
 * landed into its base, and the task's agent already failed to reconcile it
 * from its own worktree. This brief belongs to a FRESH task whose worktree is
 * cut from the BASE, so the merge runs in the direction the landing actually
 * needs — base ← work — with a clean context that isn't carrying whatever the
 * original session got tangled in.
 */
export function buildTaskLandConflictPrompt(workBranch: string, baseBranch: string, conflicts: string[]): string {
  const files = conflicts.map((f) => `  - ${f}`).join("\n");
  return [
    `\`${workBranch}\` holds finished work that cannot be merged into \`${baseBranch}\` — the merge conflicts, and`,
    `the session that wrote it could not reconcile it. Your worktree is cut from \`${baseBranch}\`, so resolving`,
    `the merge here is what lands that work.`,
    ``,
    `1. Run \`git merge ${workBranch}\`. It will stop on conflicts in:`,
    files,
    `2. Resolve every conflict: remove all markers (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`) and produce a correct`,
    `   merged result that preserves the intent of BOTH sides — the work on \`${workBranch}\` is finished and`,
    `   reviewed, so do not drop it, and do not discard what is already on \`${baseBranch}\` either. Read the`,
    `   surrounding code; where the two changes are independent, keep both.`,
    `3. Do NOT run \`git commit\` or \`git merge --continue\` — leave the files clean and marker-free. The merge`,
    `   is reviewed and landed through the normal merge flow, not from this session.`,
  ].join("\n");
}

export function buildFeatureConflictTaskPrompt(featureBranch: string, baseBranch: string, conflicts: string[]): string {
  const files = conflicts.map((f) => `  - ${f}`).join("\n");
  return [
    `\`${baseBranch}\` has moved and merging it into this feature's integration branch (\`${featureBranch}\`) hits`,
    `conflicts. Your worktree is cut from \`${featureBranch}\`, so reconciling it here reconciles the feature.`,
    ``,
    `1. Run \`git merge ${baseBranch}\`. It will stop on conflicts in:`,
    files,
    `2. Resolve every conflict: remove all markers (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`) and produce a correct`,
    `   merged result that preserves the intent of BOTH sides — don't blindly pick one. Read the surrounding`,
    `   code; where the two changes are independent, keep both.`,
    `3. Do NOT run \`git commit\` or \`git merge --continue\` — leave the files clean and marker-free. The`,
    `   merge is reviewed and landed through the normal merge flow, not from this session.`,
  ].join("\n");
}

// ---------- the autopilot review gate (lib/gates.ts) ----------
//
// Marker and parser live together here for the same reason OUTCOME_INSTRUCTION
// and extractOutcome do: a marker whose parser sits in another file drifts the
// first time either one is edited, and the failure is silent.

export const REVIEW_INSTRUCTION =
  `End your reply with a line of exactly "VERDICT: PASS" or "VERDICT: FAIL", and nothing else on that line. ` +
  `PASS means this change is safe to merge with no human looking at it. FAIL means a human or another turn ` +
  `must act first. Put your reasoning ABOVE that line; on a FAIL, state precisely what must change, written ` +
  `as instructions to the engineer who will fix it — they will receive your words verbatim and nothing else.`;

// Tolerant of the markdown a model reaches for unprompted (**VERDICT:** PASS,
// "> VERDICT: FAIL"), anchored per line so it can't match mid-sentence. FIRST
// match wins, unlike extractOutcome's last-wins: a reviewer that mentions the
// word once and then trails off must not have a later stray line overrule it.
const VERDICT_RE = /^[ \t>#*_-]*verdict[ \t*_]*:[ \t]*\**(pass|fail)\b/im;

/**
 * Read a reviewer's verdict out of its reply.
 *
 * **Fails closed.** A reply with no parseable marker — truncated, refused,
 * rambled past its instructions — is a FAIL, because the alternative is that a
 * malformed review silently merges code into a branch nobody is going to read.
 *
 * `notes` is everything above the marker; on a failure that text becomes the
 * next turn's instructions, so it is returned verbatim rather than summarized.
 */
export function parseVerdict(text: string): { ok: boolean; notes: string } {
  const m = VERDICT_RE.exec(text);
  const notes = (m ? text.slice(0, m.index) : text).trim();
  if (!m) return { ok: false, notes: notes || "The reviewer returned no verdict." };
  return { ok: m[1].toLowerCase() === "pass", notes };
}

/**
 * The reviewer's prompt. It sees the task's own brief, the feature spec that
 * brief was cut from, then the diff — in that order on purpose, so "did this
 * build the right thing" is answerable before "is the code any good".
 */
export function buildReviewPrompt(input: {
  taskTitle: string;
  taskDescription: string;
  featureContext: string;
  projectContext: string;
  diff: string;
  testOutput: string;
  /** The engineer's NO CHANGES NEEDED reason, when the diff is empty on purpose. */
  noChangesClaim?: string;
}): string {
  const emptyDiff = input.noChangesClaim
    ? `(empty diff — the engineer made no file changes and says: "${input.noChangesClaim}". ` +
      `PASS only if the task as written above genuinely calls for no file changes and you can confirm the ` +
      `claim by reading the repo. FAIL if the brief asks for any edit, ` +
      `file, record or commit, however small — and say which.)`
    : `(empty diff — nothing was changed, which is a FAIL unless the task was purely investigative)`;
  return [
    `You are reviewing one engineer's completed task before it is merged WITHOUT any human review.`,
    `You are the last line of defence, so be exacting — but be exacting about the right things.`,
    ``,
    `FAIL if the change: is incomplete; does something other than what the task asked; breaks an existing`,
    `contract or caller; leaves debug output, placeholder text, commented-out code, or a stubbed function`,
    `behind; or contains a bug you can point at. Also FAIL if it quietly widened its own scope — work`,
    `nobody asked for is as unmergeable as work left undone.`,
    ``,
    `PASS if it does what was asked and is safe to land. Do NOT fail it over style, naming, or how you`,
    `would have written it. You may read any file in the working directory to check a claim.`,
    `You cannot run commands: the gate already ran the test command (TEST RUN below). The repo's`,
    `CLAUDE.md is not preloaded — read the parts of it the diff touches if a convention matters.`,
    ``,
    `=== PROJECT CONTEXT ===\n${input.projectContext || "(none)"}`,
    ``,
    `=== FEATURE SPEC (what the whole feature is for) ===\n${input.featureContext || "(none)"}`,
    ``,
    `=== THIS TASK ===\n${input.taskTitle}\n${input.taskDescription || "(no description)"}`,
    ``,
    `=== TEST RUN ===\n${input.testOutput || "(no test command configured)"}`,
    ``,
    `=== DIFF ===\n${input.diff || emptyDiff}`,
    ``,
    REVIEW_INSTRUCTION,
  ].join("\n");
}

export function clip(s: unknown, n = 4000): string {
  const str = typeof s === "string" ? s : JSON.stringify(s, null, 2);
  return str.length > n ? str.slice(0, n) + `\n… (${str.length - n} more chars)` : str;
}

// How a tool's eventual result should be summarized into a peek. The result
// content only arrives later (a separate tool_result event), so describeToolUse
// records the *kind* and summarizeResult turns the raw output into the peek.
export type ResultKind = "read" | "output" | "grep" | "glob";

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Line diff for an Edit's old/new strings. Not full LCS: edits are localized,
// so trimming the common prefix/suffix and keeping a few unchanged lines of
// context on each side reads like a real diff hunk without the machinery.
const DIFF_CTX = 3;
export function diffLines(oldS: string, newS: string): DiffLine[] {
  const a = oldS ? oldS.split("\n") : [];
  const b = newS ? newS.split("\n") : [];
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return [
    ...a.slice(Math.max(0, pre - DIFF_CTX), pre).map((text) => ({ sign: " " as const, text })),
    ...a.slice(pre, a.length - suf).map((text) => ({ sign: "-" as const, text })),
    ...b.slice(pre, b.length - suf).map((text) => ({ sign: "+" as const, text })),
    ...a.slice(a.length - suf, a.length - suf + DIFF_CTX).map((text) => ({ sign: " " as const, text })),
  ];
}

// Cap the stored full diff so a giant Edit doesn't bloat the DB row / SSE event.
const DIFF_MAX = 400;
function capDiff(diff: DiffLine[]): DiffLine[] {
  return diff.length <= DIFF_MAX ? diff : [...diff.slice(0, DIFF_MAX), { sign: " ", text: `… (${diff.length - DIFF_MAX} more lines)` }];
}

// The always-visible peek: exact +/− counts over a capped slice of the hunk.
function diffPeek(diff: DiffLine[], label?: string): ToolPeek {
  const added = diff.filter((l) => l.sign === "+").length;
  const removed = diff.filter((l) => l.sign === "-").length;
  const MAX = 14;
  return { kind: "diff", added, removed, label, lines: diff.slice(0, MAX), truncated: Math.max(0, diff.length - MAX) };
}

// Turn a tool's raw (pre-clip) result into its peek, by kind.
export function summarizeResult(kind: ResultKind, raw: string): ToolPeek {
  const lines = raw ? raw.split("\n") : [];
  const hits = lines.filter((l) => l.trim()).length;
  switch (kind) {
    case "read":
      return { kind: "count", text: `Read ${plural(lines.length, "line")}` };
    case "grep":
      return { kind: "count", text: `Found ${plural(hits, "match")}` };
    case "glob":
      return { kind: "count", text: `Found ${plural(hits, "file")}` };
    case "output": {
      if (!raw.trim()) return { kind: "count", text: "No output" };
      const MAX = 6;
      return { kind: "lines", lines: lines.slice(0, MAX), truncated: Math.max(0, lines.length - MAX) };
    }
  }
}

// Returns a one-line title, an expandable detail of the tool input, an optional
// always-visible peek, and (for result-derived peeks) the kind to summarize the
// eventual output with. Mirrors what Claude Code reveals per tool; the names
// are the common coding-agent tool vocabulary, and the default arm renders any
// unknown tool generically — so other drivers can reuse this as-is.
export function describeToolUse(
  name: string,
  input: Record<string, unknown>
): { title: string; detail: string; file?: string; peek?: ToolPeek; diff?: DiffLine[]; resultKind?: ResultKind } {
  const file = (input?.file_path || input?.path || input?.notebook_path) as string | undefined;
  const base = file ? file.split("/").slice(-1)[0] : undefined;
  switch (name) {
    case "Write": {
      const content = typeof input?.content === "string" ? input.content : "";
      const diff = diffLines("", content);
      return {
        title: `✎ Write ${base ?? "file"}`,
        detail: file ?? "",
        file,
        diff: capDiff(diff),
        peek: diffPeek(diff, `Wrote ${plural(diff.length, "line")}${base ? ` to ${base}` : ""}`),
      };
    }
    case "Edit":
    case "NotebookEdit": {
      const diff = diffLines(
        typeof input?.old_string === "string" ? input.old_string : "",
        typeof input?.new_string === "string" ? input.new_string : ""
      );
      return { title: `✎ Edit ${base ?? "file"}`, detail: file ?? "", file, diff: capDiff(diff), peek: diffPeek(diff) };
    }
    case "Read":
      return { title: `📖 Read ${base ?? "file"}`, detail: file ?? "", file, resultKind: "read" };
    case "Bash":
      return { title: `❯ ${String(input?.command ?? "").split("\n")[0].slice(0, 70)}`, detail: clip(input?.command), resultKind: "output" };
    case "Grep":
      return { title: `🔎 Grep ${String(input?.pattern ?? "")}`, detail: clip(input), resultKind: "grep" };
    case "Glob":
      return { title: `🔎 Glob ${String(input?.pattern ?? "")}`, detail: String(input?.pattern ?? ""), resultKind: "glob" };
    case "TodoWrite": {
      const todos = Array.isArray(input?.todos) ? (input.todos as Record<string, unknown>[]) : [];
      const items = todos.map((t) => ({ text: String(t?.content ?? t?.text ?? ""), status: String(t?.status ?? "pending") }));
      return { title: `☑ Updated todos`, detail: clip(input?.todos), peek: { kind: "todos", items } };
    }
    case "Task":
    case "Agent": // the same tool under its newer name
      return { title: `🤖 Subagent: ${String(input?.description ?? "task")}`, detail: clip(input?.prompt) };
    default:
      if (name.includes("suggest_task")) return { title: `✦ Suggested a task`, detail: clip(input) };
      if (name.includes("expose_service")) return { title: `🔌 Exposed ${String(input?.name ?? "service")} :${String(input?.port ?? "")}`, detail: clip(input) };
      return { title: `⚙ ${name}`, detail: clip(input) };
  }
}

// Format the user's ask answers into the text fed back to the agent as the
// tool result (for Claude, delivered via the PreToolUse hook's deny reason).
export function formatAnswers(questions: AskQuestion[], answers: AskAnswers): string {
  const lines = questions.map((q, i) => {
    const picked = (answers[i] ?? []).filter((s) => s && s.trim());
    return `- ${q.header || q.question}: ${picked.length ? picked.join(", ") : "(no selection)"}`;
  });
  return `The user answered your question${questions.length > 1 ? "s" : ""}:\n${lines.join("\n")}\n\nProceed based on these choices.`;
}

// Minimal push/pull async queue. A driver's native message pump and any
// interactive hooks (asks) both push events; runTurn yields them in order
// until the queue closes. A queue is needed because hooks fire *inside* the
// native iteration (they park awaiting the user), so they can't yield from
// runTurn directly — they push here.
export function makeQueue<T>() {
  const items: T[] = [];
  let waiting: ((r: IteratorResult<T>) => void) | null = null;
  let closed = false;
  return {
    push(item: T) {
      if (closed) return;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w({ value: item, done: false });
      } else items.push(item);
    },
    close() {
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w({ value: undefined as never, done: true });
      }
    },
    async *drain(): AsyncGenerator<T> {
      while (true) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (closed) return;
        const r = await new Promise<IteratorResult<T>>((res) => {
          waiting = res;
        });
        if (r.done) return;
        yield r.value;
      }
    },
  };
}

// Flatten a tool_result's content (string | block list | anything) to text.
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : typeof b === "string" ? b : "")).join("");
  }
  return content == null ? "" : JSON.stringify(content);
}

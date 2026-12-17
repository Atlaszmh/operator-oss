// Estimated dollar cost for Codex turns. ChatGPT-plan auth reports token
// counts only (no dollar figure), so we estimate spend as token counts ×
// OpenAI's published API prices for the resolved model — the same
// "API-equivalent" framing the Insights dashboard already uses. The estimate
// flows into the ordinary usage/cost pipeline (task_usage.cost_usd), and the
// capability descriptor's costIsEstimated flag tells the UI to label it as
// an estimate rather than a billed amount.

import type { TurnUsage } from "../../types";

// Published API prices in USD per 1M tokens (developers.openai.com/api/docs/
// pricing, standard tier). Cached input is the page's own figure per model —
// a 90% discount on the 5.x line, 95% on most of 6.x, so it is listed, never
// derived. Matched by FIRST matching prefix so dated/suffixed model ids
// ("gpt-5.4-mini-…") hit their family row; keep more-specific prefixes above
// shorter ones — "gpt-5.4-mini" MUST sit above "gpt-5.4", and the bare "gpt-5"
// catch-all stays last. Retired models keep their rows: historical turns still
// price against the model they actually ran on, even once the picker stops
// offering it.
// ponytail: the 6.x rows are the short-context rates. The page bills a whole
// request at a higher "long" rate once its input passes 272k tokens, which
// only the 500k-window models (6.2/6.1 Sol, 6.1 Terra) can reach; such a turn
// is under-estimated here. Add a second rate per row if that estimate matters.
const PRICES: { prefix: string; input: number; cachedInput: number; output: number }[] = [
  { prefix: "gpt-6.3-astra", input: 8.0, cachedInput: 0.4, output: 40.0 },
  { prefix: "gpt-6.2-astra", input: 8.0, cachedInput: 0.4, output: 40.0 },
  { prefix: "gpt-6.2-sol", input: 2.0, cachedInput: 0.1, output: 10.0 },
  { prefix: "gpt-6.1-terra", input: 1.0, cachedInput: 0.05, output: 5.0 },
  { prefix: "gpt-6.1-sol", input: 2.0, cachedInput: 0.1, output: 10.0 },
  { prefix: "gpt-6-astra", input: 10.0, cachedInput: 1.0, output: 50.0 },
  { prefix: "gpt-6-sol", input: 2.0, cachedInput: 0.2, output: 10.0 },
  { prefix: "gpt-6-luna", input: 0.1, cachedInput: 0.01, output: 0.5 },
  { prefix: "gpt-5.6-sol", input: 5.0, cachedInput: 0.5, output: 30.0 },
  { prefix: "gpt-5.6-terra", input: 2.0, cachedInput: 0.2, output: 12.0 },
  { prefix: "gpt-5.6-luna", input: 0.2, cachedInput: 0.02, output: 1.2 },
  { prefix: "gpt-5.5", input: 5.0, cachedInput: 0.5, output: 30.0 },
  { prefix: "gpt-5.4-mini", input: 0.75, cachedInput: 0.075, output: 4.5 },
  { prefix: "gpt-5.4", input: 2.5, cachedInput: 0.25, output: 15.0 },
  { prefix: "gpt-5.3-codex", input: 1.75, cachedInput: 0.175, output: 14.0 },
  { prefix: "gpt-5.2", input: 1.75, cachedInput: 0.175, output: 14.0 },
  { prefix: "gpt-5.1-codex-mini", input: 0.25, cachedInput: 0.025, output: 2.0 },
  { prefix: "gpt-5.1-codex-max", input: 1.25, cachedInput: 0.125, output: 10.0 },
  { prefix: "gpt-5.1-codex", input: 1.25, cachedInput: 0.125, output: 10.0 },
  { prefix: "gpt-5.1", input: 1.25, cachedInput: 0.125, output: 10.0 },
  { prefix: "gpt-5-codex", input: 1.25, cachedInput: 0.125, output: 10.0 },
  { prefix: "gpt-5-mini", input: 0.25, cachedInput: 0.025, output: 2.0 },
  { prefix: "gpt-5", input: 1.25, cachedInput: 0.125, output: 10.0 },
];

// The codex CLI's own default model, assumed when a task doesn't pick one
// (tasks.model = null → we omit the model override and the CLI runs its
// default). Used to resolve pricing and the resolved-model badge; bump when
// upstream changes its default. Verify against the CLI rather than guessing:
// the default is the `model:` line a bare `codex exec` prints in its run
// header — equivalently, the catalog's lowest `priority` (read off codex-cli
// 0.178.0 on 2026-12-17).
export const DEFAULT_CODEX_MODEL = "gpt-6.3-astra";

/** The model a codex turn effectively runs: the task's choice, else the CLI default. */
export function resolveCodexModel(taskModel: string | null | undefined): string {
  return taskModel || DEFAULT_CODEX_MODEL;
}

/**
 * Estimate the dollar cost of a turn from its token counts. `input_tokens` is
 * the full prompt (cached tokens included, as the API reports it), so cached
 * reads are re-priced at the cached rate rather than double-counted. Unknown
 * models price at the CLI-default family so the estimate degrades gracefully
 * instead of silently reporting $0.
 */
export function estimateCostUsd(model: string, usage: Pick<TurnUsage, "input_tokens" | "output_tokens" | "cache_read_tokens">): number {
  const p = PRICES.find((r) => model.startsWith(r.prefix)) ?? PRICES.find((r) => DEFAULT_CODEX_MODEL.startsWith(r.prefix))!;
  const cached = Math.min(usage.cache_read_tokens, usage.input_tokens);
  const fresh = usage.input_tokens - cached;
  return (fresh * p.input + cached * p.cachedInput + usage.output_tokens * p.output) / 1_000_000;
}

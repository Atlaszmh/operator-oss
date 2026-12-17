// The model badge exists to answer one question: which model did this turn
// actually run on? Family aliases move — "opus" resolved to claude-opus-4-8
// before it resolved to claude-opus-5 — so a badge that reads just "Opus" is
// worse than no badge. These pin the version (and the 1M variant) surviving.
import { describe, it, expect } from "vitest";
import { modelLabel, contextWindowOf } from "@/app/orchestrator/format";
import { CLAUDE_CAPABILITIES } from "@/lib/agents/claude/capabilities";
import { CODEX_CAPABILITIES } from "@/lib/agents/codex/capabilities";
import { GEMINI_CAPABILITIES } from "@/lib/agents/gemini/capabilities";

const claude = CLAUDE_CAPABILITIES;

describe("modelLabel", () => {
  it("keeps the version, so Opus 5 never reads as bare Opus", () => {
    expect(modelLabel("claude-opus-5", claude)).toBe("Opus 5");
    expect(modelLabel("claude-opus-5-5", claude)).toBe("Opus 5.5");
    expect(modelLabel("claude-fable-5-1", claude)).toBe("Fable 5.1");
    expect(modelLabel("claude-opus-4-8", claude)).toBe("Opus 4.8");
    expect(modelLabel("claude-opus-4-8-20251101", claude)).toBe("Opus 4.8");
    expect(modelLabel("claude-sonnet-5", claude)).toBe("Sonnet 5");
    expect(modelLabel("claude-fable-5", claude)).toBe("Fable 5");
    expect(modelLabel("claude-haiku-4-5", claude)).toBe("Haiku 4.5");
  });

  it("marks the 1M-context variant as a distinct run mode", () => {
    expect(modelLabel("claude-opus-5[1m]", claude)).toBe("Opus 5 (1M)");
    expect(modelLabel("claude-sonnet-4-6[1m]", claude)).toBe("Sonnet 4.6 (1M)");
  });

  it("falls back to capability labels for ids with no version shape", () => {
    expect(modelLabel("gpt-6.3-astra", CODEX_CAPABILITIES)).toBe("GPT-6.3-Astra");
    expect(modelLabel("gpt-6.1-terra", CODEX_CAPABILITIES)).toBe("GPT-6.1 Terra");
    // A dated id still reads as its model.
    expect(modelLabel("gpt-6.2-sol-2026-11-01", CODEX_CAPABILITIES)).toBe("GPT-6.2-Sol");
    // "gpt-x-mini" also contains "gpt-x" — longest-first matching must not let
    // the shorter value shadow the more specific one. (No two current codex
    // values nest like that, so the pair is made up here.)
    const nested = { ...CODEX_CAPABILITIES, models: [{ value: "gpt-x", label: "X", sub: "", contextWindow: 1 }, { value: "gpt-x-mini", label: "X Mini", sub: "", contextWindow: 1 }] };
    expect(modelLabel("gpt-x-mini", nested)).toBe("X Mini");
    expect(modelLabel("gemini-3.1-pro-preview", GEMINI_CAPABILITIES)).toBe("Gemini 3.1 Pro");
    expect(modelLabel("gemini-3.5-flash-lite", GEMINI_CAPABILITIES)).toBe("Gemini 3.5 Flash-Lite");
    expect(modelLabel("gemini-3-pro", GEMINI_CAPABILITIES)).toBe("Gemini 3 Pro");
  });

  it("degrades to the family, then the raw id", () => {
    expect(modelLabel("claude-opus-latest", claude)).toBe("Opus");
    expect(modelLabel("some-unknown-model")).toBe("some-unknown-model");
    expect(modelLabel(null)).toBe("");
  });
});

describe("claude model list", () => {
  it("offers unique values and labels (the picker keys on label)", () => {
    expect(new Set(claude.models.map((m) => m.value)).size).toBe(claude.models.length);
    expect(new Set(claude.models.map((m) => m.label)).size).toBe(claude.models.length);
  });

  it("groups options contiguously so one header renders per section", () => {
    const seen: string[] = [];
    for (const m of claude.models) {
      const g = m.group ?? "";
      if (seen[seen.length - 1] !== g) {
        expect(seen).not.toContain(g); // a group must not resume after another
        seen.push(g);
      }
    }
    expect(seen.length).toBeGreaterThan(1);
  });

  it("sizes the context gauge per selected variant, not per family", () => {
    expect(contextWindowOf("claude-sonnet-4-6", claude)).toBe(200_000);
    expect(contextWindowOf("claude-sonnet-4-6[1m]", claude)).toBe(1_000_000);
    expect(contextWindowOf("opus", claude)).toBe(1_000_000);
  });
});

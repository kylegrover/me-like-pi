/**
 * Cache-warm compaction (docs/WARM_COMPACT.md): planning and the summary mode.
 *
 * Pi's own compaction sends a separate request (its own system prompt, no tools, the history
 * re-serialized as text), so it never reuses the prompt cache. Here the checkpoint request is
 * the next turn of the session itself: the cached context plus one hidden instruction. The
 * reply becomes a normal `compaction` entry; the instruction and the reply are then omitted
 * from future context with `context_edit`.
 *
 * Pure helpers only; the extension wiring is in extensions/pi-warm-compact.ts.
 */

export const CUSTOM_TYPE = "pi-warm-compact";
export const REQUEST_MARKER = "[pi-warm-compact request]";

/** Same headings as Pi's built-in summary, so /tree and later updates read it the same way. */
export const CHECKPOINT_FORMAT = `## Goal
[What the user is trying to accomplish. Can be several items.]

## Constraints & Preferences
- [Constraints, preferences or requirements the user stated, or "(none)"]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Data, examples or references needed to continue, or "(none)"]`;

type AnyEntry = { id: string; type: string; [k: string]: any };
type Projected = { sourceEntry: AnyEntry; messages: any[] };

export interface WarmPlan {
  /** First entry kept verbatim after the compaction. */
  firstKeptEntryId: string;
  /** Short description of the boundary for the model ("everything before ..."). */
  boundaryHint: string;
  /** Estimated tokens before the boundary and from it on. */
  summarizedTokens: number;
  keptTokens: number;
}

/**
 * Real tokens the estimate doesn't see: system prompt, tool definitions and harness framing.
 * With PER_MESSAGE and thinking left out, this fit five measured runs within ~4% (11-09; before,
 * the estimate was 9-17% low). Only used to turn estimates into real tokens.
 */
export const CONTEXT_OVERHEAD = 15_000;
/** Framing per message (role, ids, tool-call wrappers). */
export const PER_MESSAGE = 20;

/**
 * Rough token estimate (chars / 4, plus framing). Thinking is left out: Claude drops the thinking of
 * earlier turns from the context, so it costs (almost) nothing there.
 */
export function estimateMessageTokens(m: any): number {
  const c = m?.content;
  let chars = 0;
  if (typeof c === "string") chars = c.length;
  else if (Array.isArray(c)) {
    for (const b of c) {
      if (b?.type === "text") chars += b.text?.length ?? 0;
      else if (b?.type === "toolCall") chars += JSON.stringify(b.arguments ?? {}).length + (b.name?.length ?? 0);
      else if (b?.type === "image") chars += 4800;
    }
  }
  if (m?.role === "compactionSummary" || m?.role === "branchSummary") chars += (m.summary?.length ?? 0);
  return Math.ceil(chars / 4) + PER_MESSAGE;
}

/** Estimated tokens of all projected entries. */
export function estimateProjected(projected: Projected[], from = 0, to = projected.length): number {
  let t = 0;
  for (let i = from; i < to; i++) for (const m of projected[i]!.messages) t += estimateMessageTokens(m);
  return t;
}

/** Factor from estimated to real tokens, given the real context size from the provider. */
export function realScale(realTokens: number | undefined, estimatedTotal: number): number {
  if (!realTokens || estimatedTotal <= 0 || realTokens <= CONTEXT_OVERHEAD) return 1;
  return (realTokens - CONTEXT_OVERHEAD) / estimatedTotal;
}

export type WarmOptions = {
  mode: "edit" | "summary";
  /** Edit only what came after the previous compaction's boundary, and never merge (cache stays warm). */
  light?: boolean;
  /** Real tokens kept verbatim at the end. */
  keep: number;
  /** Fraction of the new conversation text to keep (edit mode; default 0.4); "auto" lets the model choose in 25-60%. */
  target?: number | "auto";
  /** Real-token budget for the part earlier passes compacted; over it, the oldest stretch is merged. 0 = off. */
  budget: number;
  focus?: string;
  errors: string[];
};
/**
 * Copy of `messages` with `cacheBoundary: true` on the last non-system message before each message
 * whose timestamp is in `times` (the first kept message of a compaction). The Claude fork puts a
 * cache marker there. Undefined when none is found.
 */
export function flagBefore(messages: any[], times: number[]): any[] | undefined {
  const targets = new Set<number>();
  for (const t of times) {
    const i = messages.findIndex(m => m?.role !== "system" && m?.timestamp === t);
    let j = i - 1;
    while (j >= 0 && messages[j]?.role === "system") j--;
    if (i > 0 && j >= 0) targets.add(j);
  }
  if (targets.size === 0) return undefined;
  return messages.map((m, i) => targets.has(i) ? { ...m, cacheBoundary: true } : m);
}

/** What the context is made of when `/warm-compact` opens its dialog (real tokens). */
export type Makeup = {
  /** Whole context, as the provider last reported it. */
  total: number;
  /** Before the newest boundary: what earlier runs already compacted (0 without a boundary). */
  compacted: number;
  /** After the boundary (or from the start), up to the kept tail: what light would compact. */
  fresh: number;
  /** The kept tail. */
  kept: number;
  hasBoundary: boolean;
  /** Minutes since the newest model request, if known. */
  idleMinutes?: number;
};

/** Past this much already-compacted history the dialog suggests deep. (Not a share of the context:
 * right after a deep run the compacted part is about half, which would always suggest deep.) */
export const DEEP_HISTORY_TOKENS = 80_000;
/** A request older than this probably finds the cache expired (1 h lifetime, with margin). */
export const COLD_MINUTES = 55;

/** Light unless there's a reason for deep; the reason is shown in the dialog. */
export function suggestCompact(m: Makeup): { pick: "light" | "deep"; reason?: string } {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  if (!m.hasBoundary) return { pick: "deep", reason: "no earlier compaction here for light to build on" };
  if (m.idleMinutes !== undefined && m.idleMinutes >= COLD_MINUTES)
    return { pick: "deep", reason: `the cache has probably expired (last request ${Math.round(m.idleMinutes)} min ago), so everything is rewritten anyway` };
  if (m.compacted >= DEEP_HISTORY_TOKENS)
    return { pick: "deep", reason: `~${k(m.compacted)} is already-compacted history that light can't touch: a good time for a deep run` };
  return { pick: "light" };
}

/**
 * Rough outcome of each mode, for the dialog: context after, tokens written to cache by the next
 * request, and dollars (Opus 5.5: cache write $5/M, cache read $0.20/M, output $20/M). Both modes
 * are assumed to keep `target` of what they compact; deep also re-compacts the compacted part.
 */
export function estimateModes(m: Makeup, target = 0.4) {
  const overhead = Math.max(0, m.total - m.compacted - m.fresh - m.kept);
  const usd = (write: number, output: number) => (write * 5 + m.total * 0.2 + output * 20) / 1e6;
  const lightNew = m.fresh * target + m.kept;
  const deepNew = (m.compacted + m.fresh) * target + m.kept;
  return {
    light: { after: overhead + m.compacted + lightNew, write: lightNew, usd: usd(lightNew, 1_000) },
    deep: { after: overhead + deepNew, write: deepNew, usd: usd(deepNew, 8_000) },
  };
}

export const DEFAULT_KEEP = 20_000;
export const DEFAULT_BUDGET = 40_000;

/** `/warm-compact [edit|deep|light|summary] [keep=20k] [target=40%|auto] [budget=40k|off] [focus…]` */
export function parseWarmArgs(args: string): WarmOptions {
  const o: WarmOptions = { mode: "edit", keep: DEFAULT_KEEP, budget: DEFAULT_BUDGET, errors: [] };
  const words = args.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  const tokens = (v: string) => { const m = /^(\d+(?:\.\d+)?)(k?)$/i.exec(v); return m ? Math.round(Number(m[1]) * (m[2] ? 1000 : 1)) : NaN; };
  for (; i < words.length; i++) {
    const w = words[i]!;
    if (i === 0 && /^(edit|deep|summary|light)$/i.test(w)) {
      const word = w.toLowerCase();
      o.mode = word === "summary" ? "summary" : "edit";
      if (word === "light") o.light = true;
      continue;
    }
    const kv = /^(keep|target|budget)=(.+)$/i.exec(w);
    if (!kv) break;
    const key = kv[1]!.toLowerCase(), v = kv[2]!;
    if (key === "keep") {
      const n = tokens(v);
      if (n >= 2_000 && n <= 500_000) o.keep = n; else o.errors.push(`keep=${v}: use a token count like 30k (2k-500k)`);
    } else if (key === "target") {
      const m = /^(\d+(?:\.\d+)?)%?$/.exec(v); const n = m ? Number(m[1]) : NaN;
      if (/^auto$/i.test(v)) o.target = "auto";
      else if (n >= 5 && n <= 95) o.target = n / 100; else o.errors.push(`target=${v}: use a percentage like 40% (5-95), or auto`);
    } else {
      if (/^(off|0)$/i.test(v)) o.budget = 0;
      else { const n = tokens(v); if (n >= 5_000) o.budget = n; else o.errors.push(`budget=${v}: use a token count like 40k (5k or more), or off`); }
    }
  }
  const focus = words.slice(i).join(" ").trim();
  if (focus) o.focus = focus;
  return o;
}

function isCutPoint(p: Projected): boolean {
  if (p.sourceEntry.type === "compaction") return false;
  // Never cut at a tool result: it must stay with its call.
  return p.messages.some(m => m.role === "user" || m.role === "assistant" || m.role === "custom"
    || m.role === "bashExecution" || m.role === "branchSummary");
}

/**
 * Pick the cut: walk back from the end until keepRecentTokens is reached, then move forward to the
 * nearest valid cut point. Mirrors Pi's own rule, but on the projected (edit-aware) entries.
 * Returns undefined when there is nothing worth summarizing.
 */
export function planWarmCompaction(projected: Projected[], keepRecentTokens = 20_000): WarmPlan | undefined {
  // Start after the newest compaction's own summary (its checkpoint is index 0 when present).
  const start = projected[0]?.sourceEntry.type === "compaction" ? 1 : 0;
  const cuts: number[] = [];
  for (let i = start; i < projected.length; i++) if (isCutPoint(projected[i])) cuts.push(i);
  if (cuts.length === 0) return undefined;
  let acc = 0, cut = -1;
  for (let i = projected.length - 1; i >= start; i--) {
    const t = projected[i].messages.reduce((s, m) => s + estimateMessageTokens(m), 0);
    if (t === 0) continue;
    acc += t;
    if (acc >= keepRecentTokens) { cut = cuts.find(c => c >= i) ?? cuts[cuts.length - 1]; break; }
  }
  if (cut <= start) return undefined; // everything fits in the kept tail
  const before = projected.slice(0, cut).reduce((s, p) => s + p.messages.reduce((a, m) => a + estimateMessageTokens(m), 0), 0);
  const after = projected.slice(cut).reduce((s, p) => s + p.messages.reduce((a, m) => a + estimateMessageTokens(m), 0), 0);
  const first = projected[cut];
  const keptMessages = projected.slice(cut).reduce((n, p) => n + p.messages.length, 0);
  return { firstKeptEntryId: first.sourceEntry.id, boundaryHint: describeBoundary(first.messages, keptMessages),
    summarizedTokens: before, keptTokens: after };
}

/**
 * Say where the kept tail starts, in words the model can match against what it sees: the message's
 * role, its opening text if it has any, otherwise its first tool call; plus how many messages from
 * the end. A reply that opens with thinking or a tool call has no text, so text alone isn't enough.
 */
export function describeBoundary(messages: any[], keptMessages: number): string {
  const msg = messages.find(m => m.role === "user" || m.role === "assistant" || m.role === "custom") ?? messages[0];
  const blocks = Array.isArray(msg?.content) ? msg.content : [{ type: "text", text: String(msg?.content ?? "") }];
  const text = String(blocks.find((b: any) => b?.type === "text" && b.text?.trim())?.text ?? "").replace(/\s+/g, " ").trim();
  const call = blocks.find((b: any) => b?.type === "toolCall");
  const role = msg?.role === "custom" ? "user" : msg?.role ?? "message";
  let what: string;
  if (text) what = `the ${role} message that begins "${text.slice(0, 100)}${text.length > 100 ? "…" : ""}"`;
  else if (call) {
    const arg = JSON.stringify(call.arguments ?? {}).replace(/\s+/g, " ").slice(0, 80);
    what = `the ${role} message that calls the ${call.name} tool (${arg})`;
  } else what = `the ${role} message`;
  return `${what}, which is message ${keptMessages} counting back from the end (just before this instruction)`;
}

/** The hidden instruction appended to the cached context. */
export function checkpointRequest(plan: WarmPlan, focus?: string): string {
  return `${REQUEST_MARKER}
This is a context-compaction step, not a task. Do not call any tools. Reply with text only.

Everything in this conversation before ${plan.boundaryHint} (about ${Math.round(plan.summarizedTokens / 1000)}k tokens) will be replaced by your reply. That message and everything after it (about ${Math.round(plan.keptTokens / 1000)}k tokens) stays verbatim, so don't repeat it.

Write a structured checkpoint that another instance of you will use to continue the work. You can see the full history, including complete tool output: keep exact file paths, commands, function names, IDs, numbers and error messages that will still matter. For finished work, keep its result, not just that it finished: counts, pass/fail figures, timings, commit IDs, and the cause found by any investigation. Keep any command needed to resume paused work, verbatim. Fold any earlier checkpoint summary in. Drop what no longer matters.${focus ? `\n\nAdditional focus: ${focus}` : ""}

Use exactly this format:

${CHECKPOINT_FORMAT}`;
}

/** Text of an assistant message, or undefined if it contains tool calls (a failed checkpoint). */
export function checkpointText(message: any): { text?: string; error?: string } {
  if (message?.role !== "assistant") return { error: "no assistant reply" };
  if (message.stopReason === "error" || message.stopReason === "aborted") return { error: message.errorMessage || `reply ${message.stopReason}` };
  if (message.stopReason === "length") return { error: "the checkpoint hit the output limit and is incomplete" };
  const blocks = Array.isArray(message.content) ? message.content : [];
  if (blocks.some((b: any) => b?.type === "toolCall")) return { error: "the model called a tool instead of writing the checkpoint" };
  const text = blocks.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n").trim();
  if (!text.includes("## Goal") || !text.includes("## Next Steps")) return { error: "the reply is not in checkpoint format" };
  return { text };
}

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { CONTEXT_OVERHEAD, CUSTOM_TYPE, REQUEST_MARKER, checkpointRequest, checkpointText, estimateProjected, flagBefore, parseWarmArgs,
  planWarmCompaction, realScale, type WarmPlan, COLD_MINUTES, DEFAULT_KEEP, estimateModes, suggestCompact } from "./lib/warm-compact.ts";
import { applyPlan, buildMap, editRequest, mergeSummary, parsePlan, planMerge, repairElided, ruleEdits, sizes, splitMergeOps,
  type EditDraft, type MapItem, type MergePlan } from "./lib/edit-compact.ts";

/**
 * Cache-warm compaction (docs/WARM_COMPACT.md).
 *
 * Pi's /compact sends a separate summary request that can't use the prompt cache. Here the
 * compaction request is the session's own next turn, so the whole cached context is reused.
 *
 * /warm-compact [options] [focus]  (default; `edit` also accepted) edit compaction (mode C): old tool
 *                             output and long tool arguments shrink to placeholders by rule; the
 *                             model returns a small JSON plan to condense or fold old conversation
 *                             text. Everything is a `context_edit`, and `context_recall` restores
 *                             any original. Repeat runs leave earlier edits alone; once the part
 *                             they compacted is over its budget, its oldest stretch (and any earlier
 *                             summary) is merged into one note, written as a Pi compaction entry.
 * /warm-compact light [options]  the same, but only what came after the previous compaction's
 *                             boundary is edited and nothing is merged, so the request after it
 *                             reads everything up to that boundary from cache (Claude: the fork
 *                             puts a cache marker on the message this extension flags there).
 *                             `deep` (= edit) re-plans the whole history; use it when the cache
 *                             will be cold anyway (ending a session).
 *   options: keep=20k (real tokens kept verbatim at the end), target=40%|auto (share of the new
 *            conversation text to keep; auto lets the model pick 25-60%), budget=40k|off (cap on
 *            the compacted part before the oldest stretch is merged).
 * /warm-compact summary [focus]  the model writes a checkpoint summary (mode A′); old turns are
 *                             replaced by it, the last ~20k tokens stay verbatim. The fallback if
 *                             edit mode is refused.
 *
 * Both: a hidden instruction triggers one turn; tool calls are blocked during it (tools stay
 * declared so the prefix matches); at turn_end the instruction and the reply are hidden and the
 * result is written. Automatic compaction is untouched; this runs only when you ask.
 */

type Pending = { mode: "summary" | "edit"; light?: boolean; plan: WarmPlan; startedAt: number; cut: number; start: number;
  rules?: Map<string, EditDraft>; items?: MapItem[]; realTokens?: number; scale: number; merge?: MergePlan;
  /** Estimated tokens before the cut when the run started. */
  olderEst: number;
  /** The recall index of an earlier merge, carried into the next one. */
  carried?: { id: string; opening: string }[]; carriedOlder?: number };

/**
 * Real context size from the provider: the newest assistant reply's usage (input + cache read +
 * cache write + output), the same source Pi's footer and /compact use. Character counts miss the
 * system prompt, tool definitions, thinking signatures and replay data (90k of 269k in one run).
 */
function realContextTokens(projected: any[]): number | undefined {
  for (let i = projected.length - 1; i >= 0; i--) {
    for (const m of [...projected[i].messages].reverse()) {
      const u = m?.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted" ? m.usage : undefined;
      const total = u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0) : 0;
      if (total > 0) return total;
    }
  }
  return undefined;
}
/** Chat-only status line (a custom entry: shown in the transcript, never sent to the model). */
export const STATUS_TYPE = "pi-warm-compact-status";
type Status = { phase: "start" | "done" | "failed"; text: string };
/** The model's short "where things stand / next steps", shown under the compaction; not model context. */
export const RECAP_TYPE = "pi-warm-compact-recap";
/** Where an edit run's kept tail started: everything before it was compacted (light runs start here). */
export const BOUNDARY_TYPE = "pi-warm-compact-boundary";
type Boundary = { firstKeptEntryId: string };

/** Boundary records on the current branch, oldest first, with their entry time. */
function boundaries(ctx: { sessionManager: { getBranch(): any[] } }): { at: number; firstKeptEntryId: string }[] {
  return ctx.sessionManager.getBranch()
    .filter((e: any) => e.type === "custom" && e.customType === BOUNDARY_TYPE && typeof e.data?.firstKeptEntryId === "string")
    .map((e: any) => ({ at: new Date(e.timestamp).getTime(), firstKeptEntryId: e.data.firstKeptEntryId }));
}

export default function warmCompact(pi: ExtensionAPI) {
  let pending: Pending | undefined;

  pi.registerEntryRenderer<Status>(STATUS_TYPE, (entry, _options, theme) => {
    const d = entry.data;
    if (!d) return undefined;
    const color = d.phase === "failed" ? "error" : d.phase === "done" ? "success" : "dim";
    const box = new Box(1, 0);
    box.addChild(new Text(theme.fg(color as never, `warm-compact: ${d.text}`), 0, 0));
    return box;
  });
  pi.registerEntryRenderer<{ text: string }>(RECAP_TYPE, (entry, _options, theme) => {
    if (!entry.data?.text) return undefined;
    const box = new Box(1, 1, t => theme.bg("customMessageBg", t));
    box.addChild(new Text(`${theme.fg("accent", theme.bold("Where things stand"))}
${entry.data.text}`, 0, 0));
    return box;
  });
  const fmt = (n: unknown) => typeof n === "number" ? n.toLocaleString("en-US") : "?";
  const k = (n: number) => `${Math.round(n / 1000)}k`;

  const finish = (ctx: { ui: { notify(m: string, t?: "info" | "warning" | "error"): void } }, msg: string, type: "info" | "warning" | "error" = "info") => {
    pending = undefined;
    ctx.ui.notify(`warm-compact: ${msg}`, type);
  };

  /** The dialog: makeup, then light / deep / settings; returns the arguments to run with, or undefined. */
  async function chooseMode(ctx: ExtensionCommandContext): Promise<string | undefined> {
    const projected = ctx.sessionManager.buildSessionProjection().entries as any[];
    const realTokens = realContextTokens(projected);
    const scale = realScale(realTokens, estimateProjected(projected));
    const plan = planWarmCompaction(projected, DEFAULT_KEEP / scale);
    if (!plan) return "light"; // nothing to compact: the run itself says so
    const cut = projected.findIndex(p => p.sourceEntry.id === plan.firstKeptEntryId);
    const start = projected[0]?.sourceEntry.type === "compaction" ? 1 : 0;
    const last = boundaries(ctx).at(-1);
    const bIndex = boundaries(ctx).map(b => projected.findIndex(p => p.sourceEntry.id === b.firstKeptEntryId)).filter(i => i > start).at(-1);
    const hasBoundary = bIndex !== undefined;
    const real = (from: number, to: number) => to > from ? estimateProjected(projected, from, to) * scale : 0;
    const kept = real(cut, projected.length);
    // A boundary inside the kept tail: everything before the tail is already compacted, nothing is new.
    const compacted = hasBoundary ? real(0, Math.min(bIndex!, cut)) : 0;
    const fresh = real(hasBoundary ? bIndex! : 0, cut);
    const total = Math.max(realTokens ?? 0, compacted + fresh + kept);
    const lastReply = [...ctx.sessionManager.getBranch()].reverse().find((e: any) => e.type === "message" && e.message?.role === "assistant");
    const idleMinutes = lastReply ? (Date.now() - new Date(lastReply.timestamp).getTime()) / 60_000 : undefined;
    const makeup = { total, compacted, fresh, kept, hasBoundary, idleMinutes };
    const { pick, reason } = suggestCompact(makeup);
    const est = estimateModes(makeup);
    const since = last && hasBoundary ? new Date(last.at).toTimeString().slice(0, 5) : undefined;
    const cache = idleMinutes === undefined ? "" : idleMinutes >= COLD_MINUTES ? `, cache probably cold (last request ${Math.round(idleMinutes)} min ago)` : `, cache warm (last request ${Math.round(idleMinutes)} min ago)`;
    const title = [
      `warm-compact: ${k(total)} in context${cache}`,
      hasBoundary ? `  already compacted (before ${since}): ~${k(compacted)}` : "  no earlier compaction recorded on this branch",
      `  ${hasBoundary ? `new since ${since}` : "older history"}: ~${k(fresh)}`,
      `  kept verbatim at the end: ~${k(kept)} (keep=${k(DEFAULT_KEEP)})`,
      ...(reason ? [`  ⚠ ${reason}`] : []),
    ].join("\n");
    const usd = (n: number) => `$${n.toFixed(2)}`;
    const light = `Light: ~${k(est.light.after)} after, next request writes ~${k(est.light.write)} (~${usd(est.light.usd)})`;
    const deep = `Deep: ~${k(est.deep.after)} after, next request writes ~${k(est.deep.write)} (~${usd(est.deep.usd)})`;
    const settings = "Change settings…";
    const options = hasBoundary ? (pick === "light" ? [light, deep] : [deep, light]) : [deep];
    const choice = await ctx.ui.select(title, [...options, settings]);
    if (choice === undefined) return undefined;
    if (choice === settings) {
      const typed = await ctx.ui.input("warm-compact options (empty = defaults)", `${pick} keep=20k target=40% budget=40k [focus…]`);
      return typed === undefined ? undefined : typed.trim() || pick;
    }
    return choice === light ? "light" : "deep";
  }

  pi.registerCommand("warm-compact", {
    description: "Cache-warm compaction. `/warm-compact` alone shows the context's makeup and asks light or deep; `/warm-compact light|deep [keep=30k] [target=40%|auto] [budget=40k|off] [focus]` runs directly (edits, recallable); `/warm-compact summary [keep=30k] [focus]` (checkpoint summary).",
    handler: async (input: string, ctx: ExtensionCommandContext) => {
      let args = input;
      if (pending) return ctx.ui.notify("warm-compact: already running", "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("warm-compact: wait until the agent is idle", "warning");
      // No options: show the context's makeup and ask light or deep (Enter takes the suggestion).
      if (!args.trim() && ctx.hasUI) {
        const picked = await chooseMode(ctx);
        if (picked === undefined) return;
        args = picked;
      }
      const opts = parseWarmArgs(args);
      if (opts.errors.length) return ctx.ui.notify(`warm-compact: ${opts.errors.join("; ")}`, "warning");
      const { mode, focus } = opts;
      const projected = ctx.sessionManager.buildSessionProjection().entries as any[];
      // Character estimates split the context; the real total from the provider scales them to real tokens.
      const realTokens = realContextTokens(projected);
      const scale = realScale(realTokens, estimateProjected(projected));
      const plan = planWarmCompaction(projected, opts.keep / scale);
      if (!plan) return ctx.ui.notify("warm-compact: nothing to compact (the context fits in the kept tail)", "info");
      const cut = projected.findIndex(p => p.sourceEntry.id === plan.firstKeptEntryId);
      let start = projected[0]?.sourceEntry.type === "compaction" ? 1 : 0;
      // Light: start at the previous run's kept tail; everything before it stays exactly as cached.
      let lightNote = "";
      if (opts.light) {
        const previous = boundaries(ctx).map(b => projected.findIndex(p => p.sourceEntry.id === b.firstKeptEntryId)).filter(i => i > start).at(-1);
        if (previous !== undefined && previous >= cut) return ctx.ui.notify("warm-compact: nothing new to compact since the last compaction (it is all in the kept tail)", "info");
        if (previous !== undefined) start = previous;
        else lightNote = " (no earlier compaction on this branch, so from the start)";
      }
      const olderEst = estimateProjected(projected, 0, cut);
      pending = { mode, light: opts.light, plan, startedAt: Date.now(), cut, start, realTokens, scale, olderEst };
      const before = realTokens ? ` of ${k(realTokens)} in context` : "";
      const kr = (n: number) => k(n * scale);
      let request: string;
      if (mode === "edit") {
        const items = buildMap(projected, start, cut);
        const merge = opts.light ? undefined : planMerge(projected, items, cut, opts.budget / scale);
        const rules = ruleEdits(projected, merge ? merge.keepIndex : start, cut);
        const s = sizes(projected, start, cut, rules);
        const top = projected[0]?.sourceEntry;
        if (merge && top?.type === "compaction" && top.details?.mode === "rolling") {
          pending.carried = Array.isArray(top.details.users) ? top.details.users : [];
          pending.carriedOlder = Number(top.details.older) || 0;
        }
        Object.assign(pending, { rules, items, merge });
        request = editRequest(plan.boundaryHint, items, s.before - s.after, { focus, target: opts.target, merge, scale });
        const target = opts.target === "auto" ? "target auto (25-60%)" : `target ${Math.round((opts.target ?? 0.4) * 100)}%`;
        const merging = merge ? `; the compacted part is ~${kr(merge.compactedTokens)}, over its ${k(opts.budget)} budget, so its oldest ~${kr(merge.tokens)} gets merged into one note` : "";
        pi.appendEntry<Status>(STATUS_TYPE, { phase: "start", text: `${opts.light ? `light mode${lightNote}` : "edit mode"}${before}: rules shrink the older ~${kr(s.before)} to ~${kr(s.after)} (${rules.size} edits); asking the model for a plan over ${items.length} messages (${target})${merging}; keeping ~${kr(plan.keptTokens)} verbatim${focus ? ` (focus: ${focus})` : ""}` });
      } else {
        request = checkpointRequest(plan, focus);
        pi.appendEntry<Status>(STATUS_TYPE, { phase: "start", text: `asking for a checkpoint${before}: ~${kr(plan.summarizedTokens)} summarized inside the cached context, ~${kr(plan.keptTokens)} kept verbatim${focus ? ` (focus: ${focus})` : ""}` });
      }
      await pi.sendMessage({ customType: CUSTOM_TYPE, content: request, display: false,
        details: { firstKeptEntryId: plan.firstKeptEntryId, mode } }, { triggerTurn: true });
    },
  });

  // Restore what an edit hid or shortened: the raw entry is still in the session file.
  pi.registerTool({
    name: "context_recall", label: "Context recall",
    description: "Return the original text of an earlier session entry that compaction shortened (its placeholder names the id). Read-only.",
    parameters: Type.Object({ id: Type.String({ minLength: 4, maxLength: 64 }), offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const entry: any = ctx.sessionManager.getEntry(params.id);
      if (!entry || entry.type !== "message") throw new Error(`no message entry ${params.id} in this session`);
      const m = entry.message;
      const parts: string[] = [];
      for (const b of Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }]) {
        if (b?.type === "text") parts.push(b.text);
        else if (b?.type === "toolCall") parts.push(`[tool call ${b.name}] ${JSON.stringify(b.arguments ?? {}, null, 1)}`);
        else if (b?.type === "image") parts.push("[image]");
      }
      const all = parts.join("\n");
      const offset = params.offset ?? 0, page = 20_000;
      const text = all.slice(offset, offset + page);
      const more = offset + page < all.length ? `\n[… ${all.length - offset - page} more chars; call again with offset ${offset + page}]` : "";
      return { content: [{ type: "text", text: `${m.role} entry ${params.id}:\n${text}${more}` }], details: { chars: all.length } };
    },
  });

  // The tools stay declared (removing them would change the cached prefix), so refuse any call.
  pi.on("tool_call", () => {
    if (!pending) return undefined;
    return { block: true, reason: "warm-compact: this turn must be text only (no tool calls)", terminate: true };
  });

  pi.on("turn_end", (event: any, ctx) => {
    if (!pending) return undefined;
    // The request is the custom message just before this assistant reply.
    const entries = ctx.sessionManager.getBranch();
    const replyIdx = entries.findIndex(e => e.id === event.messageEntryId);
    const request = [...entries.slice(0, replyIdx)].reverse().find((e: any) => e.type === "custom_message" && e.customType === CUSTOM_TYPE);
    if (!request || !String((request as any).content).includes(REQUEST_MARKER)) {
      finish(ctx, "could not find its own request in the session; nothing changed", "error");
      return undefined;
    }
    const p = pending;
    const hide = [
      { type: "context_edit" as const, targetId: request.id, replacement: null },
      { type: "context_edit" as const, targetId: event.messageEntryId, replacement: null },
      ...event.toolResultEntryIds.map((id: string) => ({ type: "context_edit" as const, targetId: id, replacement: null })),
    ];
    const usage = event.message.usage;
    const secs = Math.round((Date.now() - p.startedAt) / 1000);
    const numbers = `cache read ${fmt(usage?.cacheRead)}, cache write ${fmt(usage?.cacheWrite)}, input ${fmt(usage?.input)}, output ${fmt(usage?.output)}`;
    const hit = typeof usage?.cacheRead === "number" && typeof usage?.cacheWrite === "number" && usage.cacheRead > usage.cacheWrite;
    const cache = hit ? "Cache hit" : "Cache MISS (the prefix changed since the last turn)";
    const fail = (error: string) => {
      finish(ctx, `failed (${error}); the session is unchanged`, "error");
      // A provider refusal: don't retry the same request on the same context; use the summary mode or try later.
      const refused = /refus/i.test(error);
      const hint = refused ? " Provider refusal: don't retry this on the same point; use /warm-compact summary here, or try edit mode later at a different point." : "";
      return { entries: [...event.entries, ...hide,
        { type: "custom" as const, customType: STATUS_TYPE, data: { phase: "failed", text: `failed after ${secs}s (${error}); the session is unchanged. ${numbers}${hint}` } satisfies Status }],
        continue: false };
    };

    if (p.mode === "edit") {
      const m = event.message;
      if (m?.stopReason === "error" || m?.stopReason === "aborted") return fail(m.errorMessage || `reply ${m.stopReason}`);
      if (m?.stopReason === "length") return fail("the plan hit the output limit");
      if ((m?.content ?? []).some((b: any) => b?.type === "toolCall")) return fail("the model called a tool instead of writing the plan");
      const reply = (m?.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
      const parsed = parsePlan(reply);
      if (parsed.error || !parsed.ops) return fail(`unreadable plan: ${parsed.error}`);
      // Re-project: entries are unchanged up to the cut (the new turn only appended after it).
      const projected = ctx.sessionManager.buildSessionProjection().entries as any[];
      const cut = projected.findIndex(e => e.sourceEntry.id === p.plan.firstKeptEntryId);
      if (cut !== p.cut) return fail("the session changed during compaction");
      const split = splitMergeOps(parsed.ops, p.items!, p.merge);
      const merge = split.note ? p.merge : undefined;
      const from = merge ? merge.keepIndex : p.start;
      const applied = applyPlan(projected, p.start, cut, p.items!, split.ops, p.rules!);
      // Edits on merged entries would have no effect once the compaction entry drops them.
      const keepIds = new Set(projected.slice(from, cut).map(e => e.sourceEntry.id));
      const edits = [...applied.edits.values()].filter(e => keepIds.has(e.targetId));
      const skipped = [...(parsed.invalid ?? []), ...split.skipped, ...applied.skipped];
      const s = sizes(projected, from, cut, applied.edits);
      let compaction: any[] = [];
      let olderAfter = s.after + estimateProjected(projected, 0, p.start);
      if (merge) {
        const m = mergeSummary(split.note!, merge, p.carried, p.carriedOlder);
        olderAfter = s.after + Math.ceil(m.summary.length / 4);
        compaction = [{ type: "compaction" as const, summary: m.summary, firstKeptEntryId: merge.firstKeptEntryId, usage,
          details: { mode: "rolling", users: m.users, older: m.older, mergedTokens: Math.round(merge.tokens * p.scale), seconds: secs } }];
      }
      const real = (est: number) => Math.round(est * p.scale);
      const after = p.realTokens ? CONTEXT_OVERHEAD + real(olderAfter + p.plan.keptTokens) : undefined;
      const merged = merge ? `; oldest ~${k(real(merge.tokens))} merged into a ~${k(real(Math.ceil(split.note!.length / 4)))} note` : "";
      finish(ctx, `done in ${secs}s: ${numbers}`);
      return {
        entries: [...event.entries, ...hide, ...edits,
          { type: "custom" as const, customType: BOUNDARY_TYPE, data: { firstKeptEntryId: p.plan.firstKeptEntryId } satisfies Boundary },
          { type: "custom" as const, customType: STATUS_TYPE, data: { phase: "done",
            text: `${p.light ? "light" : "edit"} mode done in ${secs}s. Older context ~${k(real(p.olderEst))} → ~${k(real(olderAfter))}${after !== undefined ? ` (whole context ~${k(p.realTokens!)} → ~${k(after)})` : ""}; ${edits.length} edits, ${parsed.ops.length} model ops${skipped.length ? `, ${skipped.length} skipped` : ""}${merged}; last ~${k(real(p.plan.keptTokens))} verbatim. ${cache}: ${numbers}${skipped.length ? `\nSkipped: ${skipped.join("; ")}` : ""}` } satisfies Status },
          ...compaction,
          ...(parsed.recap ? [{ type: "custom" as const, customType: RECAP_TYPE, data: { text: parsed.recap } }] : [])],
        continue: false,
      };
    }

    const { text, error } = checkpointText(event.message);
    if (error || !text) return fail(error ?? "empty reply");
    finish(ctx, `done in ${secs}s: ${numbers}`);
    return {
      entries: [...event.entries, ...hide,
        { type: "custom" as const, customType: STATUS_TYPE, data: { phase: "done", text: `done in ${secs}s. ${cache}: ${numbers}` } satisfies Status }, {
        type: "compaction" as const, summary: text, firstKeptEntryId: p.plan.firstKeptEntryId, usage,
        details: { mode: "warm", contextTokens: p.realTokens, summarizedTokens: Math.round(p.plan.summarizedTokens * p.scale),
          keptTokens: Math.round(p.plan.keptTokens * p.scale), seconds: secs },
      }],
      continue: false,
    };
  });

  pi.on("session_before_switch", () => { pending = undefined; });

  // Claude: flag the last message before the newest boundary, so the fork puts a cache marker there
  // and every later request reads up to it. On the first request after a compaction the previous
  // boundary is flagged too: it is read from cache while the new one is written.
  pi.on("context_with_system", (event: any, ctx) => {
    if (ctx.model?.provider !== "claude-code") return;
    const marks = boundaries(ctx);
    if (marks.length === 0) return;
    const projected = ctx.sessionManager.buildSessionProjection().entries as any[];
    const timeOf = (id: string) => projected.find(p => p.sourceEntry.id === id)?.messages?.[0]?.timestamp;
    const newest = marks.at(-1)!;
    const repliedSince = event.messages.some((m: any) => m.role === "assistant" && m.timestamp > newest.at);
    const wanted = (repliedSince ? [newest] : marks.slice(-2)).map(b => timeOf(b.firstKeptEntryId)).filter((t): t is number => typeof t === "number");
    const flags = flagBefore(event.messages, wanted);
    return flags ? { messages: flags } : undefined;
  });

  // Sessions compacted before the fix hold `{ _elided }` arguments. OpenAI replays codemode as a
  // grammar tool and needs its `code` string, so a model switch to OpenAI failed. Repair those
  // calls for OpenAI requests only (Claude keeps the stored form, so its cache is untouched).
  // context_with_system keeps mid-session system messages (tool additions) in place; a changed list
  // from `context` would fold them into the leading one and rewrite the cache (see pi-timestamps).
  pi.on("context_with_system", (event: any, ctx) => {
    if (!/^openai/.test(ctx.model?.api ?? "")) return;
    const tools = new Map<string, string | undefined>();
    const inputOf = (name: string) => {
      if (!tools.has(name)) {
        const p: any = pi.getAllTools().find((t) => t.name === name)?.parameters;
        const req = Array.isArray(p?.required) && p.required.length === 1 ? p.required[0] : undefined;
        tools.set(name, req && p.properties?.[req]?.type === "string" ? req : undefined);
      }
      return tools.get(name);
    };
    const messages = repairElided(event.messages, inputOf);
    return messages ? { messages } : undefined;
  });
}

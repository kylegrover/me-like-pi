// web_search: one tool, an explicit provider per call, never a fallback between them.
//  - openai: hosted OpenAI search on the `openai` login (Sign in with ChatGPT).
//  - claude: the local Claude Code CLI on the Claude subscription (works on every device).
// A later provider (SearXNG) becomes one more enum value. (File name kept from the Codex pilot
// so device settings stay valid; pi-claude-search.ts no longer registers a tool.)
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MAX_QUERIES, MAX_QUERY_CHARS, SEARCH_MODEL, SEARCH_PROVIDER, runCodexBatch, searchCodex, type SearchResult } from "./lib/codex-search-client.ts";
import { searchClaude, type ClaudeSearchResult } from "./lib/claude-search.ts";

type SearchDisplayDetails = {
  elapsedMs: number;
  requestedQueryCount: number;
  attemptedQueryCount: number;
  completedQueryCount: number;
  failedQueryCount: number;
  notAttemptedQueryCount: number;
  partial: boolean;
  results: { usage?: SearchResult["usage"] }[];
};

const CLAUDE_PROVIDER = "claude-code-cli";

async function claudeSearch(queries: string[], signal: AbortSignal | undefined, search: typeof searchClaude) {
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > MAX_QUERIES ||
    queries.some(q => typeof q !== "string" || !q.trim() || q.length > MAX_QUERY_CHARS))
    throw new Error("Invalid search batch");
  const r: ClaudeSearchResult = await search(queries, signal);
  return { content: [{ type: "text" as const, text: `Claude web search (summary with provider citations, not verified pages):\n\n${r.text}` }],
    details: { provider: CLAUDE_PROVIDER, model: r.model, turns: r.turns, durationMs: r.durationMs,
      equivalentCostUsd: r.costUsd, usage: r.usage, queryCount: queries.length } };
}

export default function codexSearchPilot(pi: ExtensionAPI) {
  registerCodexSearch(pi);
}

export function registerCodexSearch(pi: ExtensionAPI, search = searchCodex, claude = searchClaude) {
  // OpenAI: successful batches allow follow-ups; any failure blocks OpenAI search for this run.
  // Claude: each call stands alone; a failure is reported and nothing else is tried.
  let open = false, blocked = false, runId = 0;
  let active: AbortController | undefined;
  const stop = () => {
    open = false; runId++;
    active?.abort(new Error("Web search run ended or session changed"));
    active = undefined;
  };
  pi.on("session_start", () => { stop(); blocked = false; });
  pi.on("before_agent_start", () => { if (!open) { open = true; blocked = false; runId++; } });
  pi.on("agent_settled", stop);
  pi.on("session_shutdown", stop);
  pi.registerTool({
    name: "web_search", label: "Web search",
    description: "Search the public web with up to three nonsensitive queries per call. Returns a provider's synthesis with citations, not verified page text. provider: openai (hosted OpenAI search, ~5-20 s; a failure blocks further OpenAI searches this run) or claude (Claude Code CLI, 10-60 s). No automatic retries or fallback to the other provider.",
    parameters: Type.Object({
      queries: Type.Array(Type.String({ minLength: 1, maxLength: MAX_QUERY_CHARS }), { minItems: 1, maxItems: MAX_QUERIES }),
      provider: Type.Union([Type.Literal("openai"), Type.Literal("claude")], { description: "Which search to use. Chosen explicitly; nothing falls back." }),
    }),
    executionMode: "sequential",
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (params.provider === "claude") return claudeSearch(params.queries, signal, claude);
      if (params.provider !== "openai") throw new Error("provider must be openai or claude");
      if (!open) throw new Error("No active agent run");
      if (blocked) throw new Error("Web search blocked after a failure in this agent run; no retries");
      if (active) throw new Error("Web search batch already in progress");
      // Defense against argument mutation after TypeBox validation.
      if (!Array.isArray(params.queries) || params.queries.length < 1 || params.queries.length > MAX_QUERIES ||
        params.queries.some(q => typeof q !== "string" || !q.trim() || q.length > MAX_QUERY_CHARS))
        throw new Error("Invalid search batch");
      const startedAt = performance.now();
      const thisRun = runId;
      const controller = new AbortController(); active = controller;
      // Sequential and one wall-clock deadline across the entire reserved batch.
      const deadline = AbortSignal.any(signal
        ? [signal, controller.signal, AbortSignal.timeout(60_000)]
        : [controller.signal, AbortSignal.timeout(60_000)]);
      const checkRun = () => {
        if (!open || thisRun !== runId) throw new Error("Web search run ended or session changed");
        if (deadline.aborted) throw deadline.reason;
      };
      try {
        checkRun();
        const token = await ctx.modelRegistry.getApiKeyForProvider(SEARCH_PROVIDER);
        checkRun(); // Credential lookup can outlive a shutdown or session replacement.
        if (!token) throw new Error("OpenAI login required: /login openai (Sign in with ChatGPT)");
        const batch = await runCodexBatch(params.queries, query => {
          checkRun();
          return search(query, token, deadline);
        }, deadline);
        checkRun();
        if (batch.failedCount) blocked = true;
        const text = batch.attempts.map((r, i) => r.error ? `Query ${i + 1}: FAILED (${r.error}; usage unknown)` :
          `Query ${i + 1}: ${r.query}\n${r.result?.text}\n` +
          `Provider citations (not verified pages):\n${r.result?.citations.map(c => `- ${c.title}: ${c.url}`).join("\n") || "(none)"}`).join("\n\n");
        if (text.length > 16_000) throw new Error("Web search batch exceeds result limit");
        if (!batch.completedCount) throw new Error(`Web search failed after ${batch.attemptedCount} attempt(s); usage unknown: ${batch.attempts[0]?.error ?? "unknown"}`);
        const summary = `Web search: ${batch.completedCount}/${batch.requestedCount} queries completed; ` +
          `${batch.failedCount} failed, ${batch.notAttemptedCount} not attempted; usage reported for ` +
          `${batch.reportedUsageCount}/${batch.attemptedCount} attempts` +
          (batch.unknownUsageCount ? `; usage unknown for ${batch.unknownUsageCount} attempt(s).` : ".");
        return { content: [{ type: "text", text: `${summary}\n\n${text}` }],
          details: { provider: SEARCH_PROVIDER, model: SEARCH_MODEL, evidenceKind: "provider_summary",
            elapsedMs: Math.round(performance.now() - startedAt),
            requestedQueryCount: batch.requestedCount, attemptedQueryCount: batch.attemptedCount,
            completedQueryCount: batch.completedCount, failedQueryCount: batch.failedCount,
            notAttemptedQueryCount: batch.notAttemptedCount, reportedUsageCount: batch.reportedUsageCount,
            unknownUsageCount: batch.unknownUsageCount, partial: batch.partial,
            results: batch.attempts.map(r => ({ query: r.query, status: r.error ? "failed" : "completed",
              error: r.error, citationCount: r.result?.citations.length,
              searchCalls: r.result?.searchCalls, usage: r.result?.usage })) } };
      } catch (error) {
        // An old call must not block a replacement run after cancellation/session changes.
        if (thisRun === runId) blocked = true;
        throw error;
      } finally {
        if (active === controller) active = undefined;
      }
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("muted", "Searching..."), 0, 0);
      const body = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
      const d = result.details as SearchDisplayDetails | undefined;
      if (!d) return new Text(theme.fg("error", body), 0, 0);
      if ((d as { provider?: string }).provider === CLAUDE_PROVIDER) {
        const c = d as unknown as { model?: string; turns?: number; durationMs?: number };
        const summary = `claude · ${c.model ?? "?"} · ${c.turns ?? "?"} turns · ${((c.durationMs ?? 0) / 1000).toFixed(1)}s`;
        return new Text(theme.fg("muted", summary) + (expanded ? `\n${body}` : ""), 0, 0);
      }
      const tokens = (["inputTokens", "outputTokens", "totalTokens"] as const).map(key => {
        const values = d.results.map(r => r.usage?.[key]);
        const known = values.filter((v): v is number => Number.isSafeInteger(v) && v! >= 0);
        return known.length ? `${known.reduce((sum, v) => sum + v, 0)}${known.length < d.attemptedQueryCount ? "+?" : ""}` : "unknown";
      });
      const summary = `${d.completedQueryCount}/${d.requestedQueryCount} completed · ${d.failedQueryCount} failed · ` +
        `${d.notAttemptedQueryCount} not attempted · ${(d.elapsedMs / 1000).toFixed(1)}s · ` +
        `tokens in/out/total: ${tokens.join(" / ")}`;
      return new Text(theme.fg(d.partial ? "warning" : "muted", summary) +
        (expanded ? `\n${body}` : ""), 0, 0);
    },
  });
}

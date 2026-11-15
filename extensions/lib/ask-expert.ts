// Pure parts of ask_expert (extensions/pi-ask-expert.ts), testable without Pi.
import type { SpanEntry } from "./delegation-history.ts";

/** Astra only; no fallback. Web search runs on the search client's model through the same Codex login. */
export const EXPERT = { provider: "openai-codex", id: "gpt-6-astra", label: "Astra" } as const;
export const EXPERT_TOOLS = ["read", "grep", "find", "ls", "web_search", "asker_session"] as const;
export const MAX_REQUESTS = 12;
export const TIMEOUT_MS = 5 * 60_000;
export const MAX_QUESTION = 2_000;
export const MAX_CONTEXT = 40_000;
export const expertThinking = ["medium", "high", "xhigh"] as const;

export const EXPERT_SYSTEM = `You are an expert consultant answering one question from another AI coding agent (the asker), which is working with a user in the repository at the current folder.
- The asker gives you a question and the context it thinks you need. You don't see its conversation, but asker_session searches and reads it if you need more. Earlier consultations, if any, are listed after the question with the entry ID of their answer; read one only if it bears on this question.
- You may read files (read, grep, find, ls) and search the web (web_search). You cannot edit files or run commands, and you don't need to: your job is the answer. If a search fails, say so in your answer.
- Answer the question directly first, then the reasoning that matters, then any caveat or thing to verify. Be concrete (file paths, names, commands). Keep it short; the asker is a capable model.
- If the question rests on a wrong assumption, say so. If you can't tell from what you have, say what would settle it.`;

export function expertPrompt(question: string, context?: string, earlier: string[] = []): string {
  const parts = [`Question:\n${question.trim()}`];
  if (context?.trim()) parts.push(`Context from the asker:\n${context.trim()}`);
  if (earlier.length) parts.push(`Earlier consultations in the asker's conversation (answer entry ID: question):\n${earlier.join("\n")}`);
  return parts.join("\n\n");
}

/** One line per answered ask_expert call on the branch: the entry ID of its answer and its question. */
export function earlierConsultations(branch: any[], max = 10): string[] {
  const questions = new Map<string, string>();
  const out: string[] = [];
  for (const e of branch) {
    const m = e?.type === "message" ? e.message : undefined;
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content) if (c?.type === "toolCall" && c.name === "ask_expert")
        questions.set(c.id, String(c.arguments?.question ?? "").replace(/\s+/g, " ").trim());
    } else if (m?.role === "toolResult" && questions.has(m.toolCallId)) {
      const q = questions.get(m.toolCallId)!;
      out.push(`- ${e.id}: ${q.length > 160 ? q.slice(0, 160) + "…" : q}`);
    }
  }
  return out.slice(-max);
}

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((c: any) =>
    c?.type === "text" ? c.text : c?.type === "toolCall" ? `[tool call ${c.name}] ${JSON.stringify(c.arguments)}` : ""
  ).filter(Boolean).join("\n") : ""; // thinking, signatures and images are left out

/** What the expert may read of the asker's conversation: visible text, tool calls and results,
 *  summaries and model-visible notes. Not system messages, thinking, diagnostics or images. */
export function askerSpan(branch: any[]): SpanEntry[] {
  const out: SpanEntry[] = [];
  for (const e of branch) {
    let kind = "", text = "";
    if (e.type === "message") {
      const m = e.message;
      if (m.role === "user" || m.role === "assistant") { kind = m.role; text = textOf(m.content); }
      else if (m.role === "toolResult") { kind = `tool result ${m.toolName ?? ""}${m.isError ? " (error)" : ""}`.trim(); text = textOf(m.content); }
    } else if (e.type === "custom_message") { kind = `note ${e.customType ?? ""}`.trim(); text = textOf(e.content); }
    else if (e.type === "compaction" || e.type === "branch_summary") { kind = e.type.replace("_", " "); text = String(e.summary ?? ""); }
    if (text.trim()) out.push({ id: e.id, kind, text });
  }
  return out;
}

// Counts the slash commands you run, for scripts/pi-usage.mjs. Pi doesn't record them: built-in
// and extension commands run before anything reaches the session file. When Enter is pressed and
// the editor starts with a slash command, this appends { time, command name, project folder } to
// ~/.pi/agent/command-log.jsonl. Only the name: arguments and messages are never written.
//
// Limit: it sees what was typed. If Enter accepts an autocomplete suggestion, the logged name is
// the typed prefix (e.g. "/warm"); pi-usage counts it as typed.
import { appendFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { commandOf, logLine } from "./lib/command-log.ts";

export default function commandLog(pi: ExtensionAPI) {
  let stop: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    stop?.();
    stop = undefined;
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    const file = join(getAgentDir(), "command-log.jsonl");
    stop = ctx.ui.onTerminalInput((data) => {
      if (!matchesKey(data, "enter")) return undefined;
      const cmd = commandOf(ctx.ui.getEditorText());
      if (cmd) try { appendFileSync(file, logLine(cmd, basename(ctx.cwd))); } catch { /* never get in the way */ }
      return undefined;
    });
  });
  pi.on("session_shutdown", () => { stop?.(); stop = undefined; });
}

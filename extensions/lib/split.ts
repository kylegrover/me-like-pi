import { existsSync } from "node:fs";

// Pure parts of /split (extensions/pi-split.ts), testable without Pi.

export const SPLIT_TYPE = "pi-split";

export type SplitDetails = { side: "original" | "fork"; thisId: string; otherId: string; pane?: string; at: string; note?: string };

/** `[name] [-- note]`: a name is one word; everything after `--` (or after the name) is the note. */
export function parseSplitArgs(args: string): { name?: string; note?: string } {
  const s = (args ?? "").trim();
  if (!s) return {};
  const dash = s.indexOf("--");
  const head = (dash >= 0 ? s.slice(0, dash) : s).trim();
  const tail = dash >= 0 ? s.slice(dash + 2).trim() : "";
  const [first, ...rest] = head.split(/\s+/);
  const name = first && /^[\w.-]{1,40}$/.test(first) ? first : undefined;
  const note = [name ? rest.join(" ") : head, tail].filter(Boolean).join(" ").trim() || undefined;
  return { name, note };
}

export function markerText(d: SplitDetails, cwd: string): string {
  const other = `session ${d.otherId}${d.pane ? ` (zellij pane "${d.pane}")` : ""}`;
  const role = d.side === "original"
    ? `This is the original session; the new branch is ${other}.`
    : `This is the new branch; the original is ${other}.`;
  return `[split] The user split this session here (${d.at}). From this point two Pi sessions continue separately in the same folder (${cwd}). ${role}
Reminders for working alongside the other branch:
- You share the working tree, the git index and the repo with it. Before editing a file, re-read it; check \`git status\` before committing, and don't revert, reset or stash changes you didn't make.
- Keep commits small and about your own work; pull (rebase) before pushing.
- The other branch's conversation is not visible here after this point. Don't assume what it did; look at the files or ask the user.
- Work on what the user asks in this branch.${d.note ? `\nThe user's note for this split: ${d.note}` : ""}`;
}

/** Local time for the marker, e.g. "2026-11-12 18:12 (UTC-8)". */
export function localStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const tz = `UTC${off >= 0 ? "+" : "-"}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? `:${p(Math.abs(off) % 60)}` : ""}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} (${tz})`;
}

export function bashPath(platform = process.platform): string {
  if (platform !== "win32") return "bash";
  for (const p of ["C:/Program Files/Git/usr/bin/bash.exe", "C:/Program Files/Git/bin/bash.exe"]) if (existsSync(p)) return p;
  return "bash";
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** zellij args for a pane next to this one running the fork; zellij picks the split direction (the biggest space), as for a normal new pane. A login shell, so the user's `pi` function applies. */
export function paneArgs(o: { name: string; cwd: string; sessionId: string; bash: string }): string[] {
  // A clean exit closes the pane; after an error it stays as a shell so the message can be read.
  const script = `pi --session ${sq(o.sessionId)}; s=$?; if [ $s -ne 0 ]; then echo; echo "[split] pi exited ($s); this is a normal shell now."; exec bash -l; fi`;
  return ["action", "new-pane", "--near-current-pane", "--close-on-exit", "--name", o.name, "--cwd", o.cwd, "--", o.bash, "-lc", script];
}

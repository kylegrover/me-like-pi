// Pure parts of pi-command-log (extensions/pi-command-log.ts), testable without Pi.

/** The slash command at the start of the editor text ("/model"), or undefined. Never arguments. */
export function commandOf(text: string): string | undefined {
  const m = /^\s*(\/[a-z][\w:.-]*)/i.exec(text);
  if (!m) return undefined;
  // "/Users/..." or "/tmp/x" pasted as a message is a path, not a command.
  return /^\/[\w:.-]+\//.test(text.trimStart()) ? undefined : m[1]!.toLowerCase();
}

export function logLine(cmd: string, project: string, now = new Date()): string {
  return JSON.stringify({ t: now.toISOString(), cmd, project }) + "\n";
}

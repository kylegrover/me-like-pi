// Usage counts from Pi session files: tool calls (main sessions, delegate workers, ask_expert
// runs), extension entries, compactions, model switches, and slash commands from the command
// log written by extensions/pi-command-log.ts. Counts only names, never content.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';

const bump = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };

export function sessionFiles(agentDir, since) {
  const files = [];
  const walk = (d, kind) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f, kind);
      else if (f.endsWith('.jsonl') && statSync(f).mtimeMs >= since) files.push({ file: f, kind });
    }
  };
  for (const [sub, kind] of [['sessions', 'main'], ['delegates', 'delegate'], ['experts', 'expert']]) {
    if (existsSync(join(agentDir, sub))) walk(join(agentDir, sub), kind);
  }
  return files;
}

/** Count usage in session lines. Delegate files start with a copy of the parent: skip it. */
export function countSessions(files, since, read = (f) => readFileSync(f, 'utf8')) {
  const r = { files: files.length, tools: {}, entries: {}, compactions: {}, models: {}, projects: {} };
  for (const { file, kind } of files) {
    let copied = kind === 'delegate';
    for (const line of read(file).split('\n')) {
      if (!line) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'custom' && j.customType === 'delegate-origin') { copied = false; continue; }
      if (copied || (j.timestamp && Date.parse(j.timestamp) < since)) continue;
      if (j.type === 'session' && kind === 'main') bump(r.projects, basename(j.cwd ?? '?'));
      if (j.type === 'custom' || j.type === 'custom_message') bump(r.entries, j.customType);
      if (j.type === 'compaction') bump(r.compactions, j.details?.mode ?? 'pi');
      if (j.type === 'branch_summary') bump(r.compactions, 'tree branch summary');
      if (j.type === 'model_change') bump(r.models, `${j.provider}/${j.modelId}`);
      const m = j.message;
      if (m?.role === 'assistant' && Array.isArray(m.content)) {
        for (const b of m.content) if (b.type === 'toolCall') bump(r.tools, `${kind}:${b.name}`);
      }
    }
  }
  return r;
}

/** Slash commands from the command log (one JSON line per command: { t, cmd, project }). */
export function countCommands(logFile, since, read = (f) => readFileSync(f, 'utf8')) {
  const commands = {};
  let text;
  try { text = read(logFile); } catch { return { commands, logged: false }; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (Date.parse(j.t) >= since && typeof j.cmd === 'string') bump(commands, j.cmd);
  }
  return { commands, logged: true };
}

export function formatReport(days, s, c, top = 25) {
  const list = (o, n = top) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, v]) => `  ${String(v).padStart(7)}  ${k}`).join('\n') || '  (none)';
  return [
    `Pi usage, last ${days} days (${s.files} session files)`,
    `\nSlash commands${c.logged ? '' : ' (no command log yet: enable extensions/pi-command-log.ts)'}:\n${list(c.commands)}`,
    `\nTool calls (main = your sessions, delegate = workers, expert = ask_expert):\n${list(s.tools)}`,
    `\nCompactions:\n${list(s.compactions)}`,
    `\nExtension entries:\n${list(s.entries, 15)}`,
    `\nModel switches:\n${list(s.models, 12)}`,
    `\nNew sessions by project:\n${list(s.projects, 12)}`,
  ].join('\n');
}

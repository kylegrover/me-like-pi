#!/usr/bin/env node
// pi-usage: which commands you run and which tools the agents call.
//
//   node scripts/pi-usage.mjs            # last 30 days
//   node scripts/pi-usage.mjs --days 7
//
// Reads $PI_CODING_AGENT_DIR (default ~/.pi/agent): sessions/, delegates/, experts/ and
// command-log.jsonl (from extensions/pi-command-log.ts). Counts names only, no content.
import { join } from 'node:path';
import { homedir } from 'node:os';
import { countCommands, countSessions, formatReport, sessionFiles } from './lib/pi-usage.mjs';

const args = process.argv.slice(2);
const i = args.indexOf('--days');
const days = i >= 0 ? Number(args[i + 1]) : 30;
if (!Number.isFinite(days) || days <= 0) throw new Error('Invalid --days');
const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
const since = Date.now() - days * 864e5;
const s = countSessions(sessionFiles(agentDir, since), since);
const c = countCommands(join(agentDir, 'command-log.jsonl'), since);
console.log(formatReport(days, s, c));

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type Token = { type: string; raw: string; href?: string; title?: string | null; tokens?: Token[]; items?: Token[] };
export type Lexer = (markdown: string) => Token[];

const drivePath = /^[a-z]:[\\/]/i;
const networkPath = /^[\\/]{2}/;
const scheme = /^[a-z][a-z\d+.-]*:/i;
const controls = /[\p{Cc}]/u;
// Turning an inert relative link into an OS action must not make programs launchable.
const launchable = /\.(?:app|application|bat|cmd|com|desktop|exe|hta|jar|js[e]?|lnk|ms[ci]|pkg|ps1|reg|scr|sh|url|vbs|workflow)$/i;

function localPath(href: string, cwd: string): string | undefined {
  if (!href || href.startsWith("#") || networkPath.test(href) || /[?#]/.test(href)) return;
  let name: string;
  try {
    if (/^file:\/\/\/[^/]/i.test(href)) name = fileURLToPath(href);
    else {
      if (!drivePath.test(href) && scheme.test(href)) return;
      name = decodeURIComponent(href);
    }
  } catch { return; }
  if (controls.test(name) || networkPath.test(name)) return;
  if (process.platform === "win32") {
    if (/[:*?<>|"]/.test(drivePath.test(name) ? name.slice(2) : name)) return;
  } else if (drivePath.test(name)) return;
  return /^~[\\/]/.test(name) ? resolve(homedir(), name.slice(2)) : resolve(cwd, name);
}

function targetFor(href: string, cwd: string): { uri?: string; folder?: string; path: string } | undefined {
  const path = localPath(href, cwd);
  if (!path) return;
  try {
    const real = realpathSync(path);
    if (networkPath.test(real) || launchable.test(extname(real))) return { path };
    const stat = statSync(real);
    if (stat.isDirectory()) return { path, uri: pathToFileURL(real.endsWith(sep) ? real : real + sep).href };
    if (stat.isFile() && (process.platform === "win32" || !(stat.mode & 0o111))) {
      const dir = dirname(real);
      return { path, uri: pathToFileURL(real).href,
        folder: launchable.test(extname(dir)) ? undefined : pathToFileURL(dir.endsWith(sep) ? dir : dir + sep).href };
    }
  } catch { /* missing, not readable, or unsupported: show the path without making it clickable */ }
  return { path };
}

/**
 * Rewrite inline links in aligned paragraphs and simple one-line list items. Marked doesn't
 * report offsets, and child tokens can have prefixes stripped. Only edit verified ranges;
 * never search elsewhere for a raw token that might also occur inside a code example.
 */
export function renderLocalLinks(markdown: string, cwd: string, lex: Lexer): string {
  if (!markdown.includes("](")) return markdown;
  const edits: { at: number; length: number; text: string }[] = [];
  const targets = new Map<string, ReturnType<typeof targetFor>>();
  const collect = (tokens: Token[], source: string, start: number) => {
    const inline = tokens.map(t => t.raw).join("");
    if (inline !== source && inline !== source.trimEnd()) return;
    let at = start;
    for (const token of tokens) {
      const raw = token.raw;
      const from = at;
      at += raw.length;
      if (token.type !== "link" || !token.href || token.title || !raw.startsWith("[") || !raw.endsWith(")") || /[\r\n]/.test(raw)) continue;
      const delimiter = raw.indexOf("](");
      if (delimiter < 0 || delimiter !== raw.lastIndexOf("](")) continue;
      if (!targets.has(token.href)) targets.set(token.href, targetFor(token.href, cwd));
      const target = targets.get(token.href);
      if (!target) continue;
      const label = raw.slice(0, delimiter + 1);
      if (target.uri) {
        // URL serialization can leave parentheses; angle-bracket destinations keep them literal.
        const folder = target.folder ? ` [📁](<${target.folder}>)` : "";
        edits.push({ at: from, length: raw.length, text: `${label}(<${target.uri}>)${folder}` });
      } else {
        const content = raw.slice(1, delimiter);
        const ticks = "`".repeat(1 + Math.max(0, ...[...target.path.matchAll(/`+/g)].map(m => m[0].length)));
        edits.push({ at: from, length: raw.length, text: `${content} (${ticks} ${target.path} ${ticks})` });
      }
    }
  };
  let offset = 0;
  for (const block of lex(markdown)) {
    if (!markdown.startsWith(block.raw, offset)) break;
    const start = offset;
    offset += block.raw.length;
    if (block.type === "paragraph" && block.tokens) collect(block.tokens, block.raw, start);
    if (block.type !== "list") continue;
    let index = 0;
    for (const item of block.items ?? []) {
      if (!block.raw.startsWith(item.raw, index)) break;
      const startItem = start + index;
      index += item.raw.length;
      const line = item.raw.trimEnd();
      const bullet = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(line)?.[0];
      const [child, ...rest] = item.tokens ?? [];
      if (bullet && !/[\r\n]/.test(line) && !rest.length && child?.tokens) {
        collect(child.tokens, line.slice(bullet.length), startItem + bullet.length);
      }
    }
  }
  for (const { at, length, text } of edits.reverse()) markdown = markdown.slice(0, at) + text + markdown.slice(at + length);
  return markdown;
}

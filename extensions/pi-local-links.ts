// Display-only. Pi's fullscreen opener accepts file URLs but doesn't resolve relative Markdown
// targets from the session cwd. Render those links with an extra folder click next to files.
import { createRequire } from "node:module";
import { join } from "node:path";
import { getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderLocalLinks, type Lexer } from "./lib/local-links.ts";

export default function localLinks(pi: ExtensionAPI) {
  const require = createRequire(join(getPackageDir(), "package.json"));
  const fromTui = createRequire(require.resolve("@earendil-works/pi-tui"));
  const { lexer } = fromTui("marked") as { lexer: Lexer };
  let cwd = process.cwd();
  pi.on("session_start", (_event, ctx) => { cwd = ctx.cwd; });
  pi.registerMarkdownTransformer((markdown, { isStreaming }) =>
    isStreaming ? markdown : renderLocalLinks(markdown, cwd, lexer), { messageTypes: ["assistant"] });
}

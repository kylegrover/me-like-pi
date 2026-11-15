import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyToClipboard, SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { SPLIT_TYPE, bashPath, localStamp, markerText, paneArgs, parseSplitArgs, type SplitDetails } from "./lib/split.ts";

// /split [name] [-- note]: fork this session at its current point and open the fork beside it.
//  - Pi's own fork (SessionManager.forkFrom) copies the session into a new one in the same folder.
//  - Both sessions get a marker at the split point. It reaches the model: each side learns that a
//    parallel branch shares the working tree, and which one it is.
//  - Inside zellij the fork opens in a pane next to this one (zellij picks the direction), running `pi --session <id>`. Outside
//    zellij (or if that fails) the command is shown and copied.
// The fork's first request has the same prefix as this one, so it reads the provider's cache.

export default function (pi: ExtensionAPI) {
  pi.registerMessageRenderer<SplitDetails>(SPLIT_TYPE, (message, { outputPad }, theme) => {
    const d = message.details;
    const box = new Box(outputPad, 0, t => theme.bg("customMessageBg", t));
    const other = d ? `${d.side === "original" ? "new branch" : "original"}: ${d.pane ? `pane ${d.pane}, ` : ""}session ${d.otherId.slice(0, 8)}` : "";
    box.addChild(new Text(`${theme.fg("accent", theme.bold("── split here ──"))} ${theme.fg("dim", `${d?.side === "fork" ? "this is the new branch" : "this is the original"} · ${other}${d?.note ? ` · ${d.note}` : ""}`)}`, 0, 0));
    return box;
  });

  pi.registerCommand("split", {
    description: "Fork this session here and open the fork in a zellij pane beside this one (/split [name] [-- note])",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (!ctx.isIdle()) return ctx.ui.notify("split: wait until the agent is idle", "warning");
      const file = ctx.sessionManager.getSessionFile();
      if (!file || !existsSync(file)) return ctx.ui.notify("split: this session isn't saved yet (send a message first)", "warning");
      const { name: given, note } = parseSplitArgs(args);
      const cwd = ctx.sessionManager.getCwd();
      const thisId = ctx.sessionManager.getSessionId();
      const leaf = ctx.sessionManager.getLeafId();
      const at = localStamp();

      // 1. Fork the file as it is now; continue the fork from this session's current position.
      const fork = SessionManager.forkFrom(file, cwd, ctx.sessionManager.getSessionDir());
      if (leaf) fork.branch(leaf);
      const forkId = fork.getSessionId();
      const pane = given ?? `split-${forkId.slice(0, 8)}`;
      const own = ctx.sessionManager.getSessionName();
      if (own) fork.appendSessionInfo(`${own} (split)`);

      // 2. The fork's marker goes in before its pane starts reading the file.
      const forkD: SplitDetails = { side: "fork", thisId: forkId, otherId: thisId, at, note };
      fork.appendCustomMessageEntry(SPLIT_TYPE, markerText(forkD, cwd), true, forkD);

      // 3. Open the pane if in zellij.
      let opened = false, why = "";
      const zellijSession = process.env.ZELLIJ_SESSION_NAME;
      if (zellijSession && process.env.PI_SPLIT_NO_PANE !== "1") {
        try {
          execFileSync(process.env.PI_SPLIT_ZELLIJ || "zellij", paneArgs({ name: pane, cwd, sessionId: forkId, bash: bashPath() }),
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          opened = true;
        } catch (e) { why = ` (zellij: ${String((e as Error).message).split("\n")[0].slice(0, 120)})`; }
      } else why = " (not inside zellij)";

      // 4. This session's marker, through Pi so the live context has it. It doesn't start a turn.
      const ownD: SplitDetails = { side: "original", thisId, otherId: forkId, pane: opened ? pane : undefined, at, note };
      pi.sendMessage({ customType: SPLIT_TYPE, content: markerText(ownD, cwd), display: true, details: ownD });

      const cmd = `pi --session ${forkId}`;
      if (opened) ctx.ui.notify(`split: opened pane "${pane}" with session ${forkId.slice(0, 8)}`, "info");
      else {
        let copied = "";
        try { await copyToClipboard(cmd); copied = " (copied)"; } catch {}
        ctx.ui.notify(`split: fork saved${why}. Open it in another terminal here: ${cmd}${copied}`, "info");
      }
    },
  });
}

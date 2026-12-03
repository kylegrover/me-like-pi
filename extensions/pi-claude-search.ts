// Retired 12-03: Claude search is now `web_search` with provider: "claude" (pi-codex-search-pilot.ts).
// Kept as an empty extension so device settings that still list this file load cleanly.
// Remove it from settings on each device during catch-up, then delete this file.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function claudeSearch(_pi: ExtensionAPI) {}

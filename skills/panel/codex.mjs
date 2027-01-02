import { packetAdapter } from "./packet.mjs";

const flags = [
  "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules",
  "--no-read-memories", "--no-subagents", "--skip-git-repo-check", "--sandbox", "read-only",
  "--web-search", "disabled", "-c", "project_doc_max_bytes=0", "-c", "approval_policy=never",
  "--enable", "skip_host_skill_discovery",
  ...["shell_tool", "unified_exec", "view_image_tool", "apps", "plugins", "hooks", "browser_use",
    "computer_use", "image_generation", "multi_agent_v2", "code_mode", "memories", "request_permissions_tool"]
    .flatMap((feature) => ["--disable", feature]),
];

function decode(stdout) {
  const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
  const end = events.at(-1);
  if (events[0]?.type !== "thread.started" || events[1]?.type !== "turn.started" ||
      end?.type !== "turn.completed") throw new Error();
  let text;
  for (const { type, item } of events.slice(2, -1)) {
    if (!["item.started", "item.completed"].includes(type) ||
        !["reasoning", "agent_message"].includes(item.type)) throw new Error();
    if (type === "item.completed" && item.type === "agent_message" && item.phase !== "commentary") {
      text = item.text;
    }
  }
  if (typeof text !== "string" || !text.trim()) throw new Error();
  const usage = Object.fromEntries(["input_tokens", "cached_input_tokens", "output_tokens"].map((key) => {
    const n = end.usage?.[key];
    return [key, Number.isSafeInteger(n) && n >= 0 ? n : "unknown"];
  }));
  return { text, usage };
}

export const codex = packetAdapter({
  provider: "codex", flags, versionPattern: /^codex-cli [\d.]+$/, decode, stdin: ["-"],
});

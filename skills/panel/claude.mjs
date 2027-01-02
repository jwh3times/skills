import { packetAdapter } from "./packet.mjs";

const flags = [
  "--print", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
  "--safe-mode", "--restricted", "--tools=", "--strict-mcp-config", "--no-chrome",
  "--disable-slash-commands", "--permission-mode", "dontAsk",
];

function classifyError(stdout) {
  return /"error"\s*:\s*"authentication_failed"/.test(stdout) ? "authentication" : "provider";
}

function decode(stdout, { model, effort }) {
  const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
  const init = events[0];
  const end = events.at(-1);
  if (init.type !== "system" || init.subtype !== "init" ||
      ![init.tools, init.mcp_servers, init.plugins, init.skills].every((a) => Array.isArray(a) && !a.length)) {
    throw new Error();
  }
  const replies = events.slice(1, -1).filter((event) => event.type !== "rate_limit_event");
  if (!replies.length || replies.some(({ type, message, error }) => type !== "assistant" || error ||
      message.model !== init.model ||
      !message.content.every((block) => ["text", "thinking", "redacted_thinking"].includes(block.type)))) {
    throw new Error();
  }
  if (end.type !== "result" || end.subtype !== "success" || end.is_error !== false ||
      end.stop_reason !== "end_turn" || typeof end.result !== "string") throw new Error();
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : "unknown";
  const usage = {
    input_tokens: count(end.usage?.input_tokens),
    cached_input_tokens: count(end.usage?.cache_read_input_tokens),
    output_tokens: count(end.usage?.output_tokens),
  };
  if (typeof init.model !== "string" || !/^[a-z0-9][a-z0-9.-]*$/.test(init.model)) throw new Error();
  const observed = {
    model: init.model,
    effort: ["low", "medium", "high", "xhigh", "max"].includes(init.effort) ? init.effort : "unknown",
  };
  const alias = ["sonnet", "opus", "haiku", "fable"].includes(model) && init.model.startsWith("claude-" + model + "-");
  if ((model !== "default" && model !== init.model && !alias) ||
      (observed.effort !== "unknown" && observed.effort !== effort)) {
    return { failure: "settings mismatch", observed, usage };
  }
  return { text: end.result, usage, observed };
}

export const claude = packetAdapter({
  provider: "claude", flags, versionPattern: /^\d+\.\d+\.\d+ \(Claude Code\)$/, decode, classifyError,
});

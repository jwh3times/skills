import { relative } from "node:path";
import { agyFlags } from "./discovery.mjs";
import { packetAdapter } from "./packet.mjs";

const policy = {
  settings: JSON.stringify({
    toolPermission: "strict",
    permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)"] },
  }),
  agent: `---
name: panel-packet
description: Respond using only the supplied packet
tools: []
mainAgent: true
subagent: false
commandExecutionPolicy: off
---
Use only the packet supplied on standard input.
`,
};

function encode(input) {
  return JSON.stringify({ event: "user", message: { content: JSON.stringify(input) } }) + "\n";
}

function classifyError(stdout, stderr) {
  if (/"code"\s*:\s*"UNAUTHENTICATED"/.test(stdout) || /\b(not logged in|unauthenticated)\b/i.test(stderr)) {
    return "authentication";
  }
}

function decode(stdout, { model, effort }, cwd) {
  const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
  const { init } = events[0];
  const end = events.at(-1);
  const { result } = end;
  if (events[0].event !== "init" || init.permission_mode !== "strict" || relative(cwd, init.cwd) ||
      !Array.isArray(init.tools) || init.tools.length ||
      end.event !== "result" || result.status !== "SUCCESS" || result.num_turns !== 1 ||
      typeof result.response !== "string") throw new Error();
  for (const { event, step_update: step } of events.slice(1, -1)) {
    if (event !== "step_update" || !["user_input", "agent_response"].includes(step.step_type) ||
        !["ACTIVE", "DONE"].includes(step.state)) throw new Error();
  }
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : "unknown";
  const usage = {
    input_tokens: count(result.usage?.input_tokens),
    cached_input_tokens: count(result.usage?.cache_read_tokens),
    output_tokens: count(result.usage?.output_tokens),
  };
  const observed = {
    model: typeof init.model === "string" && /^[a-z0-9][\w.-]*$/i.test(init.model) ? init.model : "unknown",
    effort: ["none", "low", "medium", "high", "xhigh", "max"].includes(init.effort) ? init.effort : "unknown",
  };
  if ((model !== "default" && init.model !== undefined && init.model !== model) ||
      (init.effort !== undefined && init.effort !== effort)) {
    return { failure: "settings mismatch", observed, usage };
  }
  return { text: result.response, observed, usage };
}

export const antigravity = packetAdapter({
  provider: "antigravity", command: "agy", versionPattern: /^\d+\.\d+\.\d+$/,
  flags: agyFlags,
  policy, encode, decode, classifyError,
});

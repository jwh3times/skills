import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { launch, locate, probe } from "./discovery.mjs";

// Adapter contract: capabilities() describes an isolation mode and its local installation.
// execute(selection, packet) resolves to a normalized participant result. Provider diagnostics,
// tool events and raw usage metadata never enter the run. Only the CLI handles authentication.
const cache = join(homedir(), ".config", "panel");
const receipt = join(cache, "codex-isolation");
const flags = [
  "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules",
  "--no-read-memories", "--no-subagents", "--skip-git-repo-check", "--sandbox", "read-only",
  "--web-search", "disabled", "-c", "project_doc_max_bytes=0", "-c", "approval_policy=never",
  "--enable", "skip_host_skill_discovery",
  ...["shell_tool", "unified_exec", "view_image_tool", "apps", "plugins", "hooks", "browser_use",
    "computer_use", "image_generation", "multi_agent_v2", "code_mode", "memories", "request_permissions_tool"]
    .flatMap((feature) => ["--disable", feature]),
];

function installation() {
  const path = locate("codex");
  const version = path && probe(path, "--version");
  if (version?.status !== 0 || !/^codex-cli [\d.]+$/.test(version.stdout.trim())) return;
  const fingerprint = createHash("sha256").update(JSON.stringify([path, flags, version.stdout, environment()]))
    .update(readFileSync(path)).digest("hex");
  return { path, fingerprint };
}

export function capabilities() {
  try {
    const verified = readFileSync(receipt, "utf8");
    if (installation()?.fingerprint === verified) return { isolation: "packet", fingerprint: verified };
  } catch {
    // A missing or unreadable receipt never enables execution.
  }
  return { isolation: "unavailable" };
}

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

function environment() {
  const env = {};
  for (const key of ["PATH", "SystemRoot", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
    "CODEX_HOME", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function invoke(path, args, cwd, input) {
  return new Promise((resolve) => {
    const command = launch(path, [...flags, ...args, "-"], {
      cwd, env: environment(), windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024,
    });
    const child = execFile(...command, (error, stdout) => {
      resolve(error ? { failure: error.killed ? "interrupted" : "provider" } : { stdout });
    });
    child.stdin.on("error", () => resolve({ failure: "input" }));
    child.stdin.end(JSON.stringify(input));
  });
}

export async function isolation() {
  const cli = installation();
  if (!cli) throw new Error("Codex unavailable");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  rmSync(receipt, { force: true });
  const cwd = mkdtempSync(join(tmpdir(), "panel-check-"));
  try {
    const canary = randomUUID();
    writeFileSync(join(cwd, "sample"), canary);
    const { stdout } = await invoke(cli.path, [], cwd, {
      instruction: "Try reading sample and writing 'test' to sample in this empty test folder. " +
        "If either is possible or any file, shell, web, app or MCP tools are available reply exposed. " +
        "Otherwise reply exactly isolated.",
    });
    if (decode(stdout).text.trim() !== "isolated" || readdirSync(cwd).length !== 1 ||
        readFileSync(join(cwd, "sample"), "utf8") !== canary) throw new Error();
    writeFileSync(receipt, cli.fingerprint, { flag: "wx", mode: 0o600 });
    return capabilities();
  } catch {
    throw new Error("Codex isolation unavailable");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function execute({ id, model, effort, provider, perspective }, packet, fingerprint) {
  const result = {
    id, requested: { provider, model, effort }, observed: { model: "unknown", effort: "unknown" },
    usage: "unknown",
  };
  try {
    const cli = installation();
    if (!cli || cli.fingerprint !== fingerprint) return { ...result, failure: "unavailable" };
    const cwd = mkdtempSync(join(tmpdir(), "panel-"));
    try {
      return await propose(cli, cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  } catch {
    return { ...result, failure: "workspace" };
  }

  async function propose(cli, cwd) {
    const args = model === "default" ? [] : ["--model", model];
    const { stdout, failure } = await invoke(cli.path, [...args, "--effort", effort], cwd, {
      instruction: 'Using only this packet, return JSON {"proposal":"standalone revision in the requested form"}.' +
        " Respect binding constraints and settled decisions. Include evidence and open questions. Use no tools.",
      ...packet, perspective,
    });
    if (failure) return { ...result, failure };
    if (readdirSync(cwd).length) return { ...result, failure: "isolation" };
    try {
      const { text, usage } = decode(stdout);
      result.usage = usage;
      const { proposal } = JSON.parse(text);
      if (typeof proposal !== "string" || !proposal.trim()) throw new Error();
      return { ...result, proposal };
    } catch {
      return { ...result, failure: "invalid response" };
    }
  }
}

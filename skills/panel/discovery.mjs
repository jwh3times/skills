import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const windows = process.platform === "win32";
const commands = { codex: "codex", claude: "claude", antigravity: "agy" };
export const providers = Object.keys(commands);

// Only search explicit absolute PATH entries. Never implicitly search the current repository.
export function locate(command) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    for (const suffix of windows ? [".exe", ".cmd"] : [""]) {
      const path = join(dir, command + suffix);
      try {
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) return path;
      } catch {
        // Not executable here.
      }
    }
  }
}

// Fixed informational arguments only. Keep all raw output (including stderr) private.
export function launch(path, args, options) {
  if (!windows || !path.endsWith(".cmd")) return [path, args, options];
  // Never put prompt text or free-form arguments on a cmd.exe command line.
  if (args.some((arg) => !/^[\w./:=-]+$/.test(arg))) throw new Error("Unsafe provider argument");
  return [join(process.env.SystemRoot, "System32", "cmd.exe"),
    ["/d", "/v:off", "/s", "/c", '""%PANEL_COMMAND%" ' + args.join(" ") + '"'],
    { ...options, windowsVerbatimArguments: true, env: { ...(options.env ?? process.env), PANEL_COMMAND: path } }];
}

export function probe(path, ...args) {
  const options = {
    cwd: homedir(), encoding: "utf8", timeout: 5000, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  };
  const result = spawnSync(...launch(path, args, options));
  return result.error ? null : result;
}

function authentication(provider, path) {
  if (provider === "codex") {
    const result = probe(path, "login", "status");
    if (result?.status === 0) return "authenticated";
    if (result?.status === 1 && /not logged in/i.test(result.stdout + result.stderr)) return "unauthenticated";
  }
  if (provider === "claude") {
    const result = probe(path, "auth", "status", "--json");
    try {
      const { loggedIn } = JSON.parse(result.stdout);
      if (loggedIn === false) return "unauthenticated";
      if (loggedIn === true && result.status === 0) return "authenticated";
    } catch {
      // Older versions may have no structured status.
    }
  }
  return "unknown";
}

function choices(help, option) {
  if (option === "--effort") {
    const levels = help.match(/^\s*--effort <level>[^\r\n(]*\s*\(([a-z]+(?:, [a-z]+)+)\)/m);
    if (levels) return levels[1].split(", ");
  }
  const line = help.replace(/\r?\n\s+(?=[[(](?:choices|possible values):)/gi, " ")
    .split(/\r?\n/).find((s) => s.trimStart().replace(/^-[a-z],\s+/i, "").startsWith(option + " "));
  const list = line?.match(/(?:choices|possible values): ([\w., "'-]+)[\])]/i);
  return list ? list[1].replace(/["' ]/g, "").split(",") : "unknown";
}

export const agyFlags = ["--input-format", "stream-json", "--output-format", "stream-json", "--no-server",
  "--disable-slash-commands", "--settings", "policy.json", "--agent", "panel-packet"];

function agyCapabilities(path, help) {
  const lines = help.split(/\r?\n/).map((line) => line.trim());
  const option = (name) => lines.find((line) => line.startsWith(name + " "));
  const format = (name) => /\bstream-json\b/.test(option(name)) ? "stream-json" : "unknown";
  const input = format("--input-format");
  const output = format("--output-format");
  const efforts = option("--effort")?.match(/\(([a-z]+(?:\|[a-z]+)+)\)/)?.[1].split("|") ?? "unknown";
  const list = option("models") && probe(path, "models");
  const ids = list?.status === 0 ? list.stdout.split(/\r?\n/)
    .map((line) => line.match(/^([a-z0-9][\w.-]*)\t\S/i)?.[1]).filter(Boolean) : [];
  const models = ids.length ? ids : choices(help, "--model");
  const packet = input === "stream-json" && output === "stream-json" &&
    ["--model", ...agyFlags.filter((flag) => flag.startsWith("--"))].every(option);
  return { input, output, models, efforts, packet };
}

export function discover() {
  return Object.fromEntries(providers.map((provider) => {
    const path = locate(commands[provider]);
    const result = path && probe(path, "--help");
    const help = result?.status === 0 ? result.stdout : "";
    return [provider, {
      installed: Boolean(path), adapter: "unavailable",
      auth: help ? authentication(provider, path) : "unknown",
      models: choices(help, "--model"), efforts: choices(help, "--effort"),
      ...(provider === "antigravity" && agyCapabilities(path, help)),
    }];
  }));
}

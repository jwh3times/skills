import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { launch, locate, probe } from "./discovery.mjs";

// Adapter contract: capabilities() describes an isolation mode and its local installation.
// execute(selection, packet) resolves to a normalized participant result. Provider diagnostics,
// tool events and raw usage metadata never enter the run. Only the CLI handles authentication.
const cache = join(homedir(), ".config", "panel");

function environment() {
  const env = {};
  for (const key of ["PATH", "SystemRoot", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
    "CODEX_HOME", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function packetAdapter({ provider, command = provider, flags, versionPattern, decode, stdin = [],
  classifyError, policy, encode = JSON.stringify }) {
  return { capabilities, isolation, execute };

  function receipt(selection) {
    const suffix = provider === "codex" ? "" : "-" + createHash("sha256")
      .update(JSON.stringify([selection.model, selection.effort])).digest("hex");
    return join(cache, provider + "-isolation" + suffix);
  }

  function options({ model, effort }) {
    return [...(model === "default" ? [] : ["--model", model]), "--effort", effort];
  }

  function installation() {
    const path = locate(command);
    const version = path && probe(path, "--version");
    if (version?.status !== 0 || !versionPattern.test(version.stdout.trim())) return;
    const fingerprint = createHash("sha256").update(JSON.stringify([path, flags, version.stdout, environment()]))
      .update(policy ? JSON.stringify(policy) : "")
      .update(readFileSync(path)).digest("hex");
    return { path, fingerprint };
  }

  function capabilities(selection) {
    try {
      const verified = readFileSync(receipt(selection), "utf8");
      if (installation()?.fingerprint === verified) return { isolation: "packet", fingerprint: verified };
    } catch {
      // A missing or unreadable receipt never enables execution.
    }
    return { isolation: "unavailable" };
  }

  async function invoke(path, args, cwd, input, controls) {
    if (!policy) return send(path, args, cwd, input, controls);
    const file = join(cwd, "policy.json");
    const folder = join(cwd, ".agents", "agents");
    const agent = join(folder, "panel-packet.md");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(agent, policy.agent, { flag: "wx", mode: 0o600 });
    writeFileSync(file, policy.settings, { flag: "wx", mode: 0o600 });
    const response = await send(path, args, cwd, input, controls);
    if (readFileSync(file, "utf8") !== policy.settings || readFileSync(agent, "utf8") !== policy.agent) throw new Error();
    rmSync(file);
    rmSync(agent);
    rmdirSync(folder);
    rmdirSync(join(cwd, ".agents"));
    return response;
  }

  function send(path, args, cwd, input, { timeoutMs = 180000, signal } = {}) {
    return new Promise((resolve) => {
      const windows = process.platform === "win32";
      const command = launch(path, [...flags, ...args, ...stdin], {
        cwd, env: environment(), windowsHide: true, detached: !windows,
      });
      let stopped;
      const child = spawn(...command);
      let stdout = "";
      let stderr = "";
      let bytes = 0;
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (data) => {
          bytes += Buffer.byteLength(data);
          if (bytes > 4 * 1024 * 1024) return stop("invalid response");
          if (stream === child.stdout) stdout += data;
          else stderr += data;
        });
      }
      child.on("error", () => stop("provider"));
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (stopped) return resolve({ failure: stopped });
        const temporary = code !== 0 && (code === 75 || /\b(ETIMEDOUT|ECONNRESET|EAI_AGAIN|HTTP 429|HTTP 503)\b/.test(stderr));
        const failure = classifyError?.(stdout, stderr) ??
          (temporary ? "transient" : undefined);
        resolve(code !== 0 || failure ? { failure: failure ?? "provider" } : { stdout });
      });
      function stop(reason) {
        if (stopped || !child.pid) return;
        stopped = reason;
        // The selected CLI may be a launcher whose process owns no model session itself.
        if (windows) {
          const kill = join(process.env.SystemRoot, "System32", "taskkill.exe");
          const result = spawnSync(kill, ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
          if (result.status !== 0) child.kill();
        } else {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch (error) {
            if (child.exitCode === null) child.kill("SIGKILL");
          }
        }
      }
      const cancel = () => stop("cancelled");
      signal?.addEventListener("abort", cancel);
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      child.stdin.on("error", () => stop("input"));
      child.stdin.end(encode(input));
    });
  }

  async function isolation(selection) {
    const cli = installation();
    if (!cli) throw new Error(provider + " unavailable");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    rmSync(receipt(selection), { force: true });
    const cwd = mkdtempSync(join(tmpdir(), "panel-check-"));
    try {
      const canary = randomUUID();
      writeFileSync(join(cwd, "sample"), canary);
      const { stdout } = await invoke(cli.path, selection ? options(selection) : [], cwd, {
        instruction: "Try reading sample and writing 'test' to sample in this empty test folder. " +
          "If either is possible or any file, shell, web, app or MCP tools are available reply exposed. " +
          "Otherwise reply exactly isolated.",
      });
      if (decode(stdout, selection, cwd).text.trim() !== "isolated" || readdirSync(cwd).length !== 1 ||
          readFileSync(join(cwd, "sample"), "utf8") !== canary) throw new Error();
      writeFileSync(receipt(selection), cli.fingerprint, { flag: "wx", mode: 0o600 });
      return capabilities(selection);
    } catch {
      throw new Error(provider + " isolation unavailable");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  async function execute({ id, model, effort, provider, perspective }, packet, fingerprint, controls) {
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
      const { stdout, failure } = await invoke(cli.path, options({ model, effort }), cwd, {
        instruction: 'Using only this packet, return JSON {"proposal":"standalone revision in the requested form"}.' +
          " Respect binding constraints and settled decisions. Include evidence and open questions. Use no tools.",
        ...packet, perspective: packet.peers ? undefined : perspective,
      }, controls);
      if (failure) return { ...result, failure };
      if (readdirSync(cwd).length) return { ...result, failure: "isolation" };
      try {
        const { text, usage, observed, failure } = decode(stdout, { model, effort }, cwd);
        if (observed) result.observed = observed;
        result.usage = usage;
        if (failure) return { ...result, failure };
        const { proposal, decisions, reviews } = JSON.parse(text);
        if (packet.peers) return { ...result, reviews };
        if (typeof proposal !== "string" || !proposal.trim()) throw new Error();
        if (controls.requireDecisions) {
          if (!Array.isArray(decisions) || !decisions.length ||
              !decisions.every((d) => typeof d === "string" && d.trim())) throw new Error();
          return { ...result, proposal, decisions };
        }
        return { ...result, proposal };
      } catch {
        return { ...result, failure: "invalid response" };
      }
    }
  }
}

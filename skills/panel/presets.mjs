import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { discover, providers } from "./discovery.mjs";
import { codex } from "./codex.mjs";
import { claude } from "./claude.mjs";
import { antigravity } from "./antigravity.mjs";

export const adapters = { codex, claude, antigravity };

const config = join(homedir(), ".config", "panel", "presets.json");
const weights = { alignment: 25, feasibility: 20, simplicity: 15, completeness: 15,
  risks: 10, originality: 10, clarity: 5 };
const defaults = {
  quick: { count: 2, limit: 5, effort: "medium" },
  balanced: { count: 3, limit: 5, effort: "high" },
  thorough: { count: 3, limit: 5, effort: "highest" },
};
const modes = Object.keys(defaults);
const levels = ["minimal", "low", "medium", "high", "xhigh", "max"];

function highest({ efforts }) {
  return levels.findLast((level) => efforts.includes(level)) ?? "highest";
}

function propose(inventory) {
  const eligible = providers.filter((p) => inventory[p].installed && inventory[p].auth !== "unauthenticated");
  return Object.fromEntries(modes.map((mode) => {
    const { count, effort } = defaults[mode];
    const compatible = eligible.filter((p) => {
      const { efforts } = inventory[p];
      return effort === "highest" || efforts === "unknown" || efforts.includes(effort);
    });
    const pool = compatible.length ? compatible : eligible.length ? eligible : providers;
    const participants = Array.from({ length: count }, (_, i) => {
      const provider = pool[i % pool.length];
      return { provider, model: "default", effort: effort === "highest" ? highest(inventory[provider]) : effort };
    });
    return [mode, { participants, weights, synthesizer: "invoker", rebuttal: false, trustedCalls: 0 }];
  }));
}

function read(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function requireValid(valid) {
  if (!valid) throw new Error("Invalid panel settings or request");
}

function fields(value, allowed, exact = false) {
  requireValid(value && typeof value === "object" && !Array.isArray(value));
  const keys = Object.keys(value);
  requireValid(keys.every((key) => allowed.includes(key)) && (!exact || keys.length === allowed.length));
}

const options = ["participants", "weights", "synthesizer", "rebuttal"];

function validate(mode, preset, complete = true) {
  fields(preset, complete ? [...options, "trustedCalls"] : options, complete);
  if (complete) requireValid(Number.isSafeInteger(preset.trustedCalls) && preset.trustedCalls >= 0);
  if ("participants" in preset) {
    const list = preset.participants;
    const { count, limit } = defaults[mode];
    requireValid(Array.isArray(list) && list.length >= count && list.length <= limit);
    list.forEach(validateSelection);
  }
  if ("synthesizer" in preset && preset.synthesizer !== "invoker") validateSelection(preset.synthesizer);
  if ("rebuttal" in preset) {
    requireValid(typeof preset.rebuttal === "boolean" && (!preset.rebuttal || mode === "thorough"));
  }
  if ("weights" in preset) {
    fields(preset.weights, Object.keys(weights), true);
    const values = Object.values(preset.weights);
    const total = values.reduce((sum, value) => sum + value, 0);
    requireValid(values.every((n) => Number.isFinite(n) && n >= 0) && Number.isFinite(total) && total > 0);
  }
}

function validateSelection(selection) {
  fields(selection, ["provider", "model", "effort"], true);
  requireValid(providers.includes(selection.provider) && typeof selection.model === "string" &&
    /^[a-zA-Z0-9][\w./:-]*$/.test(selection.model) && ([...levels, "highest"].includes(selection.effort) ||
      (selection.provider === "antigravity" && selection.effort === "none")));
}

function support({ provider, model, effort }, inventory) {
  const { installed, auth, models, efforts } = inventory[provider];
  if (!installed || auth === "unauthenticated") return "unavailable";
  if (model !== "default" && models !== "unknown" && !models.includes(model)) return "unsupported model";
  if (effort !== "highest" && efforts !== "unknown" && !efforts.includes(effort)) return "unsupported effort";
  // Lists alone do not establish that this pair works together.
  return "unknown";
}

function eligible(selection, inventory) {
  const info = inventory[selection.provider];
  if (selection.provider !== "antigravity") return info.auth === "authenticated";
  return info.packet && Array.isArray(info.efforts) && info.efforts.includes(selection.effort) &&
    (selection.model === "default" || (Array.isArray(info.models) && info.models.includes(selection.model)));
}

export function checkPair(provider, model, effort) {
  const selection = { provider, model, effort };
  validateSelection(selection);
  const inventory = discover();
  requireValid(eligible(selection, inventory) && effort !== "highest" &&
    support(selection, inventory) === "unknown");
  return adapters[provider].isolation(selection);
}

export function participantId(index) {
  return "p" + (index + 1);
}

function resolveAdapters(inventory, participants) {
  const capabilities = {};
  for (const [i, p] of participants.entries()) {
    const info = inventory[p.provider];
    if (!eligible(p, inventory) || !adapters[p.provider]) continue;
    const capability = adapters[p.provider].capabilities(p);
    capabilities[participantId(i)] = capability;
    if (capability.isolation === "packet") info.adapter = "packet";
  }
  return capabilities;
}

export function setup(file, selections, mode = "quick") {
  const inventory = discover();
  const source = file ?? (existsSync(config) ? config : undefined);
  const presets = source ? read(source) : propose(inventory);
  fields(presets, modes, true);
  const statuses = {};
  for (const mode of modes) {
    validate(mode, presets[mode]);
    const { participants, synthesizer } = presets[mode];
    statuses[mode] = participants.map((p) => support(p, inventory));
    if (synthesizer !== "invoker") statuses[mode].push(support(synthesizer, inventory));
  }
  const version = createHash("sha256").update(JSON.stringify(presets)).digest("hex");
  const capabilities = resolveAdapters(inventory, selections ?? presets[mode].participants);
  return { providers: inventory, presets, version, saved: source === config, support: statuses, capabilities };
}

export function save(version, file) {
  const reviewed = setup(file);
  if (reviewed.version !== version) throw new Error("Settings changed. Repeat setup.");
  if (Object.values(reviewed.support).flat().some((s) => s.startsWith("unsupported"))) {
    throw new Error("Unsupported selection. Repeat setup.");
  }
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  const pending = config + "." + randomUUID();
  writeFileSync(pending, JSON.stringify(reviewed.presets, null, 2), { flag: "wx", mode: 0o600 });
  renameSync(pending, config);
  return { version };
}

function schedule(mode, { participants, synthesizer, rebuttal }) {
  const authors = participants.map(({ id }) => id);
  const synthesis = synthesizer === "invoker" ? ["invoker"] : ["synthesizer"];
  const stages = [];
  function add(stage, recipients, ...peerContext) {
    stages.push({ stage, recipients, peerContext, runnable: false });
  }
  add("proposals", authors);
  const material = ["proposals"];
  if (mode !== "quick") {
    add("cross-review", authors, "other proposals");
    material.push("critiques");
    if (rebuttal) {
      add("rebuttal", authors, "critiques of own proposal");
      material.push("rebuttals");
    }
  }
  add("synthesis", synthesis, ...material);
  const correction = Number(mode !== "quick");
  if (correction) add("final-review", authors, "proposals", "synthesis");
  const planned = stages.reduce((sum, stage) => sum + stage.recipients.length, 0);
  if (correction) {
    add("correction", synthesis, ...material, "synthesis", "final reviews");
  }
  const retries = planned + correction;
  return { stages, calls: { planned, correction, retries, maximum: retries * 2 } };
}

export function preflight(record, file) {
  const request = file ? read(file) : {};
  fields(request, ["mode", "share", "timeoutMs", ...options]);
  const { mode = "balanced", share = {}, timeoutMs = 180000, ...overrides } = request;
  requireValid(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647);
  requireValid(modes.includes(mode));
  fields(share, ["brief", "peers"]);
  for (const list of Object.values(share)) {
    requireValid(Array.isArray(list) && list.every((p) => [...providers, "invoker"].includes(p)));
  }
  validate(mode, overrides, false);
  const { presets, saved, providers: inventory, capabilities } =
    setup(undefined, overrides.participants, mode);
  const preset = { ...presets[mode], ...overrides };
  const { synthesizer, weights, trustedCalls } = preset;
  const participants = preset.participants.map((p, i) => ({
    ...p, id: participantId(i), perspective: record.perspectives[i],
  }));
  requireValid(record.perspectives.length <= participants.length);
  const statuses = Object.fromEntries(participants.map((p) => [p.id, support(p, inventory)]));
  if (synthesizer !== "invoker") statuses.synthesizer = support(synthesizer, inventory);
  const { stages, calls } = schedule(mode, { ...preset, participants });
  const authors = participants.map((p) => p.provider);
  const writer = synthesizer === "invoker" ? "invoker" : synthesizer.provider;
  const brief = [...new Set(writer === "invoker" ? authors : [...authors, writer])];
  const peers = mode === "quick" ? [writer] : [...new Set([...authors, writer])];
  const missingSharing = {
    brief: brief.filter((p) => !share.brief?.includes(p)),
    peers: peers.filter((p) => !share.peers?.includes(p)),
  };
  const total = Object.values(weights).reduce((sum, value) => sum + value, 0);
  const sharingApproved = !missingSharing.brief.length && !missingSharing.peers.length;
  const runnable = sharingApproved && synthesizer === "invoker" &&
    participants.every((p) => capabilities[p.id]?.isolation === "packet" &&
      p.effort !== "highest" && statuses[p.id] === "unknown");
  if (runnable) stages[0].runnable = true;
  if (runnable && mode !== "quick") stages[1].runnable = true;
  const plan = {
    runId: record.runId, version: record.version, mode, providers: inventory,
    participants,
    synthesizer, weights: Object.fromEntries(Object.entries(weights).map(([key, value]) => [key, value / total])),
    stages, calls, support: statuses, recipients: { brief, peers }, missingSharing,
    sharingApproved, capabilities,
    executionConfirmation: !saved || Object.keys(overrides).length > 0 || calls.maximum > Math.min(trustedCalls, 20),
    timeoutMs, runnable,
  };
  const approval = createHash("sha256").update(JSON.stringify([plan, record])).digest("hex");
  return { ...plan, approval };
}

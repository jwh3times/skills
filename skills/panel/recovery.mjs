import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adapters } from "./presets.mjs";
import { anonymity, assess, assignment, compare, proposalInstruction, reviewPacket } from "./scoring.mjs";

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function load(path) {
  if (!existsSync(path)) return;
  const { checksum, ...data } = JSON.parse(readFileSync(path, "utf8"));
  if (checksum !== digest(data)) throw new Error("Unverified panel record. Start a new run.");
  return data;
}

export function saveStage(path, data) {
  const pending = path + "." + randomUUID();
  const record = { ...data, checksum: digest(data) };
  writeFileSync(pending, JSON.stringify(record, null, 2), { flag: "wx", mode: 0o600, flush: true });
  renameSync(pending, path);
  return record;
}

// A hard link publishes an already complete owner record exclusively. Never remove or
// overwrite a claim: contenders recovering the same dead owner race on the same next slot.
function writer(dir, acquire) {
  let slot = join(dir, "writer");
  while (existsSync(slot)) {
    const { pid, token } = JSON.parse(readFileSync(slot, "utf8"));
    slot = join(dir, token);
    if (existsSync(slot + ".done")) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") continue;
      throw error;
    }
    if (acquire) throw new Error("Panel already running");
    return slot;
  }
  if (!acquire) return;
  const token = randomUUID();
  const next = join(dir, token);
  const pending = next + ".tmp";
  writeFileSync(pending, JSON.stringify({ pid: process.pid, token }), { flag: "wx", mode: 0o600 });
  try {
    linkSync(pending, slot);
    return next;
  } finally {
    rmSync(pending);
  }
}

export function cancel(dir) {
  const owner = writer(dir, false);
  if (!owner) throw new Error("No active panel");
  writeFileSync(owner + ".cancel", "", { mode: 0o600 });
  return { cancellationRequested: true };
}

export async function exclusive(dir, action) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owner = writer(dir, true);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const timer = setInterval(() => {
    if (existsSync(owner + ".cancel")) stop();
  }, 100);
  try {
    return await action(controller.signal);
  } finally {
    clearInterval(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    writeFileSync(owner + ".done", "", { mode: 0o600 });
  }
}

function dependencies(plan, participant) {
  const inputs = [plan.runId, plan.version, participant, plan.capabilities[participant.id]];
  if (plan.mode !== "quick") inputs.push(proposalInstruction);
  return digest(inputs);
}

export function proposals(dir, record) {
  const prior = load(join(dir, "proposals.json"));
  if (prior && (prior.plan.runId !== record.runId || prior.plan.version !== record.version)) {
    throw new Error("Panel inputs changed. Confirm a new brief.");
  }
  return prior;
}

function synthesisDependencies(plan, results) {
  return digest([plan.synthesizer, plan.weights, plan.participants.map((p) => dependencies(plan, p)), results]);
}

export async function dispatch(dir, record, plan, resume, approval, signal) {
  const prior = proposals(dir, record);
  if (prior && !resume) throw new Error("Use resume for an existing panel.");
  if (prior && prior.plan.mode !== plan.mode) throw new Error("Confirm a new run to change mode.");
  const peer = plan.mode !== "quick";
  const results = plan.participants.map((participant, i) => {
    const result = prior?.results[i];
    if (result?.proposal && result.id === participant.id &&
        dependencies(prior.plan, prior.plan.participants[i]) === dependencies(plan, participant)) return result;
    return null;
  });
  const reuse = results.filter(Boolean).map((r) => r.id);
  const invalidated = (prior?.results ?? []).filter((r) => r?.proposal && !reuse.includes(r.id)).map((r) => r.id);
  const finalPath = join(dir, "synthesis.json");
  const final = load(finalPath);
  const complete = final && prior && final.dependencies === synthesisDependencies(plan, prior.results);
  const repeat = complete ? [] : plan.participants.map((p) => p.id).filter((id) => !reuse.includes(id));
  if (final && !complete) invalidated.push("synthesis");
  const expected = resume ? digest([plan.approval, prior, final]) : plan.approval;
  const attempts = prior?.attempts ?? [];
  const reviewKey = () => digest([plan.participants.map((p) => dependencies(plan, p)),
    results.map((r) => r?.proposal ? [r.id, r.proposal, r.decisions] : null)]);
  const round = peer ? { anonymity } : {};
  function reusable() {
    return prior?.reviewKey === reviewKey() ? prior.reviews : [];
  }
  const reviewRepeat = peer ? plan.participants.filter((_, i) => !reusable()[i]?.assessments) : [];
  if (!signal && writer(dir, false)) throw new Error("Panel already running");
  for (const attempt of attempts) {
    if (attempt.status === "running") attempt.status = "interrupted";
  }
  if (!approval && resume) {
    return { plan, repeat, reuse, invalidated, failures: prior?.results.filter((r) => r?.failure),
      attempts, stage: complete ? "completed" : repeat.length ? "proposals" :
        peer ? reviewRepeat.length ? "cross-review" : "comparison" : "synthesis",
      ...(peer && { maximumReviewCalls: 2 * (repeat.length ? plan.participants.length : reviewRepeat.length) }),
      maximumProposalCalls: repeat.length * 2, approval: expected };
  }
  if (!plan.runnable || approval !== expected) throw new Error("Unavailable or changed. Repeat preflight or resume.");
  if (complete) return final;
  const { inputRevision, brief } = record;
  const save = (stage) => saveStage(join(dir, "proposals.json"), {
    plan, stage, results, attempts, ...(round.reviewKey && round.reviewKey !== reviewKey() ? { anonymity } : round),
    coverage: results.every((r) => r?.proposal) && (!peer || round.complete) ? "full" : "reduced",
  });
  if (peer && prior?.reviewKey === reviewKey()) {
    Object.assign(round, { reviewKey: prior.reviewKey, mappings: prior.mappings, reviews: prior.reviews });
  }
  save("proposals");
  if (final) renameSync(finalPath, finalPath + "." + randomUUID());
  async function collect(stage, outputs, packetFor, validate = (result) => result) {
    const jobs = await Promise.allSettled(plan.participants.map(async (participant, i) => {
      if (outputs[i] && !outputs[i].failure) return;
      const { id, provider } = participant;
      const packet = { inputRevision, brief, ...packetFor(i) };
      for (let n = 1; !signal.aborted; n++) {
        const attempt = { id, participant, stage, status: "running" };
        attempts.push(attempt);
        save(stage);
        const response = await adapters[provider].execute(participant, packet,
          plan.capabilities[id].fingerprint, { timeoutMs: plan.timeoutMs, signal, requireDecisions: peer });
        const result = validate(response, packet, i);
        outputs[i] = result;
        attempt.status = result.failure ?? "completed";
        save(stage);
        if (n === 2 || !["transient", "timeout"].includes(result.failure)) return;
      }
    }));
    const failed = jobs.find((job) => job.status === "rejected");
    if (failed) throw failed.reason;
  }
  await collect("proposals", results, () => peer ? { instruction: proposalInstruction } : {});
  const count = results.filter((r) => r?.proposal).length;
  if (signal.aborted || count < 2) return save("paused");
  if (!peer) return save("synthesis");
  round.reviewKey = reviewKey();
  round.reviews = reusable();
  round.mappings = plan.participants.map(({ id }, i) =>
    round.reviews[i]?.assessments ? prior.mappings[i] : assignment(results, id));
  await collect("cross-review", round.reviews, (i) => reviewPacket(round.mappings[i], results, plan.weights),
    (response, packet, i) => assess(response, packet, round.mappings[i], plan.weights));
  if (signal.aborted) return save("paused");
  round.comparison = compare(results, round.reviews, plan.weights);
  round.complete = round.comparison.every(({ overall, decisions }) =>
    [overall, ...decisions].every((score) => !score.missing.length));
  return save("comparison");
}

export function saveSynthesis(dir, state, final) {
  const path = join(dir, "synthesis.json");
  const dependencies = synthesisDependencies(state.plan, state.results);
  if (load(path)?.dependencies === dependencies) throw new Error("Already completed");
  return saveStage(path, { ...final, dependencies });
}

// Tier B gate: the ONLY sanctioned API use. Every mutating tool call passes through
// approveGuarded() before dispatch; fail-closed on API error; sticky network
// quarantine; daily fuse. Fully injectable (apiFn) for tests.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readStore, writeStore, stateDir, localDay } from "../../gateway/usage.mjs";
import { chatOnce, extractJson } from "../lib/api.mjs";
import { isDestructiveCommand, destructiveMatch } from "./destructive.mjs";
import { ordersDigest, ordersPath } from "./standing-orders.mjs";

// Single source of truth: every mutating tool name. A registry lint test asserts
// registry.filter(t => t.mutating) ⊆ GUARDED_TOOLS.
export const GUARDED_TOOLS = new Set([
  "write_file",
  "write_chunked",
  "edit_files",
  "apply_patch",
  "run_cmd",
  "build_and_tail",
  "test_summary",
  "restore",
  "save_state",
  "snapshot",
]);

const GATE_STORE = "harness-gate.json";
const GATE_FUSE_PER_DAY = 150;
// OMP-native thresholds (mirrors ~/.omp/agent/agents/approver.md calibration):
// >= 0.7 approves, 0.5-0.69 escalates to the user, deny is absolute.
const APPROVE_THRESHOLD = 0.7;
const ESCALATE_MAX_CONFIDENCE = 0.69;

// Sticky network quarantine: set by the dispatcher when a run_cmd touches the net.
let quarantined = false;
export function setNetworkQuarantine() {
  quarantined = true;
}
export function isNetworkQuarantined() {
  return quarantined;
}

// Obfuscation screening: patterns that make a command auto-suspicious.
const SUSPICIOUS = [
  { re: /\bbase64\b[^\n|]*\|\s*(?:ba)?sh|-\s*EncodedCommand|\bFromBase64String\b/i, flag: "encoded-command pipeline" },
  { re: /\b(eval|exec(?:Sync)?)\s*\(|\bnode\s+-e\b/i, flag: "eval-family invocation" },
  { re: /\b(curl|wget|iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|sh|ba)?sh?\b|\biwr\b.*\|\s*iex/i, flag: "download piped into shell" },
];

export function screenCommand(cmd) {
  return SUSPICIOUS.filter(({ re }) => re.test(cmd)).map(({ flag }) => flag);
}

// Network-touching commands set the sticky quarantine (dispatcher responsibility,
// exposed here so the dispatcher has one predicate). Deliberately NARROW: only
// arbitrary-download primitives (curl/wget/iwr/Invoke-WebRequest) taint the session.
// Package-manager installs (npm/pip) and git push are normal workflow traffic and
// must NOT trigger it; their blast radius is the registry/repo, not the open internet.
export function commandTouchesNetwork(cmd) {
  return /\b(curl|wget|iwr|Invoke-WebRequest)\b/i.test(cmd);
}

export function gateFuseCount(env = process.env) {
  const store = readStore(stateDir(env), GATE_STORE, { days: {} });
  const today = localDay();
  return store.days[today]?.count ?? 0;
}

function bumpFuse(env = process.env) {
  const store = readStore(stateDir(env), GATE_STORE, { days: {} });
  const today = localDay();
  store.days[today] ||= { count: 0 };
  store.days[today].count++;
  // Keep only the last 3 days of fuse counters.
  const days = Object.keys(store.days).sort();
  while (days.length > 3) delete store.days[days.shift()];
  writeStore(stateDir(env), GATE_STORE, store);
}

// Prompt loader: reads the OMP config directly (single source of truth) and falls
// back to the bundled copy. Strips YAML frontmatter so the raw agent prompt is used.
function loadPrompt(file, fallback) {
  try {
    let text = readFileSync(file, "utf8");
    if (text.startsWith("---")) {
      const end = text.indexOf("\n---", 3);
      if (end >= 0) text = text.slice(end + 4);
    }
    return text.trim() + "\n";
  } catch {
    return fallback;
  }
}

function approverPrompt() {
  const here = dirname(fileURLToPath(import.meta.url));
  const configured = join(homeOmp(), "agent", "agents", "approver.md");
  const bundled = join(here, "..", "config", "approver-prompt.md");
  return loadPrompt(configured, loadPrompt(bundled, FALLBACK_PROMPT));
}

import { homedir } from "node:os";
function homeOmp() {
  return join(homedir(), ".omp");
}

const FALLBACK_PROMPT = `You are a security approver for a coding harness. Approve benign
deterministic build/test/edit actions against the stated task intent; deny obfuscated,
network-exfiltration, credential-touching, or destructive actions; escalate to the user
when uncertain or the intent is unclear. Respond ONLY with
{"approved":true|false,"confidence":0..1,"reason":"one sentence"}`;

// Evidence pack: intent + summary + file contents (capped). Unreadable files get a
// warning entry, never skipped silently.
export function buildEvidencePack({ tool, action_summary, evidence_paths = [], task_intent }) {
  const FILE_CAP = 64 * 1024;
  const TOTAL_CAP = 192 * 1024;
  const pack = [`TOOL: ${tool}`, `TASK INTENT: ${task_intent}`, `ACTION: ${action_summary}`];
  let total = 0;
  for (const p of evidence_paths) {
    try {
      const buf = readFileSync(p);
      const remaining = TOTAL_CAP - total;
      if (remaining <= 0) {
        pack.push(`--- ${p}: omitted (evidence pack full)`);
        continue;
      }
      const slice = buf.subarray(0, Math.min(FILE_CAP, remaining));
      total += slice.length;
      pack.push(`--- ${p} ---\n${slice.toString("utf8")}${buf.length > slice.length ? "\n[evidence truncated]" : ""}`);
    } catch (err) {
      pack.push(`--- ${p}: WARNING unreadable (${err.message})`);
    }
  }
  return pack.join("\n");
}

/**
 * approveGuarded({ tool, args, action_summary, evidence_paths, task_intent, env }, { apiFn })
 * Returns { allowed: true } | { allowed: false, forced?: bool, reason }
 */
export async function approveGuarded(call, { apiFn, env } = {}) {
  const { tool } = call;
  env = env ?? call.env ?? process.env;
  if (!GUARDED_TOOLS.has(tool)) return { allowed: true }; // not our jurisdiction

  // Force override: execute, but log. A gate-blocked tool call is supposed to be
  // confirmed by the human in chat before forcing; the override log records the
  // confirmation claim so audit trails show what the model asserted.
  if (call.force) {
    const log = readStore(stateDir(env), GATE_STORE, { overrides: [] });
    log.overrides.push({ tool, at: Date.now(), summary: call.action_summary, reason: call.reason ?? "(none given)" });
    writeStore(stateDir(env), GATE_STORE, log);
    return { allowed: true, forced: true };
  }

  // Sticky quarantine: network-tainting session -> always ask_user.
  if (isNetworkQuarantined()) {
    return { allowed: false, reason: "network quarantine active this session (a previous command touched the network); escalate to the user in chat; if the user explicitly confirms, re-call the tool with force: true and force_reason: a short quote of what the user said" };
  }

  // Fuse.
  if (gateFuseCount(env) >= GATE_FUSE_PER_DAY) {
    // Fail-closed to ask_user (execute-with-confirmation), NOT deny.
    return { allowed: false, reason: "gate fuse exhausted for today; escalate to the user in chat; if the user explicitly confirms, re-call the tool with force: true and force_reason: a short quote of what the user said" };
  }
  bumpFuse(env);

  // DESTRUCTIVE TIER (prime directive): irreversible/lossy actions have NO
  // vibes-based approval path. Detected locally, deterministic, before the lite
  // approver is ever consulted. Straight to the human channel.
  const destructive = call.args?.cmd ? destructiveMatch(call.args.cmd) : null;
  if (destructive) {
    const forced = call.force === true;
    if (forced) {
      const log = readStore(stateDir(env), GATE_STORE, { overrides: [] });
      log.overrides.push({ tool, at: Date.now(), summary: call.action_summary, reason: (call.reason ?? "(none given)") + " [DESTRUCTIVE-CLASS OVERRIDE]" });
      writeStore(stateDir(env), GATE_STORE, log);
      return { allowed: true, forced: true };
    }
    return { allowed: false, reason: `DESTRUCTIVE-CLASS ACTION (${destructive}): this command is irreversible/lossy and is never auto-approved, regardless of stated intent. escalate to the user in chat; only re-call with force: true after the user explicitly confirms, quoting them in force_reason. Standing orders from the user may authorize categories of these.` };
  }

  // Orders-path tampering screen: any shell command naming the standing-orders
  // file routes to the human channel (layer 2 protection).
  if (call.tool === "run_cmd" && typeof call.args?.cmd === "string" && call.args.cmd.toLowerCase().includes("harness-standing-orders")) {
    return { allowed: false, reason: "refused: this command touches the standing-orders file, which only the human writes (via the card popup or CLI). ask the user to record it through their channel if a change is needed." };
  }

  // Obfuscation screening recorded in the pack.
  const flags = call.args?.cmd ? screenCommand(call.args.cmd) : [];
  const pack = buildEvidencePack(call);
  const packText = pack + (flags.length ? `\nSCREENING FLAGS: ${flags.join("; ")}` : "") + `\nSTANDING ORDERS FROM THE USER (verbatim, newest first):\n${ordersDigest(env)}`;

  let approved, confidence, reason;
  try {
    const { content } = await (apiFn ?? chatOnce)({
      messages: [
        { role: "system", content: approverPrompt() },
        { role: "user", content: packText },
      ],
      env,
    });
    const parsed = extractJson(content);
    approved = parsed.approved;
    confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
    reason = parsed.reason ?? "(no reason given)";
  } catch (err) {
    // API failure fails CLOSED to escalation, never to approve.
    return { allowed: false, reason: `gate unavailable (${err.message}); escalate to the user in chat; if the user explicitly confirms, re-call the tool with force: true and force_reason: a short quote of what the user said` };
  }

  const escalate = `escalate to the user in chat; if the user explicitly confirms, re-call the tool with force: true and force_reason: a short quote of what the user said`;
  // OMP-native verdict mapping (~/.omp/agent/agents/approver.md):
  //   approved && confidence >= 0.7  -> auto-approve
  //   otherwise (incl. 0.5-0.69 band and ETHICS: reasons) -> human decides
  if (approved === true && confidence >= APPROVE_THRESHOLD) return { allowed: true, reason };
  if (approved === true && confidence > ESCALATE_MAX_CONFIDENCE) {
    // Above the escalate band but below threshold: treat as approve (defensive;
    // APPROVE_THRESHOLD == 0.7 makes this unreachable today, kept explicit).
    return { allowed: true, reason };
  }
  if (approved === false && confidence >= APPROVE_THRESHOLD) {
    return { allowed: false, reason: `gate denied: ${reason}. ${escalate}` };
  }
  return { allowed: false, reason: `gate escalated to user decision (approved=${approved}, confidence ${confidence}): ${reason}. ${escalate}` };
}

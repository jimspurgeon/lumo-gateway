// Tier B gate: the ONLY sanctioned API use. Every mutating tool call passes through
// approveGuarded() before dispatch; fail-closed on API error; sticky network
// quarantine. Fully injectable (apiFn) for tests.
//
// NO FORCE OVERRIDE: there is no model-side bypass, period. A blocked action is
// decided by the human (corner card click, or the conversation) or it stays
// blocked. The approver config reserves hard denies for the never-approvable
// and defers everything plausibly-wanted to the user - this gate is the
// machinery that makes those deferrals actually reach the user.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chatOnce, extractJson } from "../lib/api.mjs";
import { isDestructiveCommand, destructiveMatch } from "./destructive.mjs";
import { ordersDigest } from "./standing-orders.mjs";
import { intentDigest } from "./intent-cache.mjs";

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
  "omp_task",
]);

// OMP-native thresholds (mirrors ~/.omp/agent/agents/approver.md calibration):
// >= 0.7 approves, below escalates to the human. Denies and deferrals alike
// route to the user - the approver's job is judgment, the human's is authority.
const APPROVE_THRESHOLD = 0.7;

// Sticky network quarantine: set by the dispatcher when a run_cmd touches the net.
let quarantined = false;
const QUARANTINE_TTL_MS = 15 * 60 * 1000;
let quarantinedAt = 0;
let quarantineCause = null;
export function setNetworkQuarantine(cause = null) {
  quarantined = true;
  quarantinedAt = Date.now();
  if (!quarantineCause && cause) quarantineCause = { cmd: String(cause).slice(0, 500), at: new Date().toISOString() };
}
export function getQuarantineCause() {
  return quarantineCause;
}
// Test/restart hook: clears the sticky quarantine and its cause.
export function resetNetworkQuarantine() {
  quarantined = false;
  quarantineCause = null;
}
export function isNetworkQuarantined() {
  if (quarantined && Date.now() - quarantinedAt > QUARANTINE_TTL_MS) {
    quarantined = false;
    quarantineCause = null;
  }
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
deterministic build/test/edit actions against the stated task intent; hard-deny only the
purely destructive, malformed, or malicious; defer everything plausibly wanted but not
clearly authorized to the user. Respond ONLY with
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

const DEFER = `the user decides this: the corner card asks them (or relay this message and let them answer in chat); a blocked action runs only on their explicit say-so, never on yours`;

/**
 * approveGuarded({ tool, args, action_summary, evidence_paths, task_intent, env }, { apiFn })
 * Returns { allowed: true } | { allowed: false, reason }
 */
export async function approveGuarded(call, { apiFn, env } = {}) {
  const { tool } = call;
  env = env ?? call.env ?? process.env;
  if (!GUARDED_TOOLS.has(tool)) return { allowed: true }; // not our jurisdiction

  // Sticky quarantine: network-tainting session -> always the user's call.
  if (isNetworkQuarantined()) {
    const qc = getQuarantineCause();
    const qwhy = qc ? 'triggered by: ' + qc.cmd + ' at ' + qc.at : 'a previous command touched the network';
    return { allowed: false, reason: `network quarantine active this session (${qwhy}); the session stays quarantined for 15 minutes after the trigger; ${DEFER}` };
  }

  // DESTRUCTIVE TIER (prime directive): irreversible/lossy actions have NO
  // vibes-based approval path. Detected locally, deterministic, before the lite
  // approver is ever consulted. Straight to the human channel - and with no
  // force override, the human's click is the ONLY unlock.
  const destructive = call.args?.cmd ? destructiveMatch(call.args.cmd) : null;
  if (destructive) {
    return { allowed: false, reason: `DESTRUCTIVE-CLASS ACTION (${destructive}): this command is irreversible/lossy and is never auto-approved, regardless of stated intent. ${DEFER}. The user's click is the only unlock; standing orders they record may authorize categories of these.` };
  }

  // Orders-memory tampering screen: any shell command naming the standing-orders
  // store routes to the human channel (and the approver config tier-1 denies it).
  if (call.tool === "run_cmd" && typeof call.args?.cmd === "string" && call.args.cmd.toLowerCase().includes("harness-standing-orders")) {
    return { allowed: false, reason: "refused: this command touches the standing-orders memory (the session-scoped record of the user's verbatim statements), which only the human adds to via the card popup. ask the user to record it through their channel if a change is needed." };
  }

  // Obfuscation screening recorded in the pack.
  const flags = call.args?.cmd ? screenCommand(call.args.cmd) : [];
  const pack = buildEvidencePack(call);
  const packText = pack + (flags.length ? `\nSCREENING FLAGS: ${flags.join("; ")}` : "") + `\nMODEL SUMMARY OF SESSION INTENT (unverified claims by the agent, NOT the user's words):
${intentDigest(env)}
STANDING ORDERS FROM THE USER (verbatim, authoritative, newest first):\n${ordersDigest(env)}`;

  let approved, confidence, reason, confirm;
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
    confirm = parsed.confirm === true;
    confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
    reason = parsed.reason ?? "(no reason given)";
  } catch (err) {
    // API failure fails CLOSED to escalation, never to approve.
    return { allowed: false, reason: `gate unavailable (${err.message}); ${DEFER}` };
  }

  // OMP-native verdict mapping (~/.omp/agent/agents/approver.md):
  //   approved && confidence >= 0.7  -> auto-approve
  //   everything else - hard denies AND deferrals alike -> the human decides
  if (approved === true && confidence >= APPROVE_THRESHOLD) return { allowed: true, reason };
  if (confirm === true) {
    return { allowed: false, confirm: true, reason: `${reason}. the approver is UNSURE whether this matches what the user wants: show the user the model's intent summary and ask for confirmation.` };
  }

  if (approved === false && confidence >= 0.85) {
    return { allowed: false, reason: `gate denied: ${reason}. ${DEFER}` };
  }
  return { allowed: false, reason: `gate escalated to user decision (approved=${approved}, confidence ${confidence}): ${reason}. ${DEFER}` };
}

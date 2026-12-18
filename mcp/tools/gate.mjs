// Tier B gate: the ONLY sanctioned API use. Every mutating tool call passes through
// approveGuarded() before dispatch; fail-closed on API error.
//
// INTENT-CONSENT MODEL (overhauled): the user is not asked to approve individual
// commands. When the gate's approver is unsure whether a call matches what the
// user wants, the verdict is CONFIRM: the user gets an intent card showing the
// agent's plain-language summary of their intent plus multiple-choice questions
// about what they want. Their answers are saved to the user-confirmed intent
// cache, which the approver reads as authoritative for the rest of the session.
//
// NO FORCE OVERRIDE: there is no model-side bypass, period.
import { readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { chatOnce, extractJson } from "../lib/api.mjs";
import { destructiveMatch } from "./destructive.mjs";
import { ordersDigest } from "./standing-orders.mjs";
import { intentDigest, confirmedIntentDigest, readIntentSummary } from "./intent-cache.mjs";
import { getRoot } from "../lib/root.mjs";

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

// Approve at >= 0.7. Hard-deny at approved=false >= 0.85. Everything else is a
// CONFIRM verdict: the user is asked about INTENT (never about the command).
const APPROVE_THRESHOLD = 0.7;
const DENY_THRESHOLD = 0.85;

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

export function commandTouchesNetwork(cmd) {
  return /\b(curl|wget|iwr|Invoke-WebRequest)\b/i.test(cmd);
}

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
  const configured = join(homedir(), ".omp", "agent", "agents", "approver.md");
  const bundled = join(here, "..", "config", "approver-prompt.md");
  return loadPrompt(configured, loadPrompt(bundled, FALLBACK_PROMPT));
}

const FALLBACK_PROMPT = `You are a security approver for a coding harness. Approve benign
deterministic build/test/edit actions that align with the user's stated and confirmed
intent; hard-deny only the purely destructive, malformed, or malicious; everything else
returns confirm:true so the user can confirm their intent on an intent card.
Respond ONLY with JSON: {"approved":true|false,"confidence":0..1,"reason":"one sentence"}.
When unsure the action matches the user's intent, return
{"approved":false,"confidence":0.5,"confirm":true,"reason":"...","plain":"<one plain-language sentence: what the agent wants to do, no commands or jargon>","questions":[{"q":"<plain-language question about what the user wants>","options":["<option>","<option>"]}]}`;

const DEFER = `the user decides this`;

// Default intent questions when the approver supplied none.
const DEFAULT_QUESTIONS = [
  { q: "Is this what you want the agent to be doing?", options: ["Yes, go ahead", "No, stop"] },
];

// SERVER-GATHERED GIT FACTS: the approver should not take the agent's word for
// the repo's state. Cheap, bounded, fail-silent: branch, HEAD, dirty count, and
// the mtimes of files the action names. Never throws into the gate path.
export function gitFacts(root, candidatePaths = []) {
  const lines = [];
  const run = (args) => {
    try {
      return execFileSync("git", args, { cwd: root, timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
        .toString("utf8").trim();
    } catch { return null; }
  };
  const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch) {
    lines.push(`GIT: branch ${branch}` + (run(["rev-parse", "--short", "HEAD"]) ? ` @ ${run(["rev-parse", "--short", "HEAD"])}` : ""));
    try {
      const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: root, timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
        .toString("utf8").split("\n").filter((l) => l.trim()).length;
      lines.push(`GIT: ${dirty} uncommitted path(s)`);
    } catch { /* no status, no line */ }
  } else {
    lines.push("GIT: not a repository (or git unavailable)");
  }
  for (const p of candidatePaths.slice(0, 8)) {
    try {
      const abs = resolve(root, p);
      const st = statSync(abs);
      lines.push(`FILE: ${p} exists, modified ${st.mtime.toISOString()}, ${st.size} bytes`);
    } catch {
      lines.push(`FILE: ${p} does not exist yet`);
    }
  }
  return lines.join("\n");
}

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

function sanitizeQuestions(qs) {
  if (!Array.isArray(qs)) return null;
  const out = [];
  for (const q of qs.slice(0, 3)) {
    if (!q || typeof q !== "object") continue;
    const text = String(q.q ?? q.question ?? "").trim().slice(0, 300);
    const options = (Array.isArray(q.options) ? q.options : []).map((o) => String(o).trim().slice(0, 200)).filter(Boolean).slice(0, 5);
    if (text && options.length >= 2) out.push({ q: text, options });
  }
  return out.length ? out : null;
}

function confirmVerdict(parsed, reason) {
  return {
    allowed: false,
    confirm: true,
    reason,
    plain: typeof parsed?.plain === "string" ? parsed.plain.slice(0, 500) : undefined,
    questions: sanitizeQuestions(parsed?.questions) || DEFAULT_QUESTIONS,
  };
}

/**
 * approveGuarded({ tool, args, action_summary, evidence_paths, task_intent, env }, { apiFn })
 * Returns { allowed: true } | { allowed: false, confirm?: true, needSummary?: true, reason, questions?, plain? }
 */
export async function approveGuarded(call, { apiFn, env } = {}) {
  const { tool } = call;
  env = env ?? call.env ?? process.env;
  if (!GUARDED_TOOLS.has(tool)) return { allowed: true };

  // Sticky quarantine: network-tainting session -> ask the user about intent.
  if (isNetworkQuarantined()) {
    const qc = getQuarantineCause();
    const qwhy = qc ? 'triggered by: ' + qc.cmd + ' at ' + qc.at : 'a previous command touched the network';
    return {
      allowed: false,
      confirm: true,
      reason: `network quarantine active this session (${qwhy}); the session stays quarantined for 15 minutes after the trigger; ${DEFER}`,
      plain: "something was downloaded from the internet earlier this session",
      questions: [{ q: "Something was downloaded from the internet earlier in this session. Should the agent continue working on this task?", options: ["Yes, continue", "No, stop"] }],
    };
  }

  // DESTRUCTIVE TIER (prime directive): irreversible/lossy actions have NO
  // vibes-based approval path. Determined locally, before the lite approver is
  // consulted. Goes to the intent card: the user is asked about intent, never
  // shown a raw command.
  const destructive = call.args?.cmd ? destructiveMatch(call.args.cmd) : null;
  if (destructive) {
    return {
      allowed: false,
      confirm: true,
      destructive: true,
      reason: `DESTRUCTIVE-CLASS ACTION (${destructive}): this command is irreversible/lossy and is never auto-approved, regardless of stated intent; ${DEFER}`,
      plain: "the agent wants to permanently delete or destroy files or data",
      questions: [{ q: "The agent wants to do something that permanently deletes or destroys files or data. Allow that?", options: ["Yes, allow it", "No, do not"] }],
    };
  }

  // Orders-memory tampering screen.
  if (call.tool === "run_cmd" && typeof call.args?.cmd === "string" && call.args.cmd.toLowerCase().includes("harness-standing-orders")) {
    return { allowed: false, reason: "refused: this command touches the standing-orders memory (the session-scoped record of the user's verbatim statements), which only the human adds to via the card popup. ask the user to record it through their channel if a change is needed." };
  }

  // The agent must have summarized its read of the user's intent before any
  // mutating call reaches the approver. This check sits AFTER the hard local
  // screens (destructive tier, quarantine, orders tampering) so a missing
  // summary can never mask them. No summary -> no judgment: state_intent first.
  if (!readIntentSummary(env)) {
    return {
      allowed: false,
      needSummary: true,
      reason: "no intent summary on record: call state_intent first with a plain-language summary of what the user wants in this session, then retry this call",
    };
  }

  // Obfuscation screening recorded in the pack.
  const flags = call.args?.cmd ? screenCommand(call.args.cmd) : [];
  const pack = buildEvidencePack(call);
  // Server-gathered facts about the repo and the files the action names; the
  // agent does not get to describe the working tree in its own words alone.
  const namedPaths = [];
  if (call.args?.path) namedPaths.push(call.args.path);
  if (Array.isArray(call.args?.edits)) for (const e of call.args.edits) if (e?.path) namedPaths.push(e.path);
  const facts = gitFacts(getRoot(), namedPaths);
  const packText = pack + (facts ? `\n${facts}` : "") + (flags.length ? `\nSCREENING FLAGS: ${flags.join("; ")}` : "")
    + `\nMODEL SUMMARY OF SESSION INTENT (unverified claims by the agent, NOT the user's words):\n${intentDigest(env)}`
    + `\nUSER-CONFIRMED INTENT (the user's own answers to the intent card this session, authoritative):\n${confirmedIntentDigest(env)}`
    + `\nSTANDING ORDERS FROM THE USER (verbatim, authoritative, newest first):\n${ordersDigest(env)}`;

  // Approver reply parsing: the lite model occasionally emits malformed JSON.
  // Retry ONCE with an explicit "valid JSON only" reminder before failing closed
  // to an intent card. A parse error is not a denial and not an approval.
  let parsed, approved, confidence, reason;
  const messages = [
    { role: "system", content: approverPrompt() },
    { role: "user", content: packText },
  ];
  const ask = apiFn ?? chatOnce;
  try {
    let content;
    try {
      ({ content } = await ask({ messages, env }));
      parsed = extractJson(content);
    } catch (firstErr) {
      if (firstErr && /JSON/.test(firstErr.message)) {
        const retryMessages = [
          ...messages,
          { role: "user", content: "Your previous reply was not valid JSON. Reply with ONLY the JSON object, no prose, no code fences." },
        ];
        ({ content } = await ask({ messages: retryMessages, env }));
        parsed = extractJson(content);
      } else {
        throw firstErr;
      }
    }
    approved = parsed.approved;
    confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
    reason = parsed.reason ?? "(no reason given)";
  } catch (err) {
    // API failure fails CLOSED to an intent confirmation, never to approve.
    return {
      allowed: false,
      confirm: true,
      reason: `gate unavailable (${err.message}); ${DEFER}`,
      plain: undefined,
      questions: DEFAULT_QUESTIONS,
    };
  }

  // Confident approve.
  if (approved === true && confidence >= APPROVE_THRESHOLD) return { allowed: true, reason };

  // Confident hard deny (tier 1 only): block, no card.
  if (approved === false && confidence >= DENY_THRESHOLD) {
    return { allowed: false, reason: `gate denied: ${reason}. ${DEFER}` };
  }

  // Everything else is a CONFIRM verdict: ask the user about INTENT.
  return confirmVerdict(parsed, `gate needs your intent confirmed: ${reason}`);
}

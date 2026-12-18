// Tier A exec: run_cmd, build_and_tail, test_summary. All shell out; run_cmd is
// network-quarantine aware (dispatcher notes net-touching commands before the gate
// sees the next call). All mutating per GUARDED_TOOLS.
import { spawnSync } from "node:child_process";
import { compress } from "../lib/compress.mjs";
import { resolveInRoot } from "../lib/confine.mjs";
import { noteCommandForQuarantine } from "../dispatch.mjs";

// Strip runner-injected env so nested `node --test` discovers files normally.
const CHILD_ENV = { ...process.env };
delete CHILD_ENV.NODE_TEST_CONTEXT;
delete CHILD_ENV.NODE_OPTIONS;

function shellRun(cmd, cwd, timeoutMs) {
  const isWin = process.platform === "win32";
  const res = spawnSync(isWin ? "cmd" : "sh", isWin ? ["/c", cmd] : ["-c", cmd], {
    cwd,
    env: CHILD_ENV,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const timedOut = res.error?.code === "ETIMEDOUT" || res.signal === "SIGTERM";
  const out = `${res.stdout ?? ""}${res.stderr ? (res.stdout ? "\n" : "") + res.stderr : ""}`;
  return { out, code: res.status, timedOut };
}

// MALFORMED-CALL GUARD: the patterns that have actually produced corrupted
// tool-call arguments or cmd.exe quote mangling. Refused with a message that
// names the safe route, so the model reroutes instead of retrying the footgun.
const MANGLE_RULES = [
  { re: /\b(?:node|deno|bun)\s+(?:-e|--eval|-p|--print)\b/i, msg: "inline node -e/--eval is refused in run_cmd: cmd.exe mangles its quotes and the whole call can come back corrupted. Write a scratch script (write_file), run `node <script>`, then delete it - or hand the whole job to omp_task." },
  { re: /\b(?:python3?|py)\s+-c\b/i, msg: "inline python -c is refused in run_cmd: cmd.exe mangles its quotes. Write a scratch .py with write_file, run it, delete it - or hand the job to omp_task." },
  { re: /\b(?:powershell|pwsh)\b[^\n]*?(?:-command|-enc\b|-encodedcommand)\b/i, msg: "inline powershell -Command is refused in run_cmd: quoting gets mangled. Put the script in a .ps1 with write_file and run `powershell -File script.ps1`." },
];

// Returns a refusal message when the command shape is known to mangle, else null.
export function manglingRisk(cmd) {
  if (typeof cmd !== "string") return null;
  for (const { re, msg } of MANGLE_RULES) if (re.test(cmd)) return msg;
  const quotes = (cmd.match(/"/g) || []).length;
  if (quotes > 8) return `command carries ${quotes} double quotes; cmd.exe and the tool-call wire mangle that. Put the text in a file (write_file) and reference the file, or use omp_task.`;
  return null;
}

export const runCmdTool = {
  name: "run_cmd",
  description: "Run a shell command in the harness root (cmd /c on Windows). Timed out runs return partial output.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      cmd: { type: "string" },
      cwd: { type: "string", description: "Subdirectory of the harness root" },
      timeout_ms: { type: "number", description: "Kill after N ms (default 120000, max 600000)" },
      task_intent: { type: "string", description: "Why this command serves the task (gate input)" },
    },
    required: ["cmd"],
  },
  run({ cmd, cwd = ".", timeout_ms = 120000 }) {
    const risk = manglingRisk(cmd);
    if (risk) throw new Error("refused: " + risk);
    // Sticky quarantine: network-touching commands taint the session.
    noteCommandForQuarantine("run_cmd", { cmd });
    const t = Math.min(Math.max(1000, Number(timeout_ms) || 120000), 600000);
    const cwdAbs = resolveInRoot(cwd);
    const { out, code, timedOut } = shellRun(cmd, cwdAbs, t);
    const marker = timedOut ? `\n[timed out after ${t}ms]` : "";
    return compress(`exit ${code ?? "killed"}\n${out}${marker}`);
  },
};

export const buildAndTailTool = {
  name: "build_and_tail",
  description: "Run a build/test command; return exit code plus the last N lines of combined output. One call replaces run-then-read-log.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      cmd: { type: "string" },
      tail_lines: { type: "number", description: "Last N lines (default 60)" },
      task_intent: { type: "string", description: "Why this command serves the task (gate input)" },
    },
    required: ["cmd"],
  },
  run({ cmd, tail_lines = 60, cwd = "." }) {
    const risk = manglingRisk(cmd);
    if (risk) throw new Error("refused: " + risk);
    noteCommandForQuarantine("run_cmd", { cmd });
    const cwdAbs = resolveInRoot(cwd);
    const { out, code } = shellRun(cmd, cwdAbs, 600000);
    const lines = out.split("\n").filter((l) => l.trim() !== "").slice(-tail_lines);
    return compress(`exit ${code ?? "killed"}\n${lines.join("\n")}`);
  },
};

export const testSummaryTool = {
  name: "test_summary",
  description: "Run `node --test` in the harness root (or cwd) and summarize TAP: counts + failing test names only.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      cwd: { type: "string", description: "Subdirectory (default root)" },
      pattern: { type: "string", description: "Unused placeholder; runs the directory's node --test convention" },
      task_intent: { type: "string", description: "Why this command serves the task (gate input)" },
    },
  },
  run({ cwd = "." }) {
    const cwdAbs = resolveInRoot(cwd);
    const { out, code } = shellRun("node --test", cwdAbs, 600000);
    const pass = out.match(/ℹ pass (\d+)/)?.[1] ?? "?";
    const fail = out.match(/ℹ fail (\d+)/)?.[1] ?? "?";
    const skip = out.match(/ℹ (?:skipped|skip) (\d+)/)?.[1] ?? "0";
    const failing = [...out.matchAll(/^✖ (.+?)(?: \([\d.]+ms\))?$/gm)]
      .map((m) => m[1].trim())
      .filter((n) => n !== "failing tests:");
    const failingNames = [...new Set(failing)].slice(0, 20);
    let stack = "";
    const stackIdx = out.indexOf("error:");
    if (fail !== "0" && stackIdx >= 0) {
      stack = "\n" + out.slice(stackIdx).split("\n").slice(0, 40).join("\n");
    }
    return compress(`pass ${pass}, fail ${fail}, skipped ${skip} (node --test, exit ${code ?? "killed"})` +
      (failingNames.length ? `\nfailing:\n${failingNames.map((f) => `- ${f}`).join("\n")}` : "") + stack);
  },
};

export const EXEC_TOOLS = [runCmdTool, buildAndTailTool, testSummaryTool];

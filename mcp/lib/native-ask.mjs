// OS-level human ask for gate intent confirmations. Spawns the WPF corner card
// (ask-window.ps1) with NO shell layer (argument-passed, not interpolated).
// The card shows plain-language intent text and multiple-choice questions -
// never command text. It writes a JSON answer file:
//   { verdict: 'YES'|'NO'|'CORRECT'|'TIMEOUT', correction, answers:[{q,a}] }
// nativeAsk({header, summary, questions}) resolves that object, or null when
// the card could not display / timed out (park, not denial).
// ON BY DEFAULT (opt out with LUMO_GATE_NATIVE_ASK=0). Fail-closed.
import { spawn } from "node:child_process";
import { writeFile, readFile, rm, mkdtemp } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));

function normalizeSpec(spec) {
  if (typeof spec === "string") return { header: "Quick check-in", summary: spec, questions: [] };
  const s = spec || {};
  return {
    header: String(s.header || "Quick check-in").slice(0, 80),
    summary: String(s.summary || "").slice(0, 2000),
    questions: Array.isArray(s.questions)
      ? s.questions.slice(0, 3).map((q) => ({
          q: String(q.q || q.question || "").slice(0, 300),
          options: (Array.isArray(q.options) ? q.options : []).slice(0, 5).map((o) => String(o).slice(0, 200)),
        })).filter((q) => q.q && q.options.length >= 2)
      : [],
  };
}

export function nativeAsk(spec, { timeoutSec = 180, env = process.env } = {}) {
  if (env.LUMO_GATE_NATIVE_ASK === "0") return Promise.resolve(null);
  return new Promise((resolve) => {
    (async () => {
      let dir = null;
      try {
        dir = await mkdtemp(join(tmpdir(), "lumo-intent-"));
        const specFile = join(dir, "spec.json");
        const answerFile = join(dir, "answer.json");
        await writeFile(specFile, JSON.stringify(normalizeSpec(spec)), "utf8");
        const cleanup = () => { if (dir) rm(dir, { recursive: true, force: true }).catch(() => {}); };
        const t = Math.max(30, Number(timeoutSec) || 180);
        const proc = spawn("powershell", [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
          "-File", join(HERE, "ask-window.ps1"),
          "-SpecFile", specFile,
          "-TimeoutSec", String(t),
          "-AnswerFile", answerFile,
        ], { stdio: "ignore", windowsHide: true, env: process.env });
        let done = false;
        const finish = async (fallback) => {
          if (done) return; done = true;
          clearTimeout(killer);
          let out = null;
          try { out = JSON.parse((await readFile(answerFile, "utf8")).replace(/^\uFEFF/, "")); } catch { /* no answer */ }
          cleanup();
          resolve(out || fallback);
        };
        const killer = setTimeout(() => { try { proc.kill(); } catch {} }, (t + 20) * 1000);
        proc.on("error", () => finish(null));
        proc.on("close", () => finish(null));
      } catch {
        if (dir) rm(dir, { recursive: true, force: true }).catch(() => {});
        resolve(null);
      }
    })();
  });
}


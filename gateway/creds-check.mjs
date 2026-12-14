#!/usr/bin/env node
// Checks the usable Lumo login and prints one line:
//   ok <browser label>   — a readable credential was found
//   no login             — none found
// Exits 0 either way; the CALLER decides what "no login" means. Used by
// scripts/stack-up.ps1 (where inline node -e quoting is unreliable on Windows).
import { credLabel, readLumoCredentials } from "./creds.mjs";
const c = readLumoCredentials();
console.log(c ? `ok ${credLabel(c)}` : "no login");

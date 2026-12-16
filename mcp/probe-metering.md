# P0 gate — desktop registration + P0b metering probe

## Register the server in Lumo Desktop

1. Open Lumo Desktop → Settings → MCP servers → Add MCP server → Custom → Local (stdio).
2. Command: `node`
3. Arguments: `C:\Users\Jim\orca\lumo-gateway\mcp\harness-server.mjs`
4. Environment variables (add both):
   - `LUMO_HARNESS_ROOT=C:\Users\Jim\orca\lumo-gateway`  ← or any project dir you want the harness to operate on
   - `LUMO_API_KEY=` (leave empty for P0; only needed from P3)
5. Save, restart the desktop app if the connector doesn't refresh automatically.
6. Confirm the `echo` tool appears, and a chat call like "use the echo tool with text hello" returns `hello`.

Equivalent registration JSON (if the desktop accepts raw JSON):
```json
{
  "mcpServers": {
    "lumo-harness": {
      "command": "node",
      "args": ["C:\\Users\\Jim\\orca\\lumo-gateway\\mcp\\harness-server.mjs"],
      "env": { "LUMO_HARNESS_ROOT": "C:\\Users\\Jim\\orca\\lumo-gateway" }
    }
  }
}
```

## P0b — metering probe (user-executed)

Assumes per-round billing until measured. On a quiet account:

1. Note the usage/request indicator (or `node gateway/usage.mjs` readout).
2. In one desktop conversation, force ~5 serial single-tool rounds (e.g. 5 chained echo/read commands).
3. Re-check the indicator; note the delta.
4. Record: delta ≈ 5 → per-round billing (macro-tools mandatory, current design); delta ≈ 1 → per-turn billing (design unchanged, macro-tools free).
5. Paste the result into `mcp/docs/HARNESS.md` under "Metering" (placeholder says "pending").

Reply in chat with the desktop confirmation ("echo works") and the metering delta; I proceed to P1 after your confirmation.

// CLI note: standing orders are SESSION-SCOPED. They live in the harness
// server process's memory for the current connector session (stamped with
// date/time and the decision context) and vanish on disconnect/reconnect.
// Recording from a separate CLI process would create orders in a process that
// exits immediately, so this CLI no longer records. Use the corner card:
// type a rule with Allow + remember during any gate escalation.
console.log('standing orders are session-scoped and captured via the corner card.');
console.log('during a gate popup, type your rule and click Allow + remember;');
console.log('it is kept verbatim (with timestamp and context) for the rest of this server session.');

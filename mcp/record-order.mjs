// CLI: record a standing order from your terminal. Human-only channel.
// Usage: node mcp/record-order.mjs "your standing order text" ["optional note"]
import { recordStandingOrder, readStandingOrders } from "./tools/standing-orders.mjs";

const [text, note] = process.argv.slice(2);
if (!text) {
  console.log("usage: node mcp/record-order.mjs \"order text\" [\"note\"]");
  console.log("\ncurrent standing orders (newest first):");
  const orders = readStandingOrders();
  if (!orders.length) console.log("  (none)");
  else orders.forEach((o, i) => console.log(`  ${i + 1}. [${new Date(o.ts).toISOString()}] ${o.text}`));
  process.exit(0);
}
recordStandingOrder(text, note);
console.log("recorded. current orders (newest first):");
readStandingOrders().forEach((o, i) => console.log(`  ${i + 1}. [${new Date(o.ts).toISOString()}] ${o.text}`));

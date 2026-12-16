// P0 dummy tool to smoke-test the wire; kept for protocol tests and registration check.
export const echoTool = {
  name: "echo",
  description: "Echo back the input text.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  run({ text }) {
    return text;
  },
};

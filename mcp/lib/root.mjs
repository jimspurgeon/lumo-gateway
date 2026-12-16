// LUMO_HARNESS_ROOT handling shared by all tools. Set once at startup.
let ROOT = null;

export function setRoot(root) {
  ROOT = root;
}

export function getRoot() {
  if (!ROOT) ROOT = process.env.LUMO_HARNESS_ROOT || process.cwd();
  return ROOT;
}

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// Hosted runners have no signed Codex installation. Isolate only runtime
// discovery in a private copy; all package/import/publication code stays real.
// Production signature and process-identity checks are never modified.
export async function createImportRuntimeFixture(root) {
  await fs.mkdir(root);
  const platformRoot = path.resolve(here, "..");
  await fs.cp(path.join(platformRoot, "scripts"), path.join(root, "scripts"), { recursive: true });
  await fs.cp(path.join(platformRoot, "assets"), path.join(root, "assets"), { recursive: true });
  await fs.copyFile(path.join(platformRoot, "VERSION"), path.join(root, "VERSION"));
  const node = `'${process.execPath.replaceAll("'", "'\\''")}'`;
  await fs.appendFile(path.join(root, "scripts/common-macos.sh"),
    `\n# Test fixture: the executing test runner supplies its trusted Node binary.\nensure_node_runtime() { NODE=${node}; }\n`);
  return path.join(root, "scripts/import-theme-zip-macos.sh");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error("Expected a new fixture directory");
  console.log(await createImportRuntimeFixture(process.argv[2]));
}

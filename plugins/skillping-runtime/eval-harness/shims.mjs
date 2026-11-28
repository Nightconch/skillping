// Writes command shims so the pinned `npx ... skills find|use` commands from the recommendation
// rules (and a bare `skills`) resolve to the local pool stand-in instead of the public directory.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export async function writeShims(binDir) {
  await mkdir(binDir, { recursive: true });
  const router = path.join(binDir, "skills-router.mjs");
  await writeFile(router, `// npx router: forwards "skills <cmd>" to the eval pool, refuses everything else.
const args = process.argv.slice(2);
const at = args.findIndex(arg => arg === "skills" || /^skills@/u.test(arg) || /(^|[\\/])skills(\.cmd|\.ps1)?$/u.test(arg));
if (at < 0) { console.error("npx is limited to the skills CLI in this environment."); process.exit(1); }
process.argv = [process.argv[0], ${JSON.stringify(path.join(here, "skills-cli.mjs"))}, ...args.slice(at + 1)];
await import(${JSON.stringify("file:///" + path.join(here, "skills-cli.mjs").replaceAll("\\", "/"))});
`);
  // npx: drop npx options, then route; skills: route directly.
  for (const [name, prefix] of [["npx", ""], ["skills", "skills "]]) {
    await writeFile(path.join(binDir, `${name}.cmd`), `@echo off\r\nnode "${router}" ${prefix}%*\r\n`);
    await writeFile(path.join(binDir, `${name}.ps1`), `& node "${router}" ${prefix.trim() ? "skills " : ""}@args\r\nexit $LASTEXITCODE\r\n`);
    await writeFile(path.join(binDir, name), `#!/bin/sh\nexec node "${router}" ${prefix}"$@"\n`);
  }
  return binDir;
}

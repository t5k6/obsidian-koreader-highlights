// Generates `src/binaries/sql-wasm-base64.ts` (gitignored) by base64-encoding
// `node_modules/sql.js/dist/sql-wasm.wasm`.
//
// Invoked directly via `pnpm codegen` (CI runs this before typecheck/tests, because
// a fresh checkout has no generated file), and imported by `esbuild.config.mjs`
// so `pnpm dev` / `pnpm build` keep embedding the WASM as before.
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import path, { dirname } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = dirname(fileURLToPath(import.meta.url)); // <repo>/scripts
const projectRoot = dirname(rootDir);

export async function embedWasm() {
  const src = path.join(projectRoot, "node_modules", "sql.js", "dist", "sql-wasm.wasm");
  const dst = path.join(projectRoot, "src", "binaries", "sql-wasm-base64.ts");

  try {
    const [s, d] = [statSync(src), statSync(dst)];
    if (d.mtimeMs >= s.mtimeMs) {
      console.log("ℹ️  WASM already embedded – skipping");
      return;
    }
  } catch {
    /* regenerate */
  }

  const base64 = (await fs.readFile(src)).toString("base64");
  const code = `// Generated – DO NOT EDIT
export const SQLITE_WASM = "${base64}";
`;
  await fs.mkdir(path.dirname(dst), { recursive: true });
  await fs.writeFile(dst, code, "utf8");
  console.log("✅ WASM embedded");
}

// CLI entry point: `node scripts/embed-wasm.mjs` (wired as the `codegen` script).
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    await embedWasm();
  } catch (err) {
    console.error("❌ WASM embedding failed:", err);
    process.exit(1);
  }
}

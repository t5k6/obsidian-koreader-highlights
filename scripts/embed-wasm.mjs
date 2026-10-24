// Generates `src/binaries/sql-wasm-base64.ts` (gitignored) by base64-encoding
// `node_modules/sql.js/dist/sql-wasm.wasm`.
//
// Invoked directly via `pnpm codegen` (CI runs this before typecheck/tests, because
// a fresh checkout has no generated file), and imported by `esbuild.config.mjs`
// so `pnpm dev` / `pnpm build` keep embedding the WASM as before.
//
// Staleness is decided by the SHA-256 of the `.wasm` binary, which is written into
// the generated file's header. Timestamps are deliberately not used: swapping the
// `sql.js` version leaves an older-but-newer-mtime blob in place, and the resulting
// mismatch between the embedded binary and the JS loader fails at runtime with
// `LinkError: WebAssembly.instantiate(): Import #n ... requires a callable`.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path, { dirname } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = dirname(fileURLToPath(import.meta.url)); // <repo>/scripts
const projectRoot = dirname(rootDir);

const WASM_HASH_PREFIX = "// wasm-sha256:";

export async function embedWasm() {
  const src = path.join(projectRoot, "node_modules", "sql.js", "dist", "sql-wasm.wasm");
  const dst = path.join(projectRoot, "src", "binaries", "sql-wasm-base64.ts");

  const wasm = await fs.readFile(src);
  const hash = createHash("sha256").update(wasm).digest("hex");

  try {
    const existing = await fs.readFile(dst, "utf8");
    if (existing.includes(`${WASM_HASH_PREFIX} ${hash}`)) {
      console.log("ℹ️  WASM already embedded – skipping");
      return;
    }
  } catch {
    /* regenerate */
  }

  const base64 = wasm.toString("base64");
  const code = `// Generated – DO NOT EDIT
${WASM_HASH_PREFIX} ${hash}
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

import { readFileSync } from "node:fs";

// Node >=22.19 supports these hooks. Native stripping alone rejects node_modules.
// Only the owned runtime-agent and inspector source closure is loaded here, never package dependencies.
const sources = new Set([
  "./budget.ts",
  "./loop.ts",
  "../../extensions/board/store.ts",
  "../../extensions/board/sqlite.ts",
  "../../extensions/board/sqlite-darwin-wal.ts",
  "../../extensions/board/author.ts",
  "./inspect.ts",
  "./observe.ts",
  "../../extensions/spec-plans.ts",
  "../../extensions/git-port.ts",
  "../../extensions/dev-tools/core/process.ts",
  "../../extensions/execute-retained.ts",
  "../../extensions/execute-progress.ts",
  "../../extensions/execute-checkpoint.ts",
  "../../extensions/execute-state.ts",
  "../../extensions/execute-cursor.ts",
  "../../extensions/execute-intent.ts",
  "../../extensions/pitako-store.ts",
  "../../extensions/board/workspace.ts",
  "../../extensions/board/paths.ts",
  "../../extensions/errors.ts",
  "../../extensions/execute-settings.ts",
  "../../extensions/review-settings.ts",
].map(source => new URL(source, import.meta.url).href));
if (!process.versions.bun) {
  const { registerHooks, stripTypeScriptTypes } = await import("node:module");
  registerHooks({
    load(url, context, nextLoad) {
      if (!sources.has(url)) return nextLoad(url, context);
      return { format: "module", shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { sourceUrl: url }) };
    },
  });
}

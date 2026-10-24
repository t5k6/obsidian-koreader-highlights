/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "lib-no-shell",
      comment:
        "lib/ must not depend on shell layers (services/, ui/, core/). It is the framework-agnostic core.",
      from: { path: "^src/lib" },
      to: { path: "^src/(services|ui|core)" },
      severity: "error",
    },
    {
      name: "lib-no-obsidian",
      comment:
        "lib/ should avoid runtime imports of the obsidian API. A few legacy modules still import it; they are allowlisted until migrated to js-yaml / local helpers.",
      from: {
        path: "^src/lib",
        pathNot: "^(src/lib/pathing|src/lib/frontmatter|src/lib/noteCore|src/lib/obsidian/)",
      },
      to: { path: "^obsidian$" },
      severity: "error",
    },
    {
      name: "services-no-ui",
      comment:
        "services/ must not import ui/ directly. The only sanctioned exception is services/interaction/, which is the UI bridge.",
      from: { path: "^src/services", pathNot: "^src/services/interaction" },
      to: { path: "^src/ui" },
      severity: "error",
    },
    {
      name: "core-no-services-cycle",
      comment: "core/ wires services but must not be imported back into services or lib.",
      from: { path: "^(src/services|src/ui|src/lib)" },
      to: { path: "^src/core" },
      severity: "error",
    },
    {
      name: "no-circular-deps",
      comment:
        "Keep the dependency graph acyclic: every module should be understandable top-to-bottom.",
      from: {},
      to: { circular: true },
      severity: "warn",
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    includeOnly: "^src",
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node"],
    },
    reporterOptions: {
      dot: {
        collapsePattern: "^(node_modules/[^/]+|src/[^/]+/[^/]+)$",
      },
      archi: {
        collapsePattern: "^(node_modules/[^/]+|src/(core|lib|services|ui)/[^/]+|tests/.*)$",
      },
    },
  },
};

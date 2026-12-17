const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const releaseDir = path.resolve(__dirname, "..");
const repoDir = path.resolve(releaseDir, "..");
const lspDir = path.join(repoDir, "lsp");
const stageDir = path.join(releaseDir, "build", "stage");
const parserPath = path.join(repoDir, "dsl", "lib", "parser", "parsing.ts");

const releaseDependencies = {
  name: "release-dependencies",
  setup(build) {
    build.onResolve({ filter: /^\.\/grammar\/lib\/parser\/parsing$/ }, () => ({ path: parserPath }));
    build.onResolve({ filter: /^(chevrotain|https-proxy-agent|js-yaml|vscode-languageclient|vscode-languageserver|vscode-languageserver-textdocument|yaml)(\/.*)?$/ }, args => {
      if (args.pluginData?.resolvedFromReleaseDir) return;
      return build.resolve(args.path, {
        kind: args.kind,
        resolveDir: releaseDir,
        pluginData: { resolvedFromReleaseDir: true }
      });
    });
  }
};

async function build() {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(lspDir, "package.json"), "utf8"));
  manifest.displayName = "DSE Extension";
  manifest.description = "Language support and simulation tools for the Dynamic Simulation Environment.";
  manifest.license = "Apache-2.0";
  manifest.categories = ["Programming Languages", "Debuggers"];
  manifest.engines.vscode = "^1.99.0";
  manifest.files = ["client/out/**", "server/out/**", "ast_dag/**", "syntaxes/**", "language-configuration.json", "licenses/**", "NOTICE", "LICENSE", "README.md"];
  delete manifest.scripts;
  delete manifest.dependencies;
  delete manifest.devDependencies;
  fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");

  for (const asset of ["ast_dag/ast.html", "ast_dag/ast.js", "language-configuration.json", "syntaxes"]) {
    const destination = path.join(stageDir, asset);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(path.join(lspDir, asset), destination, { recursive: true });
  }
  fs.writeFileSync(path.join(stageDir, "ast_dag", "ast.json"), "{}\n");
  fs.writeFileSync(path.join(stageDir, "ast_dag", "input.json"), '{"nodes":[],"links":[]}\n');
  fs.copyFileSync(path.join(repoDir, "LICENSE"), path.join(stageDir, "LICENSE"));
  fs.copyFileSync(path.join(repoDir, "NOTICE"), path.join(stageDir, "NOTICE"));
  fs.copyFileSync(path.join(releaseDir, "README.md"), path.join(stageDir, "README.md"));
  fs.cpSync(path.join(repoDir, "licenses"), path.join(stageDir, "licenses"), { recursive: true });

  await Promise.all([
    ["client/src/extension.ts", "client/out/extension.js"],
    ["server/src/server.ts", "server/out/server.js"]
  ].map(([entry, output]) => esbuild.build({
    entryPoints: [path.join(lspDir, entry)],
    outfile: path.join(stageDir, output),
    absWorkingDir: repoDir,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    nodePaths: process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter) : [],
    external: ["vscode"],
    plugins: [releaseDependencies]
  })));
  console.log(`Staged extension: ${stageDir}`);
}

build().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
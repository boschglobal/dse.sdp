const path = require("node:path");
const { spawnSync } = require("node:child_process");

const releaseDir = path.resolve(__dirname, "..");
const stageDir = path.join(releaseDir, "build", "stage");
const build = spawnSync(process.execPath, [path.join(__dirname, "build.cjs")], { stdio: "inherit" });
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

const tests = spawnSync(process.execPath, ["--test", path.join(releaseDir, "test", "package.test.cjs")], { stdio: "inherit" });
if (tests.error) throw tests.error;
if (tests.status !== 0) process.exit(tests.status ?? 1);

const vsceManifestPath = require.resolve("@vscode/vsce/package.json");
const vsceManifest = require(vsceManifestPath);
const vsceEntry = typeof vsceManifest.bin === "string" ? vsceManifest.bin : vsceManifest.bin.vsce;
const result = spawnSync(process.execPath, [
  path.resolve(path.dirname(vsceManifestPath), vsceEntry),
  "package",
  "--no-dependencies",
  "--out",
  path.join(releaseDir, "build", "dse-extension.vsix")
], { cwd: stageDir, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
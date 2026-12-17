const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const releaseDir = path.resolve(__dirname, "..");
const vsix = path.join(releaseDir, "build", "dse-extension.vsix");
if (!fs.existsSync(vsix)) {
  throw new Error("Extension package not found. Run make package first.");
}

if (process.env.CODESPACES === "true") {
  const stage = path.join(releaseDir, "build", "stage");
  const manifest = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
  const extensionName = `${manifest.publisher}.${manifest.name}-${manifest.version}`;
  if (!/^[a-zA-Z0-9_.-]+$/.test(extensionName)) throw new Error("Invalid extension identity.");
  const destination = path.join(os.homedir(), ".vscode-remote", "extensions", extensionName);
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(stage, destination, { recursive: true });
  console.log(`Installed ${extensionName}. Reload VS Code to activate the rebuilt extension.`);
} else {
  const result = spawnSync(process.argv[2] || "code", ["--install-extension", vsix, "--force"], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  if (result.status === 0) console.log("Reload VS Code to activate the rebuilt extension.");
}
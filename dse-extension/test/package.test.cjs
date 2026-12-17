const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const stage = path.resolve(__dirname, "..", "build", "stage");

test("installer sends the bundled VSIX to the selected VS Code CLI", () => {
  let command;
  const script = path.resolve(__dirname, "..", "scripts", "install.cjs");
  vm.runInNewContext(fs.readFileSync(script, "utf8"), {
    __dirname: path.dirname(script),
    process: { env: {}, argv: ["node", script, "selected-code"] },
    console: { log() {} },
    require: name => {
      if (name === "node:child_process") return { spawnSync: (file, args) => { command = { file, args: Array.from(args) }; return { status: 0 }; } };
      if (name === "node:fs") return { existsSync: () => true };
      return require(name);
    }
  });
  assert.equal(command.file, "selected-code");
  assert.deepEqual(command.args, ["--install-extension", path.resolve(stage, "..", "dse-extension.vsix"), "--force"]);
});

test("Codespaces installer copies the bundled stage using the manifest identity", () => {
  let copy;
  const script = path.resolve(__dirname, "..", "scripts", "install.cjs");
  vm.runInNewContext(fs.readFileSync(script, "utf8"), {
    __dirname: path.dirname(script),
    process: { env: { CODESPACES: "true" } },
    console: { log() {} },
    require: name => {
      if (name === "node:os") return { homedir: () => "/home/vscode" };
      if (name === "node:fs") return {
        existsSync: () => true,
        readFileSync: () => JSON.stringify({ publisher: "dse", name: "dse", version: "1.0.0" }),
        mkdirSync() {},
        cpSync: (source, destination) => { copy = { source, destination }; }
      };
      return require(name);
    }
  });
  assert.equal(copy.source, stage);
  assert.equal(copy.destination, path.join("/home/vscode", ".vscode-remote", "extensions", "dse.dse-1.0.0"));
});

test("stages the extension manifest and runtime assets", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
  assert.equal(manifest.name, "dse");
  assert.equal(manifest.publisher, "dse");
  assert.equal(manifest.main, "./client/out/extension");
  for (const asset of ["client/out/extension.js", "server/out/server.js", "ast_dag/ast.html", "ast_dag/ast.js", "ast_dag/input.json", "language-configuration.json", "syntaxes/dse.tmLanguage.json", "LICENSE", "NOTICE"]) {
    assert.ok(fs.existsSync(path.join(stage, asset)), `Missing ${asset}`);
  }
});

test("loads the bundled extension entry point", () => {
  const originalLoad = Module._load;
  const vscode = {
    env: { remoteName: undefined },
    window: { onDidCloseTerminal: () => ({ dispose() {} }) },
    Disposable: class { dispose() {} },
    EventEmitter: class { event() {} fire() {} dispose() {} },
    CancellationError: class extends Error {},
    CallHierarchyItem: class {},
    CodeAction: class {},
    CodeLens: class {},
    CompletionItem: class {},
    Diagnostic: class {},
    DocumentLink: class {},
    InlayHint: class {},
    TypeHierarchyItem: class {},
    SymbolInformation: class {}
  };
  try {
    Module._load = function (request, parent, isMain) {
      if (request === "vscode") return vscode;
      return originalLoad.call(this, request, parent, isMain);
    };
    const extension = require(path.join(stage, "client", "out", "extension.js"));
    assert.equal(typeof extension.activate, "function");
    assert.equal(typeof extension.deactivate, "function");
  } finally {
    Module._load = originalLoad;
  }
});

test("bundled language server initializes over IPC", async context => {
  const server = fork(path.join(stage, "server", "out", "server.js"), ["--node-ipc"], {
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  context.after(() => server.kill());
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Language server initialization timed out")), 10000);
    server.on("message", message => {
      if (message.id === 1) {
        clearTimeout(timer);
        resolve(message);
      }
    });
    server.on("error", error => { clearTimeout(timer); reject(error); });
    server.on("exit", code => { clearTimeout(timer); reject(new Error(`Language server exited: ${code}`)); });
    server.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { processId: null, rootUri: null, capabilities: {} } });
  });
  assert.ok(response.result?.capabilities?.completionProvider);
});
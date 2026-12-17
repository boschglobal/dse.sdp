# DSE Extension

VS Code language support, simulation commands, and debugging for Dynamic Simulation Environment scripts.

## Release Build

This directory packages the existing `lsp` implementation without moving or modifying it. The build bundles the client and language server separately with esbuild and includes the required manifest and preview assets. The DSL parser is bundled from `../dsl`.

Prerequisites: Node.js 22 or newer, npm, and the repository checkout. The staged extension targets VS Code 1.99 or newer because the parser requires Node.js 22.

```bash
cd dse-extension
make build
make test
make package
make install
```

The VSIX is written to `build/dse-extension.vsix`. Install it using VS Code's **Extensions: Install from VSIX** command.

From the repository root, `make extension` builds and packages the extension, `make build` includes its esbuild bundles, and `make install` packages and installs it. Dependencies are installed with `npm ci` when the manifest or lockfile changes. `make -C dse-extension install-extension` installs an existing package without rebuilding it. Use `CODE=/path/to/code` to select the VS Code CLI; WSL installation targets the instance associated with that CLI. Reload VS Code after installation. In Codespaces, the staged extension is copied into the remote extension directory.

import * as path from "path";
import * as vscode from "vscode";
import { watch, writeFileSync } from "fs";
import { exec, execFile } from "child_process";
import * as http from "http";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";
import * as fs from "fs";
import { tmpdir } from "os";
import { parse } from "./grammar/lib/parser/parsing";
import { parseAllDocuments } from "yaml";
import { DebugServerProcess } from "./windowsDebug";

interface Node {
  id: number;
  name: string;
  type: string;
  alias?: string;
  mime_type?: string;
  channel_name?: string;
}

interface Link {
  source: number;
  target: number;
  type?: string;
}

const default_struct = {
  nodes: [] as Node[],
  links: [] as Link[],
};

let outJson = { ...default_struct };
let port = 3001;  // dynamically assigned based on availability
const basePort = 3001;  // Starting port for search
let client: LanguageClient;
let panel: vscode.WebviewPanel;
let terminal: vscode.Terminal | undefined;
let tmpterminal: vscode.Terminal | undefined;
let httpServerProcess: any = null;
let windowsDebugOutput: vscode.OutputChannel | undefined;
const windowsDebugProcess = new DebugServerProcess();
const supportedExtensions = new Set<string>([".dse"]);
const isCodespace = vscode.env.remoteName === "codespaces";
const isRemoteSSH = !!process.env.SSH_CONNECTION;
let astYamlPath: string = "";
let simulationYamlPath: string = "";
let cdDirPath: string = "";
const checkInterval = 1000;
const timeout = 30000;
const envVars: Record<string, string> = {};
let dseDirPath: string;
const tmpPreBuild = "pre_build_completed";
const tmpPreRun = "pre_run_completed";
const tmpPreClean = "pre_clean_completed";
const tmpPreCleanall = "pre_cleanall_completed";
const tmpSimRun = "sim_run_completed";
const tmpBuild = "build_completed";
const tmpGdbDir = "dse_gdb";
const tmpGdbReady = "gdb_ready";
const daemonWorkspace = "/var/lib/docker/codespacemount/workspace";
const debugProjectsKey = "dse.debugProjects";

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(vscode.debug.onDidTerminateDebugSession(session => {
    if (session.configuration.dseWindowsSimulation) {
      stopWindowsDebugProcess();
    }
  }));
  context.subscriptions.push({ dispose: stopWindowsDebugProcess });
  const diagnosticCollection = vscode.languages.createDiagnosticCollection("dse");
  diagnosticCollection.clear();
  context.subscriptions.push(diagnosticCollection);
  vscode.workspace.onDidChangeTextDocument((event) => {
    const document = event.document;
    if (document.languageId === "dse") {
      const text = document.getText();
      const diagnostics = parse(text);
      diagnosticCollection.clear();
      if (Array.isArray(diagnostics)) {
        diagnosticCollection.set(document.uri, diagnostics.map(diagnostic => {
          const message = [
            diagnostic.message,
            ...(diagnostic.expectedSyntax ?? []).map((syntax: string) => `Expected syntax: ${syntax}`),
          ].join("\n");
          const range = new vscode.Range(
            diagnostic.range.start.line,
            diagnostic.range.start.character,
            diagnostic.range.end.line,
            diagnostic.range.end.character,
          );
          const editorDiagnostic = new vscode.Diagnostic(range, message, diagnostic.severity);
          editorDiagnostic.code = diagnostic.code;
          editorDiagnostic.source = diagnostic.source;
          return editorDiagnostic;
        }));
      }
    }
  });

  let activeEditor = vscode.window.activeTextEditor;
  const extPath = vscode.extensions.getExtension("dse.dse")!.extensionPath;

  if (isCodespace) {
    generateContainerHTML(
      path.join(extPath, "ast_dag", "ast.html"),
      process.env.CODESPACE_NAME,
    );
  }
  const switchPanel = async (isSideBySide: boolean) => {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Loading Live Preview",
        cancellable: false,
      },
      async (progress) => {
        activeEditor = vscode.window.activeTextEditor;
        if (activeEditor && activeEditor.document.languageId === "dse") {
          const filePath = activeEditor.document.uri.fsPath;

          progress.report({ message: "Converting DSL to AST..." });
          const convStatus = await dslToAstConvertion(filePath, extPath);

          if (convStatus === true) {
            progress.report({ message: "Starting HTTP server..." });
            const status = await processAndServeFile(extPath);

            if (status === true) {
              progress.report({ message: "Opening preview panel..." });
              panel?.dispose();
              panel = vscode.window.createWebviewPanel(
                "livePreview",
                "DSE Live Preview",
                isSideBySide
                  ? vscode.ViewColumn.Beside // Open in the side-by-side panel
                  : vscode.ViewColumn.Active, // Open in a single panel
                {
                  enableScripts: true,
                  retainContextWhenHidden: false,
                },
              );

              // Kill the server when the panel is disposed
              panel.onDidDispose(() => {
                console.log("[INFO] Panel closed, killing HTTP server on port " + port);
                if (httpServerProcess) {
                  httpServerProcess.kill();
                  httpServerProcess = null;
                } else {
                  killProcess(port);
                }
              });

              let url = "";
              if (isCodespace) {
                url = `https://${process.env.CODESPACE_NAME}-${port}.app.github.dev/ast.html?t=${new Date().getTime()}`;
              } else {
                url = `http://127.0.0.1:${port}/ast.html?t=${new Date().getTime()}`;
              }
              panel.webview.html = getWebviewContent(url);
              let debounceTimer: NodeJS.Timeout;
              const debounceDelay = 1000;
              watch(filePath, async (eventType, filename) => {
                if (eventType === "change") {
                  const status = await dslToAstConvertion(filePath, extPath);
                  if (status === true) {
                    updateD3InputFile(extPath);
                    clearTimeout(debounceTimer);
                    debounceTimer = setTimeout(() => {
                      const cacheBustedUrl = `${url}?t=${new Date().getTime()}`;
                      panel.webview.html = getWebviewContent(cacheBustedUrl);
                      panel.webview.postMessage("refresh");
                    }, debounceDelay);
                  }
                }
              });
              vscode.window.showInformationMessage(
                `Live View created. Listening changes in file ${filePath}`,
              );
            }
          }
        }
      }
    );
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("livePreview.toggle", () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const filePath = editor.document.uri.fsPath;
        const activeFileExt = path.extname(filePath);
        if (supportedExtensions.has(activeFileExt)) {
          if (validateDiagnostics(editor, diagnosticCollection)) {
            switchPanel(false); // Open preview in the active panel
          } else {
            vscode.window.showErrorMessage(
              `This file contains error(s). Please fix them before proceeding.`,
            );
          }
        } else {
          vscode.window.showWarningMessage(
            `File extension ${activeFileExt} is NOT supported.`,
          );
        }
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("livePreview.toggleSideBySide", () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const filePath = editor.document.uri.fsPath;
        const activeFileExt = path.extname(filePath);
        if (supportedExtensions.has(activeFileExt)) {
          if (validateDiagnostics(editor, diagnosticCollection)) {
            switchPanel(true); // Open preview in the side-by-side panel
          } else {
            vscode.window.showErrorMessage(
              `This file contains error(s). Please fix them before proceeding.`,
            );
          }
        } else {
          vscode.window.showWarningMessage(
            `File extension ${activeFileExt} is NOT supported.`,
          );
        }
      }
    }),
  );

  const build_cmd = vscode.commands.registerCommand("Build", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const [filePath, activeFileExt, activeFileName, activeFileDirPath] =
        getActiveFileInfo(editor);
      cdDirPath = isCodespace || isRemoteSSH
        ? activeFileDirPath
        : convertToMntPath(activeFileDirPath.replace(/\\/g, "/"));
      const genSimulationPath = path.join(activeFileDirPath, "out/simulation.yaml");
      const genTaskfilePath = path.join(activeFileDirPath, "out/Taskfile.yml");
      const astJsonPath = path.join(
        activeFileDirPath, 'out',
        activeFileName + ".json",
      );
      const astOutputPath = isCodespace || isRemoteSSH
        ? astJsonPath
        : convertToMntPath(astJsonPath.replace(/\\/g, "/"));
      if (supportedExtensions.has(activeFileExt)) {
        if (validateDiagnostics(editor, diagnosticCollection)) {
          terminal?.sendText(`cd ${cdDirPath}`);
          tmpterminal = terminalSetup(tmpterminal);
          astYamlPath = path.join(activeFileDirPath, 'out', activeFileName + ".yaml");
          astYamlPath = isCodespace || isRemoteSSH
            ? astYamlPath
            : convertToMntPath(astYamlPath.replace(/\\/g, "/"));
          removeFile(astYamlPath);
          removeFile(genTaskfilePath);
          removeFile(genSimulationPath);

          //if 'pre_build.sh' is present it gets executed first.
          const execFile = "pre_build.sh";
          const tmpPath: string = path.join(tmpdir(), tmpPreBuild);
          const preBuildCompletionStatusFile = isCodespace || isRemoteSSH
            ? tmpPath
            : convertToMntPath(tmpPath.replace(/\\/g, "/"));
          const preBuildPath = path.join(activeFileDirPath, execFile);
          if (fs.existsSync(preBuildPath)) {
            terminal?.sendText(
              `sh ${execFile} && touch ${preBuildCompletionStatusFile}`,
            );
            waitForFile(tmpPath, () => {
              console.log(`executing ${execFile}`);
              build(
                filePath,
                astOutputPath,
                extPath,
                activeFileDirPath,
                genSimulationPath,
                genTaskfilePath,
                activeFileName,
                astJsonPath,
              );
            });
            removeFile(tmpPath);
          } else {
            build(
              filePath,
              astOutputPath,
              extPath,
              activeFileDirPath,
              genSimulationPath,
              genTaskfilePath,
              activeFileName,
              astJsonPath,
            );
          }
        } else {
          vscode.window.showErrorMessage(
            `This file contains error(s). Please fix them before proceeding.`,
          );
        }
      } else {
        vscode.window.showWarningMessage(
          `File extension ${activeFileExt} is NOT supported.`,
        );
      }
    }
  });
  context.subscriptions.push(build_cmd);

  const check_cmd = vscode.commands.registerCommand("Check", () => {
    terminal = terminalSetup(terminal);
    if (astYamlPath != "" && simulationYamlPath != "") {
      terminal?.show();
      terminal?.sendText(`cd ${cdDirPath}`);

      const DSE_REPORT_IMAGE = "ghcr.io/boschglobal/dse-report:latest";
      const simVolumePath = isCodespace || isRemoteSSH
        ? `${cdDirPath}/out/sim`
        : `$(pwd)/out/sim`;

      // Pull the latest report image
      terminal?.sendText(`docker pull ${DSE_REPORT_IMAGE}`);

      // Run docker report command
      const reportCmd = `docker run -it --rm -v ${simVolumePath}:/sim ${DSE_REPORT_IMAGE} report /sim`;

      terminal?.sendText(reportCmd);
    } else {
      vscode.window.showWarningMessage(
        `Please run the DSE build command to Generate the files required for the check command.`,
      );
    }
  });
  context.subscriptions.push(check_cmd);

  const run_cmd = vscode.commands.registerCommand("Run", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const [filePath, activeFileExt, activeFileName, activeFileDirPath] =
        getActiveFileInfo(editor);
      if (astYamlPath != "") {
        terminal?.show();
        terminal?.sendText(`cd ${cdDirPath}`);
        //if 'pre_run.sh' is present it gets executed first.
        const execFile = "pre_run.sh";
        const tmpPath: string = path.join(tmpdir(), tmpPreRun);
        const preRunCompletionStatusFile = isCodespace || isRemoteSSH
          ? tmpPath
          : convertToMntPath(tmpPath.replace(/\\/g, "/"));
        const preRunPath = path.join(activeFileDirPath, execFile);
        if (fs.existsSync(preRunPath)) {
          terminal?.sendText(
            `sh ${execFile} && touch ${preRunCompletionStatusFile}`,
          );
          waitForFile(tmpPath, () => {
            console.log(`executing ${execFile}`);
            run(astYamlPath, activeFileDirPath, false);
          });
          removeFile(tmpPath);
        } else {
          run(astYamlPath, activeFileDirPath, false);
        }
      } else {
        vscode.window.showWarningMessage(
          `Please run the DSE build command to process dse supported files.`,
        );
      }
    }
  });
  context.subscriptions.push(run_cmd);

  // Register the DSE debug configuration provider.
  const dseDebugProvider: vscode.DebugConfigurationProvider = {
    resolveDebugConfiguration: async (folder, config) => {
      if (
        config.type !== "cppdbg" ||
        !config.name?.startsWith("DSE: Debug ")
      ) {
        return config;
      }

      const modelName = typeof config.dseModelName === "string"
        ? config.dseModelName
        : config.name.replace("DSE: Debug ", "");
      const projectDir = config.dseProjectDir as string;
      const simulationYaml = config.dseAstYamlPath as string;

      if (!projectDir || !simulationYaml) {
        vscode.window.showErrorMessage(
          "DSE project directory or simulation YAML path is missing from launch.json."
        );
        return undefined;
      }

      try {
        const projectDirForRun = process.platform === "win32"
          ? convertToWinPath(projectDir)
          : projectDir;

        const windowsSimulation = isWindowsSimulation(projectDirForRun);

        const simulationYamlForRun = process.platform === "win32"
          ? convertToWinPath(simulationYaml)
          : simulationYaml;

        const modelNameLower = modelName.toLowerCase();

        if (windowsSimulation && process.platform !== "win32") {
          throw new Error("Windows simulations must be debugged from a Windows VS Code extension host.");
        }


        const simDir = path.join(projectDirForRun, "out", "sim");

        const modelLibraryDirs = [
          path.join(
            simDir,
            "model",
            modelNameLower,
            "lib"
          ),
          path.join(
            simDir,
            "model",
            modelNameLower,
            "bin"
          )
        ];

        const expectedExtension = windowsSimulation ? ".dll" : ".so";
        const expectedLibraryName = `lib${modelNameLower}${expectedExtension}`;

        let modelLibraryPath: string | undefined;

        // Check lib first, then bin.
        // Use the first directory containing matching libraries.
        let libraries: string[] = [];

        for (const dir of modelLibraryDirs) {
          if (!fs.existsSync(dir)) {
            continue;
          }

          libraries = fs.readdirSync(dir)
            .filter(file =>
              path.extname(file).toLowerCase() === expectedExtension
            )
            .map(file => path.join(dir, file));

          if (libraries.length > 0) {
            break;
          }
        }

        // Automatically select when only one library is found.
        if (libraries.length === 1) {
          modelLibraryPath = libraries[0];
        }

        // Ask the user when multiple libraries are found.
        else if (libraries.length > 1) {
          const sortedLibraries = [
            ...libraries.filter(
              file => path.basename(file).toLowerCase() === expectedLibraryName
            ),
            ...libraries.filter(
              file => path.basename(file).toLowerCase() !== expectedLibraryName
            )
          ];

          const selectedLibrary = await vscode.window.showQuickPick(
            sortedLibraries.map(libraryPath => ({
              label: path.basename(libraryPath),
              description: path.dirname(libraryPath),
              detail: libraryPath,
              libraryPath
            })),
            {
              title: "DSE Debug: Select Model Library",
              placeHolder: `Multiple ${expectedExtension} files found. Select the model library.`,
              ignoreFocusOut: true,
              matchOnDescription: true
            }
          );

          if (!selectedLibrary) {
            console.log("Model library selection cancelled.");
            return undefined;
          }

          modelLibraryPath = selectedLibrary.libraryPath;
        }

        // If no library was found, ask the user to browse manually.
        if (!modelLibraryPath) {
          const message =
            `Model library for "${modelName}" was not found in:\n` +
            modelLibraryDirs.join("\n");

          const action = await vscode.window.showWarningMessage(
            message,
            "Select Library",
            "Cancel"
          );

          if (action !== "Select Library") {
            return undefined;
          }

          modelLibraryPath = await selectModelLibrary(
            modelName,
            windowsSimulation,
            modelLibraryDirs.find(dir => fs.existsSync(dir)) ||
            modelLibraryDirs[0]
          );

          if (!modelLibraryPath) {
            console.log("Model library selection cancelled.");
            return undefined;
          }
        }

        // Final validation.
        if (!fs.existsSync(modelLibraryPath)) {
          vscode.window.showErrorMessage(
            `Selected model library does not exist: ${modelLibraryPath}`
          );
          return undefined;
        }

        console.log("Selected model library:", modelLibraryPath);

        const debuggerLibraryPath =
          process.platform === "win32" && !windowsSimulation
            ? convertToMntPath(modelLibraryPath.replace(/\\/g, "/"))
            : modelLibraryPath;

        config.additionalSOLibSearchPath = path.dirname(debuggerLibraryPath);


        console.log("Selected model library:", modelLibraryPath);

        // Inspect DWARF source information.
        const dwarfInfo = await getDwarfSourceInfo(
          modelLibraryPath,
          modelName
        );
        if (dwarfInfo.available && dwarfInfo.sourceFiles.length > 0) {
          const discovery = await discoverLocalSourceFiles(
            dwarfInfo.sourceFiles,
            windowsSimulation
          );

          // Allow the user to retry mapping files that remain unresolved.
          // Do this before checking whether any files were resolved.
          while (discovery.unresolved.length > 0) {

            const remainingFiles = discovery.unresolved
              .map(file => path.posix.basename(file.replace(/\\/g, "/")))
              .sort((a, b) => a.localeCompare(b, undefined, {
                sensitivity: "base"
              }))
              .map(file => `${file}, `)
              .join("\n");

            const action = await vscode.window.showWarningMessage(
              `Some source files could not be mapped:\n\n${remainingFiles}\n\n` +
              "Locate these files to continue debugging.",
              "Locate Missing Files",
              "Cancel Debugging"
            );

            if (action !== "Locate Missing Files") {
              return undefined;
            }

            // Keep a copy of the paths being retried.
            const filesToRetry = [...discovery.unresolved];

            // Retry ONLY the unresolved files.
            // Do not call discoverLocalSourceFiles() again.
            discovery.unresolved = await locateUnresolvedSourceFiles(
              filesToRetry,
              discovery.matches,
              discovery.ambiguous,
              discovery.manuallySelectedFiles
            );

            // Open newly mapped files in VS Code.
            for (const dwarfPath of filesToRetry) {

              const localPath = discovery.matches.get(dwarfPath);

              if (!localPath) {
                continue;
              }

              const document = await vscode.workspace.openTextDocument(
                vscode.Uri.file(localPath)
              );

              await vscode.window.showTextDocument(document, {
                preview: false,
                preserveFocus: false
              });
            }
          }

          // At this point, all required source files have been mapped.
          if (discovery.matches.size === 0) {

            vscode.window.showWarningMessage(
              `No local source files could be located for "${path.basename(modelLibraryPath)}". ` +
              "Please check whether the selected library contains debug information for the model sources."
            );
            return undefined;
          }

          const selectedSourcePaths = new Set(
            Array.from(discovery.matches.values()).map(filePath =>
              path.resolve(filePath).toLowerCase()
            )
          );

          const choice = await vscode.window.showInformationMessage(
            "Set breakpoints in the opened model source files, then click Continue to start debugging.",
            "Continue",
            "Cancel"
          );

          if (choice !== "Continue") {
            return undefined;
          }

          const sourceBreakpoints = vscode.debug.breakpoints.filter(
            breakpoint =>
              breakpoint instanceof vscode.SourceBreakpoint &&
              breakpoint.enabled &&
              selectedSourcePaths.has(
                path.resolve(breakpoint.location.uri.fsPath).toLowerCase()
              )
          );

          if (sourceBreakpoints.length === 0) {
            vscode.window.showWarningMessage(
              "No enabled breakpoints found in the selected model source files. Please set at least one breakpoint."
            );
            return undefined;
          }

          const sourceFileMap: Record<string, string> = {};

          for (const [dwarfPath, localPath] of discovery.matches) {
            const normalizedDwarfPath = dwarfPath.replace(/\\/g, "/");
            const normalizedLocalPath = path.resolve(localPath);

            sourceFileMap[normalizedDwarfPath] = normalizedLocalPath;
          }

          config.sourceFileMap = {
            ...(config.sourceFileMap || {}),
            ...sourceFileMap
          };

          console.log("DSE source file mapping:", config.sourceFileMap);

        } else {
          vscode.window.showWarningMessage(
            `No usable source information found in "${path.basename(modelLibraryPath)}". ` +
            "Please select a library containing model debug information or rebuild it with -g."
          );
          return undefined;
        }

        if (windowsSimulation) {
          await startWindowsDebugProcess(projectDirForRun, modelName, config.miDebuggerPath);
          config.dseWindowsSimulation = true;
          return config;
        }

        // Existing Linux SIMER debug startup.
        terminal = terminalSetup(terminal, "Simer Debug");

        const gdbReadyPath = path.join(tmpdir(), tmpGdbReady);
        removeFile(gdbReadyPath);

        run(
          simulationYamlForRun,
          projectDirForRun,
          true,
          modelName
        );

        await new Promise<void>((resolve, reject) => {
          const startTime = Date.now();

          const interval = setInterval(() => {
            if (fs.existsSync(gdbReadyPath)) {
              clearInterval(interval);
              resolve();
            } else if (Date.now() - startTime > 120000) {
              clearInterval(interval);
              reject(new Error("Timed out waiting for Simer GDB server."));
            }
          }, 500);
        });

        vscode.window.showInformationMessage(
          `Simer GDB server is ready for ${modelName}.`
        );

        return config;

      } catch (error) {
        const message = error instanceof Error
          ? error.message
          : String(error);

        vscode.window.showErrorMessage(
          `DSE debug startup failed: ${message}`
        );

        return undefined;
      }
    }
  };

  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(
      "cppdbg",
      dseDebugProvider
    )
  );

  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(
      "dse-simulation",
      {
        provideDebugConfigurations: folder => {
          if (!folder) {
            return [];
          }

          const projects = context.workspaceState.get<string[]>(debugProjectsKey, []);
          const configurations: vscode.DebugConfiguration[] = [];
          for (const project of projects) {
            const projectFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project));
            if (projectFolder?.uri.toString() !== folder.uri.toString()) {
              continue;
            }

            const launchPath = getSimulationLaunchPath(project);
            if (!fs.existsSync(launchPath)) {
              continue;
            }
            try {
              const launch = JSON.parse(fs.readFileSync(launchPath, "utf8"));
              if (!Array.isArray(launch.configurations)) {
                throw new Error("The configurations property must be an array.");
              }
              const projectLabel = path.relative(folder.uri.fsPath, project) || folder.name;
              for (const config of launch.configurations) {
                if (config?.type === "cppdbg" && typeof config.name === "string" && config.name.startsWith("DSE: Debug ")) {
                  configurations.push({
                    ...config,
                    dseModelName: config.dseModelName || config.name.replace("DSE: Debug ", ""),
                    name: `${config.name} (${projectLabel})`
                  });
                }
              }
            } catch (error) {
              console.error(`Unable to read DSE debug configurations from ${launchPath}:`, error);
            }
          }
          return configurations;
        }
      },
      vscode.DebugConfigurationProviderTriggerKind.Dynamic
    )
  );


  const generateDebugConfigCmd = vscode.commands.registerCommand(
    "dse.generateDebugConfiguration",
    async () => {
      const editor = vscode.window.activeTextEditor;

      if (!editor) {
        vscode.window.showWarningMessage("Please open a DSE file first.");
        return;
      }
      // Create the root .vscode/launch.json only if it does not exist.
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(
        editor.document.uri
      );

      if (workspaceFolder) {
        const vscodeDir = path.join(
          workspaceFolder.uri.fsPath,
          ".vscode"
        );

        const workspaceLaunchPath = path.join(
          vscodeDir,
          "launch.json"
        );

        if (!fs.existsSync(workspaceLaunchPath)) {
          fs.mkdirSync(vscodeDir, { recursive: true });

          const defaultLaunchConfig = {
            version: "1.0.0",
            configurations: [
              {
                name: "Launch Client",
                type: "extensionHost",
                request: "launch"
              }
            ]
          };

          fs.writeFileSync(
            workspaceLaunchPath,
            JSON.stringify(defaultLaunchConfig, null, 2) + "\n",
            "utf8"
          );
        }
      }
      const [
        filePath,
        activeFileExt,
        activeFileName,
        activeFileDirPath
      ] = getActiveFileInfo(editor);

      if (!supportedExtensions.has(activeFileExt)) {
        vscode.window.showWarningMessage("Please open a supported DSE file.");
        return;
      }

      const yamlPath = path.join(
        activeFileDirPath,
        "out",
        `${activeFileName}.yaml`
      );

      astYamlPath =
        isCodespace || isRemoteSSH
          ? yamlPath
          : convertToMntPath(yamlPath.replace(/\\/g, "/"));

      const simulationPath = path.join(
        activeFileDirPath,
        "out",
        "sim",
        "data",
        "simulation.yaml"
      );

      // Reuse existing build outputs when available.
      if (
        !fs.existsSync(yamlPath) ||
        !fs.existsSync(simulationPath)
      ) {
        vscode.window.showInformationMessage(
          "Build outputs not found. Starting DSE build..."
        );

        // Run the existing Build command.
        await vscode.commands.executeCommand("Build");

        // Wait for the build to finish successfully.
        const buildCompletionPath = path.join(
          tmpdir(),
          tmpBuild
        );

        const buildSucceeded = await new Promise<boolean>((resolve) => {
          const startTime = Date.now();

          const interval = setInterval(() => {
            if (
              fs.existsSync(buildCompletionPath) &&
              fs.existsSync(yamlPath) &&
              fs.existsSync(simulationPath)
            ) {
              clearInterval(interval);
              resolve(true);
            } else if (Date.now() - startTime > 180000) {
              clearInterval(interval);
              resolve(false);
            }
          }, 500);
        });

        if (!buildSucceeded) {
          vscode.window.showErrorMessage(
            "DSE build did not complete successfully. Debug configuration was not generated."
          );
          return;
        }
      }

      const launchPath = generateDebugLaunchConfig(activeFileDirPath);
      if (launchPath) {
        const projects = context.workspaceState.get<string[]>(debugProjectsKey, []);
        await context.workspaceState.update(debugProjectsKey, [...new Set([...projects, activeFileDirPath])]);
        vscode.window.showInformationMessage(
          "DSE debug configurations generated. Select DSE Simulation in Run and Debug."
        );
      }
    }
  );

  context.subscriptions.push(generateDebugConfigCmd);



  const clean_cmd = vscode.commands.registerCommand("Clean", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    terminal?.show();
    const execFile = "pre_clean.sh";
    const tmpPath: string = path.join(tmpdir(), tmpPreClean);
    const preCleanCompletionStatusFile = isCodespace || isRemoteSSH
      ? tmpPath
      : convertToMntPath(tmpPath.replace(/\\/g, "/"));
    const preCleanPath = path.join(dseDirPath, execFile);
    if (fs.existsSync(preCleanPath)) {
      terminal?.sendText(
        `sh ${execFile} && touch ${preCleanCompletionStatusFile}`,
      );
      waitForFile(tmpPath, () => {
        console.log(`executing ${execFile}`);
        clean(false);
      });
      removeFile(tmpPath);
    } else {
      clean(false);
    }
  });
  context.subscriptions.push(clean_cmd);

  const cleanall_cmd = vscode.commands.registerCommand("Cleanall", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    terminal?.show();
    const execFile = "pre_clean.sh";
    const tmpPath: string = path.join(tmpdir(), tmpPreCleanall);
    const preCleanCompletionStatusFile = isCodespace || isRemoteSSH
      ? tmpPath
      : convertToMntPath(tmpPath.replace(/\\/g, "/"));
    const preCleanPath = path.join(dseDirPath, execFile);
    if (fs.existsSync(preCleanPath)) {
      terminal?.sendText(
        `sh ${execFile} && touch ${preCleanCompletionStatusFile}`,
      );
      waitForFile(tmpPath, () => {
        console.log(`executing ${execFile}`);
        clean(true);
      });
      removeFile(tmpPath);
    } else {
      clean(true);
    }
  });
  context.subscriptions.push(cleanall_cmd);

  const serverModule = context.asAbsolutePath(
    path.join("server", "out", "server.js"),
  );

  // If the extension is launched in debug mode then the debug server options are used
  // Otherwise the run options are used
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
    },
  };

  // Options to control the language client
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "dse" }],
    synchronize: {
      // Notify the server about file changes to '.clientrc files contained in the workspace
      fileEvents: vscode.workspace.createFileSystemWatcher("**/.clientrc"),
    },
  };

  // Create the language client and start the client.
  client = new LanguageClient("dse", "DSE", serverOptions, clientOptions);
  // Start the client. This will also launch the server
  client.start();
}

type SourceSelection =
  | { kind: "repository"; path: string }
  | { kind: "files"; paths: string[] };


async function selectSourceInput(
  unresolvedFiles: string[]
): Promise<SourceSelection | undefined> {
  const fileList = unresolvedFiles
    .map(file => path.posix.basename(file.replace(/\\/g, "/")))
    .sort((a, b) => a.localeCompare(b, undefined, {
      sensitivity: "base"
    }))
    .map(file => `${file}, `)
    .join("\n");

  const action = await vscode.window.showInformationMessage(
    "DSE Debug: Source Files Required." +
    "The following source files referenced by the model's debug information " +
    "could not be located automatically:" +
    fileList +
    ". Select the source repository root or select the required files individually. " +
    "Files will be matched automatically by filename where possible.",
    "Choose Repository",
    "Select Source File(s)",
    "Cancel"
  );

  if (action === "Choose Repository") {
    const folders = await vscode.window.showOpenDialog({
      title: "DSE Debug: Select Source Repository Root",
      openLabel: "Select Repository",
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false
    });

    const selectedPath = folders?.[0]?.fsPath;

    return selectedPath
      ? { kind: "repository", path: selectedPath }
      : undefined;
  }

  if (action === "Select Source File(s)") {
    const files = await vscode.window.showOpenDialog({
      title: "DSE Debug: Select Required Model Source Files",
      openLabel: "Select Source Files",
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      filters: {
        "C/C++ Source Files": [
          "c", "cc", "cpp", "cxx",
          "h", "hh", "hpp", "hxx"
        ]
      }
    });

    const selectedPaths = files?.map(file => file.fsPath) ?? [];

    return selectedPaths.length > 0
      ? { kind: "files", paths: selectedPaths }
      : undefined;
  }

  console.log("Source selection cancelled.");
  return undefined;
}

async function selectModelLibrary(
  modelName: string,
  windowsSimulation: boolean,
  expectedDirectory: string
): Promise<string | undefined> {
  const extension = windowsSimulation ? "dll" : "so";

  const selectedFiles = await vscode.window.showOpenDialog({
    title: `DSE Debug: Select library for ${modelName}`,
    openLabel: "Select Model Library",
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    defaultUri: vscode.Uri.file(
      fs.existsSync(expectedDirectory)
        ? expectedDirectory
        : path.dirname(expectedDirectory)
    ),
    filters: {
      "Model Libraries": [extension]
    }
  });

  const selectedPath = selectedFiles?.[0]?.fsPath;

  if (!selectedPath) {
    return undefined;
  }

  if (!fs.existsSync(selectedPath)) {
    vscode.window.showErrorMessage(
      "Selected model library does not exist."
    );
    return undefined;
  }

  if (path.extname(selectedPath).toLowerCase() !== `.${extension}`) {
    vscode.window.showErrorMessage(
      `Please select a .${extension} library.`
    );
    return undefined;
  }

  return selectedPath;
}



function getFileUriMounts(dseFilePath: string): string[] {
  const content = fs.readFileSync(dseFilePath, "utf8");
  const lines = content.split(/\r?\n/);

  const dependencyPaths = new Set<string>();
  let inUsesSection = false;

  for (const line of lines) {
    const trimmedLine = line.trim();

    if (!trimmedLine || trimmedLine.startsWith("#")) {
      if (inUsesSection && !trimmedLine) {
        inUsesSection = false;
      }
      continue;
    }

    if (trimmedLine === "uses") {
      inUsesSection = true;
      continue;
    }

    if (!inUsesSection) {
      continue;
    }

    const tokens = trimmedLine.split(/\s+/);
    const fileUri = tokens.find(token => token.startsWith("file://"));

    if (!fileUri) {
      continue;
    }

    let dependencyPath: string;

    try {
      const uri = new URL(fileUri);

      if (uri.protocol !== "file:" || uri.hostname) {
        throw new Error("Only local file:// URIs are supported.");
      }

      dependencyPath = decodeURIComponent(uri.pathname);
    } catch (error) {
      throw new Error(
        `Invalid file URI "${fileUri}": ${error}`
      );
    }

    if (!path.posix.isAbsolute(dependencyPath)) {
      throw new Error(
        `file:// dependency must use an absolute path: ${fileUri}`
      );
    }

    // The extension runs on Windows for local WSL development.
    const localPath = !isCodespace && !isRemoteSSH
      ? convertToWinPath(dependencyPath)
      : dependencyPath;

    if (!fs.existsSync(localPath)) {
      throw new Error(
        `Referenced file:// dependency does not exist: ${dependencyPath}`
      );
    }

    dependencyPaths.add(path.posix.normalize(dependencyPath));
  }

  // Mount each dependency at the same absolute path inside the builder.
  // The complete workspace is already mounted at /workspaces
  // in Codespaces. Do not create additional mounts for paths
  // inside that workspace.
  return Array.from(dependencyPaths)
    .filter(dependencyPath =>
      !(
        isCodespace &&
        (
          dependencyPath === "/workspaces" ||
          dependencyPath.startsWith("/workspaces/")
        )
      )
    )
    .map(dependencyPath =>
      `-v "${dependencyPath}:${dependencyPath}:ro"`
    );
}


function getSimulationLaunchPath(projectDir: string): string {
  return path.join(projectDir, "out", "sim", "plugins", "vscode", "launch.json");
}

function generateDebugLaunchConfig(activeFileDirPath: string): string | undefined {
  try {
    const windowsSimulation = isWindowsSimulation(activeFileDirPath);

    if (windowsSimulation && process.platform !== "win32") {
      throw new Error("Windows simulations must be debugged from a Windows VS Code extension host.");
    }

    const simDir = path.join(activeFileDirPath, "out", "sim");

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(
      vscode.Uri.file(activeFileDirPath)
    );

    if (!workspaceFolder) {
      throw new Error("Could not determine the DSE workspace root.");
    }

    const launchJsonPath = getSimulationLaunchPath(activeFileDirPath);
    const vscodeDir = path.dirname(launchJsonPath);
    const modelNames = getSimulationModelNames(activeFileDirPath);

    if (modelNames.length === 0) {
      console.warn("No models found. Skipping launch.json generation.");
      return;
    }

    const gdbExecutablePath = windowsSimulation ? "" : getGdbExecutablePath();

    const simDirForDebugger =
      isCodespace || isRemoteSSH
        ? simDir
        : convertToMntPath(simDir.replace(/\\/g, "/"));

    const workingDirectory =
      isCodespace || isRemoteSSH
        ? activeFileDirPath
        : convertToMntPath(activeFileDirPath.replace(/\\/g, "/"));

    const dseConfigurations = modelNames.map(modelName => {
      const modelLibraryPath = path.posix.join(
        simDirForDebugger.replace(/\\/g, "/"),
        "model",
        modelName.toLowerCase(),
        "lib"
      );

      const config: Record<string, any> = {
        name: `DSE: Debug ${modelName}`,
        dseModelName: modelName,
        type: "cppdbg",
        request: "launch",
        dseProjectDir: windowsSimulation ? activeFileDirPath : workingDirectory,
        dseAstYamlPath: astYamlPath,
        program: windowsSimulation
          ? path.join(simDir, "bin", "x64", modelName.toLowerCase() === "simbus" ? "simbus.exe" : "modelc.exe")
          : gdbExecutablePath,
        cwd: windowsSimulation ? simDir : workingDirectory,
        MIMode: "gdb",
        targetArchitecture: "x64",
        customLaunchSetupCommands: [
          {
            text: "-target-select remote localhost:2159",
            description: "Connect to Simer GDB server",
            ignoreFailures: false
          }
        ],
        launchCompleteCommand: "None",
        stopAtConnect: true,
        stopAtEntry: false,
        additionalSOLibSearchPath: windowsSimulation
          ? path.join(simDir, "model", modelName.toLowerCase(), "lib")
          : modelLibraryPath,
        setupCommands: [
          {
            text: "set pagination off",
            ignoreFailures: true
          },
          {
            text: "set debuginfod enabled off",
            ignoreFailures: true
          },
          {
            text: "set breakpoint pending on",
            ignoreFailures: true
          }
        ]
      };

      if (windowsSimulation) {
        config.miDebuggerPath = vscode.workspace.getConfiguration("dse").get<string>(
          "windowsGdbPath", "C:\\msys64\\mingw64\\bin\\gdb.exe"
        );
      } else if (!isCodespace && !isRemoteSSH) {
        config.pipeTransport = {
          pipeCwd: "C:\\Windows\\System32",
          pipeProgram: "C:\\Windows\\System32\\wsl.exe",
          pipeArgs: [
            "-d",
            "Ubuntu-22.04",
            "--exec",
            "/bin/bash",
            "-c"
          ],
          debuggerPath: "/usr/bin/gdb"
        };
      }

      return config;
    });

    let launchConfig: Record<string, any> = {
      version: "0.2.0",
      configurations: []
    };

    if (fs.existsSync(launchJsonPath)) {
      const existingContent = fs.readFileSync(launchJsonPath, "utf8");

      try {
        launchConfig = JSON.parse(existingContent);

        if (
          !launchConfig ||
          typeof launchConfig !== "object" ||
          Array.isArray(launchConfig)
        ) {
          throw new Error("Invalid launch.json structure.");
        }

        if (
          launchConfig.configurations !== undefined &&
          !Array.isArray(launchConfig.configurations)
        ) {
          throw new Error(
            "The configurations property in launch.json must be an array."
          );
        }
      } catch (error) {
        throw new Error(
          `Could not safely read existing launch.json. It was not modified. Details: ${error}`
        );
      }
    }

    const existingConfigurations = launchConfig.configurations || [];

    const userConfigurations = existingConfigurations.filter(
      (config: any) =>
        typeof config.name !== "string" ||
        !config.name.startsWith("DSE: Debug ")
    );

    launchConfig.configurations = [
      ...userConfigurations,
      ...dseConfigurations
    ];

    if (!launchConfig.version) {
      launchConfig.version = "0.2.0";
    }

    fs.mkdirSync(vscodeDir, { recursive: true });

    fs.writeFileSync(
      launchJsonPath,
      JSON.stringify(launchConfig, null, 2) + "\n",
      "utf8"
    );

    console.log(`Updated debugger configuration: ${launchJsonPath}`);

    return launchJsonPath;

  } catch (error) {
    console.error("Failed to generate debugger configuration:", error);

    vscode.window.showErrorMessage(
      `Failed to generate debugger configuration: ${error}`
    );
  }
}


function getGdbExecutablePath(): string {
  const executablePath = path.join(
    tmpdir(),
    tmpGdbDir,
    "modelc-simer"
  );

  return isCodespace || isRemoteSSH
    ? executablePath
    : convertToMntPath(executablePath.replace(/\\/g, "/"));
}

function getSimulationModelNames(activeFileDirPath: string): string[] {
  const simulationPath = path.join(
    activeFileDirPath,
    "out",
    "sim",
    "data",
    "simulation.yaml"
  );

  if (!fs.existsSync(simulationPath)) {
    throw new Error(`Simulation YAML not found: ${simulationPath}`);
  }

  const yamlContent = fs.readFileSync(simulationPath, "utf8");
  const documents = parseAllDocuments(yamlContent);

  const modelNames: string[] = [];

  for (const document of documents) {
    const data = document.toJS();

    if (data?.kind === "Stack" && Array.isArray(data.spec?.models)) {
      for (const model of data.spec.models) {
        if (typeof model.name === "string") {
          modelNames.push(model.name);
        }
      }
    }
  }
  return [...new Set(modelNames)];
}


interface DwarfSourceInfo {
  available: boolean;
  sourceFiles: string[];
}


function executeObjdump(
  args: string[],
  libraryPath: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const objdump = "x86_64-w64-mingw32-objdump";

    const handleResult = (
      error: Error | null,
      stdout: string,
      stderr: string
    ) => {
      if (error) {
        reject(new Error(stderr || error.message));
        return;
      }
      resolve(stdout);
    };

    if (process.platform === "win32") {
      const linuxLibraryPath = convertToMntPath(
        libraryPath.replace(/\\/g, "/")
      );

      execFile(
        "wsl.exe",
        [
          "-d",
          "Ubuntu-22.04",
          "--exec",
          objdump,
          ...args,
          linuxLibraryPath
        ],
        { maxBuffer: 40 * 1024 * 1024 },
        handleResult
      );
    } else {
      execFile(
        objdump,
        [...args, libraryPath],
        { maxBuffer: 40 * 1024 * 1024 },
        handleResult
      );
    }
  });
}


function executeReadelf(
  args: string[],
  libraryPath: string
): Promise<string> {
  return new Promise((resolve, reject) => {

    // Local Windows VS Code: execute readelf through WSL.
    if (process.platform === "win32") {
      const linuxLibraryPath = convertToMntPath(
        libraryPath.replace(/\\/g, "/")
      );

      execFile(
        "wsl.exe",
        [
          "-d",
          "Ubuntu-22.04",
          "--exec",
          "readelf",
          ...args,
          linuxLibraryPath
        ],
        { maxBuffer: 20 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(stderr || error.message));
            return;
          }

          resolve(stdout);
        }
      );

    } else {
      // Codespaces, DevDock and Remote SSH: execute natively.
      execFile(
        "readelf",
        [...args, libraryPath],
        { maxBuffer: 20 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(stderr || error.message));
            return;
          }

          resolve(stdout);
        }
      );
    }
  });
}


async function getDwarfSourceInfo(
  libraryPath: string,
  modelName: string
): Promise<DwarfSourceInfo> {
  try {
    const isDll = [".dll", ".exe"].includes(path.extname(libraryPath).toLowerCase());

    const executeTool = isDll ? executeObjdump : executeReadelf;

    // Inspect available debug sections.
    const sectionOutput = isDll
      ? await executeTool(["-h"], libraryPath)
      : await executeTool(["-S", "--wide"], libraryPath);

    const hasDebugInfo = /\.z?debug_info\b/.test(sectionOutput);
    const hasDebugLine = /\.z?debug_line\b/.test(sectionOutput);

    if (!hasDebugInfo || !hasDebugLine) {
      vscode.window.showWarningMessage(
        `Debug information is unavailable in ${path.basename(libraryPath)}. ` +
        "Source-level debugging may not be possible. " +
        "Please rebuild the model with debug information enabled (-g)."
      );

      return {
        available: false,
        sourceFiles: []
      };
    }

    // Extract DWARF compilation-unit information.
    const dwarfOutput = await executeTool(
      isDll
        ? ["--dwarf=info", "--wide"]
        : ["--debug-dump=info", "--wide"],
      libraryPath
    );

    const compilationUnits = dwarfOutput.split(
      /(?=^\s*<0><)/m
    );

    const sourceFiles = new Set<string>();

    for (const unit of compilationUnits) {
      if (!unit.includes("DW_TAG_compile_unit")) {
        continue;
      }

      const nameMatch = unit.match(/DW_AT_name\s*:\s*(.+)/);
      const compDirMatch = unit.match(/DW_AT_comp_dir\s*:\s*(.+)/);

      if (!nameMatch) {
        continue;
      }

      const extractAttributeValue = (
        match: RegExpMatchArray | null
      ): string => {
        if (!match) {
          return "";
        }

        const value = match[1].trim();

        const valueMatch = value.match(
          /^\([^)]*\)\s*(?:\(offset:\s*[^)]*\):\s*)?(.*)$/
        );

        return valueMatch ? valueMatch[1].trim() : value;
      };

      const sourceName = extractAttributeValue(nameMatch);
      const compilationDir = extractAttributeValue(compDirMatch);

      if (
        !sourceName ||
        sourceName === "<built-in>" ||
        sourceName.startsWith("<")
      ) {
        continue;
      }

      const isWindowsAbsolute = (value: string) =>
        /^[a-zA-Z]:[\\/]/.test(value);

      let sourcePath: string;

      if (isWindowsAbsolute(sourceName)) {
        sourcePath = path.win32.normalize(sourceName);
      } else if (path.posix.isAbsolute(sourceName)) {
        sourcePath = path.posix.normalize(sourceName);
      } else if (isWindowsAbsolute(compilationDir)) {
        sourcePath = path.win32.normalize(
          path.win32.join(compilationDir, sourceName)
        );
      } else {
        sourcePath = path.posix.normalize(
          path.posix.join(compilationDir, sourceName)
        );
      }

      sourceFiles.add(sourcePath);
    }

    const files = [...sourceFiles];

    console.log(
      `DWARF source files for ${modelName}:`,
      files
    );

    if (files.length === 0) {
      vscode.window.showWarningMessage(
        `DWARF debug information exists in ${path.basename(libraryPath)}, ` +
        "but no compilation-unit source paths could be extracted."
      );
    }

    return {
      available: true,
      sourceFiles: files
    };

  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    vscode.window.showErrorMessage(
      `Unable to inspect debug information in ${path.basename(libraryPath)}: ${message}`
    );

    return {
      available: false,
      sourceFiles: []
    };
  }
}



interface SourceDiscoveryResult {
  matches: Map<string, string>;
  ambiguous: Map<string, string[]>;
  unresolved: string[];
  manuallySelectedFiles: string[];
}


async function locateUnresolvedSourceFiles(
  dwarfPaths: string[],
  matches: Map<string, string>,
  ambiguous: Map<string, string[]>,
  manuallySelectedFiles: string[]
): Promise<string[]> {

  const unresolved: string[] = [];

  const openSourceFiles = vscode.workspace.textDocuments.filter(
    document =>
      document.uri.scheme === "file" &&
      [
        ".c", ".cc", ".cpp", ".cxx",
        ".h", ".hh", ".hpp", ".hxx"
      ].includes(path.extname(document.uri.fsPath).toLowerCase())
  );

  for (const dwarfPath of dwarfPaths) {

    // Skip files that are already mapped.
    if (matches.has(dwarfPath)) {
      continue;
    }

    const dwarfFileName = path.posix
      .basename(dwarfPath.replace(/\\/g, "/"))
      .toLowerCase();

    const quickPickItems: (vscode.QuickPickItem & {
      filePath?: string;
      browse?: boolean;
    })[] = [];

    const addCandidate = (candidate: string) => {
      const candidateFileName = path.basename(candidate).toLowerCase();

      // Only show files with the same filename.
      if (candidateFileName !== dwarfFileName) {
        return;
      }

      // Avoid duplicate entries.
      if (quickPickItems.some(item =>
        item.filePath &&
        path.resolve(item.filePath).toLowerCase() ===
        path.resolve(candidate).toLowerCase()
      )) {
        return;
      }

      quickPickItems.push({
        label: path.basename(candidate),
        description: candidate,
        filePath: candidate
      });
    };

    // Include matching files already open in VS Code.
    for (const document of openSourceFiles) {
      addCandidate(document.uri.fsPath);
    }

    // Include previously selected source files.
    for (const candidate of manuallySelectedFiles) {
      addCandidate(candidate);
    }

    // Include ambiguous candidates from the previous repository search.
    for (const candidate of ambiguous.get(dwarfPath) || []) {
      addCandidate(candidate);
    }

    // Always allow the user to browse for another file.
    quickPickItems.push({
      label: "$(folder-opened) Browse for another file...",
      description: "Select the corresponding local source file",
      browse: true
    });

    const selected = await vscode.window.showQuickPick(
      quickPickItems,
      {
        title: "DSE Debug: Locate Source File",
        placeHolder:
          `Select the local file corresponding to "${dwarfPath}"`,
        ignoreFocusOut: true,
        matchOnDescription: true
      }
    );

    // User skipped this file.
    if (!selected) {
      unresolved.push(dwarfPath);
      continue;
    }

    let selectedPath = selected.filePath;

    // Browse for a source file.
    if (selected.browse) {
      const selectedFiles = await vscode.window.showOpenDialog({
        title: "DSE Debug: Select Source File",
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        openLabel: "Select Source File",
        filters: {
          "C/C++ Source Files": [
            "c", "cc", "cpp", "cxx",
            "h", "hh", "hpp", "hxx"
          ]
        }
      });

      selectedPath = selectedFiles?.[0]?.fsPath;
    }

    // No file selected or selected file no longer exists.
    if (!selectedPath || !fs.existsSync(selectedPath)) {
      unresolved.push(dwarfPath);
      continue;
    }

    // Save the mapping.
    matches.set(dwarfPath, selectedPath);

    // Keep this file available for subsequent retries.
    const normalizedSelectedPath = path.resolve(selectedPath).toLowerCase();

    if (!manuallySelectedFiles.some(file =>
      path.resolve(file).toLowerCase() === normalizedSelectedPath
    )) {
      manuallySelectedFiles.push(selectedPath);
    }

    // Remove any previous ambiguity for this file.
    ambiguous.delete(dwarfPath);

    console.log(
      `Mapped DWARF source: ${dwarfPath} -> ${selectedPath}`
    );
  }

  return unresolved;
}



async function discoverLocalSourceFiles(
  dwarfSourceFiles: string[],
  windowsSimulation = false
): Promise<SourceDiscoveryResult> {

  const matches = new Map<string, string>();
  const ambiguous = new Map<string, string[]>();
  const unresolved: string[] = [];
  const manuallySelectedFiles: string[] = [];

  // Stage 1: Resolve paths that already exist locally.
  for (const dwarfPath of dwarfSourceFiles) {
    const localPath = resolveDwarfSourcePath(dwarfPath);

    if (localPath) {
      matches.set(dwarfPath, localPath);
    } else if (!isExternalDwarfSource(dwarfPath, windowsSimulation)) {
      unresolved.push(dwarfPath);
    }
  }

  // Stage 2: Ask the user to select a repository or individual files.
  if (unresolved.length > 0) {

    const selection = await selectSourceInput(unresolved);

    if (!selection) {
      console.log("Source selection cancelled.");

      return {
        matches,
        ambiguous,
        unresolved,
        manuallySelectedFiles
      };
    }

    let candidateFiles: string[];

    if (selection.kind === "repository") {

      console.log("Selected source repository:", selection.path);

      candidateFiles = findSourceFiles(selection.path);

    } else {

      manuallySelectedFiles.push(...selection.paths);

      console.log(
        "Manually selected source files:",
        manuallySelectedFiles
      );

      candidateFiles = manuallySelectedFiles;
    }

    // Try to automatically map unresolved DWARF paths.
    for (const dwarfPath of [...unresolved]) {

      const minMatchComponents =
        selection.kind === "repository" ? 2 : 1;

      const candidates = findMatchingSourceFiles(
        dwarfPath,
        candidateFiles,
        minMatchComponents
      );

      if (candidates.length === 1) {

        matches.set(dwarfPath, candidates[0]);

        unresolved.splice(
          unresolved.indexOf(dwarfPath),
          1
        );

        console.log(
          `Automatically mapped ${dwarfPath} -> ${candidates[0]}`
        );

      } else if (candidates.length > 1) {

        ambiguous.set(dwarfPath, candidates);
      }
    }
  }

  // Stage 3: Ask the user to resolve unresolved and ambiguous files.
  const filesToSelect = [
    ...new Set([
      ...unresolved,
      ...ambiguous.keys()
    ])
  ];

  const remainingUnresolved = await locateUnresolvedSourceFiles(
    filesToSelect,
    matches,
    ambiguous,
    manuallySelectedFiles
  );

  unresolved.length = 0;
  unresolved.push(...remainingUnresolved);

  // Preserve the original DWARF compilation-unit order.
  const resolvedSourceFiles = [
    ...new Set(
      dwarfSourceFiles
        .map(dwarfPath => matches.get(dwarfPath))
        .filter((filePath): filePath is string => Boolean(filePath))
    )
  ];

  if (resolvedSourceFiles.length > 0) {

    // The first resolved DWARF source file is the primary file.
    const primarySourceFile = resolvedSourceFiles[0];

    // Open secondary files without taking focus.
    for (const localPath of resolvedSourceFiles.slice(1)) {

      const document = await vscode.workspace.openTextDocument(
        vscode.Uri.file(localPath)
      );

      await vscode.window.showTextDocument(document, {
        preview: false,
        preserveFocus: true
      });
    }

    // Open the primary file last and give it focus.
    const primaryDocument = await vscode.workspace.openTextDocument(
      vscode.Uri.file(primarySourceFile)
    );

    await vscode.window.showTextDocument(primaryDocument, {
      preview: false,
      preserveFocus: false
    });
  }

  return {
    matches,
    ambiguous,
    unresolved,
    manuallySelectedFiles
  };
}


vscode.window.onDidCloseTerminal((closedTerminal) => {
  if (closedTerminal === terminal) {
    terminal = undefined;
  }
});

function waitForFile(path: string, callback: () => void, interval = 1000) {
  let hasRun = false;
  const checkInterval = setInterval(() => {
    if (fs.existsSync(path) && !hasRun) {
      hasRun = true;
      clearInterval(checkInterval);
      callback();
    }
  }, interval);
}

function validateDiagnostics(
  activeEditor: typeof vscode.window.activeTextEditor,
  diagnosticCollection: vscode.DiagnosticCollection,
): boolean {
  if (!activeEditor) {
    return false;
  }
  const documentUri = activeEditor?.document.uri;
  const existingDiagnostics = diagnosticCollection.get(documentUri);
  if (existingDiagnostics && existingDiagnostics.length > 0) {
    return false;
  }
  return true;
}

function build(
  filePath: string,
  astOutputPath: string,
  extPath: string,
  activeFileDirPath: string,
  genSimulationPath: string,
  genTaskfilePath: string,
  activeFileName: string,
  astJsonPath: string,
) {
  const DSE_BUILDER_IMAGE = "ghcr.io/boschglobal/dse-builder:latest";

  const dockerConfigDir = isCodespace
    ? "/var/lib/docker/codespacemount/.persistedshare/.docker"
    : `\${DOCKER_CONFIG:-$HOME/.docker}`;
  const dseScriptName = path.basename(filePath);
  const workdir = activeFileDirPath;
  // Ensure the output directory exists before the builder writes generated files.
  fs.mkdirSync(path.join(workdir, "out"), { recursive: true });

  // Discover local file:// dependencies from the DSE script.
  let fileUriMounts: string[];

  try {
    fileUriMounts = getFileUriMounts(filePath);
  } catch (error) {
    vscode.window.showErrorMessage(
      `Unable to resolve DSE file dependencies: ${error}`
    );
    return;
  }

  const fileUriMountArgs = fileUriMounts.length > 0
    ? `${fileUriMounts.join(" \\\n          ")} \\\n`
    : "";

  const tmpPathBuild = path.join(tmpdir(), "build_completed");
  const buildCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPathBuild
    : convertToMntPath(tmpPathBuild.replace(/\\/g, "/"));

  const loginCmd = `echo "$AR_TOKEN" | docker login -u "$AR_USER" --password-stdin "$DSE_DOCKER_REPO"`;

  // Get git repo root and project directory (similar to Makefile)
  let repoRoot = workdir;
  let projDir = workdir;
  if (!isCodespace && !isRemoteSSH) {
    // Get git repo root: git rev-parse --show-toplevel
    exec("git rev-parse --show-toplevel", { cwd: workdir }, async (err, stdout) => {
      if (!err && stdout) {
        repoRoot = stdout.trim();
      }

      // Get git prefix: git rev-parse --show-prefix
      exec("git rev-parse --show-prefix", { cwd: workdir }, async (prefixErr, prefixStdout) => {
        if (!prefixErr && prefixStdout) {
          const prefix = prefixStdout.trim();
          projDir = `/repo/${prefix}`;
        } else {
          projDir = `/repo`;
        }

        // Build docker command with paths similar to Makefile
        const workdirMnt = convertToMntPath(workdir.replace(/\\/g, "/"));
        const repoRootMnt = convertToMntPath(repoRoot.replace(/\\/g, "/"));
        const envFilePath = await promptForEnvFilePrefix();
        terminal?.show();
        const envFileArg = envFilePath ? `--env-file ${convertToMntPath(envFilePath.replace(/\\/g, "/"))} \\\n          ` : "";

        const dockerCmd = `docker run -it --rm \\
          --user $(id -u):$(id -g) \\
          --group-add $(stat -c '%g' /var/run/docker.sock) \\
          -v ${dockerConfigDir}:/docker-config:ro \\
          -v ${workdirMnt}:/workdir \\
          -v ${repoRootMnt}:/repo \\
          ${fileUriMountArgs}-w ${projDir} \\
          ${envFileArg}-e DOCKER_CONFIG=/docker-config \\
          -e HOME=/workdir \\
          -e PROJDIR=${projDir} \\
          -e WORKDIR=${projDir} \\
          -e ENTRYWORKDIR=${workdirMnt} \\
          -e AR_USER -e AR_TOKEN -e GHE_USER -e GHE_TOKEN -e GHE_PAT \\
          -e DSE_DOCKER_REPO \\
          -v /var/run/docker.sock:/var/run/docker.sock \\
          ${DSE_BUILDER_IMAGE} ${dseScriptName} && touch ${buildCompletionStatusFile}`;

        const cmd = dockerLoginNeeded()
          ? `${loginCmd} && ${dockerCmd}`
          : dockerCmd;
        terminal?.sendText(cmd);
      });
    });
  } else {
    // For Codespace, also calculate git paths for nested Docker containers
    exec("git rev-parse --show-toplevel", { cwd: workdir }, async (err, stdout) => {
      if (!err && stdout) {
        repoRoot = stdout.trim();
      }

      exec("git rev-parse --show-prefix", { cwd: workdir }, async (prefixErr, prefixStdout) => {
        if (!prefixErr && prefixStdout) {
          const prefix = prefixStdout.trim();
          projDir = `/repo/${prefix}`;
        } else {
          projDir = `/repo`;
        }
        // In GitHub Codespaces using docker-outside-of-docker (DooD), the Docker daemon
        // does not resolve the workspace through the dev container's `/workspaces` mount.
        // Instead, it sees the repository under
        // `/var/lib/docker/codespacemount/workspace`. Without this remapping, bind
        // mounts expose an incomplete/stale workspace (e.g. only the `out/` directory),
        // causing the builder to fail to locate files such as `openloop.dse`.
        // Host paths seen by the Docker daemon
        const dockerWorkdir = workdir.replace(
          "/workspaces",
          daemonWorkspace
        );

        const dockerRepoRoot = repoRoot.replace(
          "/workspaces",
          daemonWorkspace
        );
        // In GitHub Codespaces, the Docker socket's group ID as seen inside the
        // builder container can differ from the host's group ID (e.g. host=0,
        // container=800). Determine the GID from the container's perspective so
        // `--group-add` grants the builder access to the mounted Docker socket for
        // nested Docker commands.
        // Determine the socket GID as seen INSIDE the builder container
        const socketGidCmd = `docker run --rm \
          -v /var/run/docker.sock:/var/run/docker.sock \
          --entrypoint sh \
          ${DSE_BUILDER_IMAGE} \
          -c 'stat -c "%g" /var/run/docker.sock'`;

        exec(socketGidCmd, async (gidErr, gidStdout) => {
          const socketGid =
            !gidErr && gidStdout ? gidStdout.trim() : "0";

          console.log("Docker socket GID:", socketGid);
          const envFilePath = await promptForEnvFilePrefix();
          terminal?.show();
          const envFileArg = envFilePath ? `--env-file ${convertToMntPath(envFilePath.replace(/\\/g, "/"))} \\\n            ` : "";

          const dockerCmd = `docker run -it --rm \\
            --user $(id -u):$(id -g) \\
            --group-add ${socketGid} \\
            -v ${dockerConfigDir}:/docker-config:ro \\
            -v ${dockerWorkdir}:/workdir \\
            -v ${daemonWorkspace}:/workspaces \\
            -v ${dockerRepoRoot}:/repo \\
            ${fileUriMountArgs}-w ${projDir} \\
            ${envFileArg}-e DOCKER_CONFIG=/docker-config \\
            -e HOME=/workdir \\
            -e PROJDIR=${projDir} \\
            -e WORKDIR=${projDir} \\
            -e ENTRYWORKDIR=${dockerWorkdir} \\
            -e AR_USER -e AR_TOKEN -e GHE_USER -e GHE_TOKEN -e GHE_PAT \\
            -e DSE_DOCKER_REPO \\
            -v /var/run/docker.sock:/var/run/docker.sock \\
            ${DSE_BUILDER_IMAGE} ${dseScriptName} && touch ${buildCompletionStatusFile}`;

          const cmd = dockerLoginNeeded()
            ? `${loginCmd} && ${dockerCmd}`
            : dockerCmd;
          terminal?.sendText(cmd);
        });
      });
    });
  }

  simulationYamlPath = path.join(activeFileDirPath, "out/simulation.yaml");

  const startTime = Date.now();
  const interval = setInterval(() => {
    if (fs.existsSync(genSimulationPath) && fs.existsSync(genTaskfilePath) && fs.existsSync(tmpPathBuild)) {
      clearInterval(interval);
      // openFile(genSimulationPath); // makes activeFileDirPath to the out folder path
      // removeFile(path.join(activeFileDirPath, 'out', activeFileName + ".json"));      

      tmpterminal?.sendText(`rm -f /tmp/dse_*`);
      setVars(astJsonPath, terminal);

      //if 'post_build.sh' is present in active dsl dir path it gets executed.
      const execFile = "post_build.sh";
      const postBuildPath = path.join(activeFileDirPath, execFile);
      if (fs.existsSync(postBuildPath)) {
        waitForFile(tmpPathBuild, () => {
          console.log(`executing ${execFile}`);
          terminal?.sendText(`sh ${execFile}`);
          removeFile(tmpPathBuild);
        });
      }
    } else if (Date.now() - startTime > timeout) {
      clearInterval(interval);
    }
  }, checkInterval);
}

function isExternalDwarfSource(
  dwarfPath: string,
  windowsSimulation = false
): boolean {
  const normalized = dwarfPath.replace(/\\/g, "/").toLowerCase();

  const externalPathPatterns = [
    "/_deps/",
    "/mingw/",
    "/mingw-w64/",
    "/mingw-w64-crt/",
    "/gcc/",
    "/lib/gcc/",
    "/usr/include/",
    "/windows kits/"
  ];

  // Skip /__w/ only for Linux, DevDock and Codespaces.
  if (!windowsSimulation) {
    externalPathPatterns.push("/__w/");
  }

  return externalPathPatterns.some(pattern =>
    normalized.includes(pattern)
  );
}

function resolveDwarfSourcePath(
  dwarfPath: string
): string | undefined {
  const normalizedPath = dwarfPath.replace(/\\/g, "/");

  const candidates = [dwarfPath];

  // Convert WSL paths to Windows paths when running locally on Windows.
  if (
    process.platform === "win32" &&
    /^\/mnt\/[a-z]\//i.test(normalizedPath)
  ) {
    candidates.push(convertToWinPath(normalizedPath));
  }

  return candidates.find(candidate =>
    fs.existsSync(candidate) &&
    fs.statSync(candidate).isFile()
  );
}

function findSourceFiles(root: string): string[] {
  const sourceFiles: string[] = [];

  const supportedExtensions = new Set([
    ".c", ".cc", ".cpp", ".cxx",
    ".h", ".hh", ".hpp", ".hxx"
  ]);

  const ignoredDirectories = new Set([
    ".git",
    "node_modules"
  ]);

  function scan(directory: string): void {
    let entries: fs.Dirent[];

    try {
      entries = fs.readdirSync(directory, {
        withFileTypes: true
      });
    } catch (error) {
      console.warn(`Unable to scan source directory ${directory}:`, error);
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) {
          scan(fullPath);
        }
      } else if (
        entry.isFile() &&
        supportedExtensions.has(path.extname(entry.name).toLowerCase())
      ) {
        sourceFiles.push(fullPath);
      }
    }
  }

  scan(root);

  console.log(`Discovered ${sourceFiles.length} source files under ${root}`);

  return sourceFiles;
}



function findMatchingSourceFiles(
  dwarfPath: string,
  localSourceFiles: string[],
  minMatchComponents = 2
): string[] {
  const dwarfParts = dwarfPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map(part => part.toLowerCase());

  const scoredCandidates = localSourceFiles.map(localPath => {
    const localParts = localPath
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean)
      .map(part => part.toLowerCase());

    let score = 0;

    // Compare path components from the end.
    while (
      score < dwarfParts.length &&
      score < localParts.length &&
      dwarfParts[dwarfParts.length - 1 - score] ===
      localParts[localParts.length - 1 - score]
    ) {
      score++;
    }

    return { localPath, score };
  });

  const bestScore = Math.max(
    0,
    ...scoredCandidates.map(candidate => candidate.score)
  );

  // Reject weak matches.
  if (bestScore < minMatchComponents) {
    return [];
  }

  return scoredCandidates
    .filter(candidate => candidate.score === bestScore)
    .map(candidate => candidate.localPath);
}

function isWindowsSimulation(activeFileDirPath: string): boolean {
  const simDir = path.join(activeFileDirPath, "out", "sim");

  const candidates = [
    path.join(simDir, "bin", "simer.exe"),
    path.join(simDir, "bin", "x64", "simer.exe")
  ];

  const detected = candidates.some(fs.existsSync);

  console.log("DSE Windows simulation detection:", {
    simDir,
    candidates,
    detected
  });

  return detected;
}

function terminalSetupWindows(
  currentTerminal: vscode.Terminal | undefined,
  name: string
): vscode.Terminal {
  if (
    !currentTerminal ||
    currentTerminal.exitStatus !== undefined ||
    currentTerminal.name !== name
  ) {
    return vscode.window.createTerminal({
      name,
      shellPath: "powershell.exe"
    });
  }

  return currentTerminal;
}

function stopWindowsDebugProcess(): void {
  windowsDebugProcess.stop();
}

function startWindowsDebugProcess(
  projectDir: string,
  modelName: string,
  debuggerPath: string
): Promise<void> {
  if (windowsDebugProcess.running) {
    return Promise.reject(new Error("A Windows Simer debug session is already running."));
  }

  const simDir = path.join(projectDir, "out", "sim");
  const simerPath = path.join(simDir, "bin", "simer.exe");
  const serverPath = path.join(path.parse(simDir).root, "usr", "bin", "gdbserver.exe");
  if (!debuggerPath || !fs.existsSync(debuggerPath)) {
    return Promise.reject(new Error(`Windows GDB not found: ${debuggerPath}. Configure dse.windowsGdbPath.`));
  }
  if (!fs.existsSync(serverPath)) {
    return Promise.reject(new Error(`Windows gdbserver not found: ${serverPath}. See the Windows debugger setup documentation.`));
  }

  windowsDebugOutput ??= vscode.window.createOutputChannel("DSE Windows Simer");
  windowsDebugOutput.clear();
  windowsDebugOutput.show(true);

  return windowsDebugProcess.start(
    simerPath,
    ["-gdbserver", modelName, "-logger", "2"],
    {
      cwd: simDir,
      env: { ...process.env, PATH: `${path.dirname(debuggerPath)}${path.delimiter}${process.env.PATH ?? ""}` }
    },
    text => windowsDebugOutput?.append(text)
  );
}

function run(
  astYamlPath: string,
  activeFileDirPath: string,
  debug: boolean,
  debugModel?: string
) {
  const simDir = path.join(activeFileDirPath, "out", "sim");

  // Windows package: execute SIMER natively, not through WSL or Docker.
  if (isWindowsSimulation(activeFileDirPath)) {
    if (debug) {
      vscode.window.showErrorMessage(
        "Windows SIMER debugging is not configured yet. Normal Windows simulation can be started."
      );
      return;
    }

    const simerExe = path.join(simDir, "bin", "simer.exe");

    if (!fs.existsSync(simerExe)) {
      vscode.window.showErrorMessage(
        `Windows SIMER executable not found: ${simerExe}`
      );
      return;
    }

    terminal = terminalSetupWindows(terminal, "Simer Windows");

    terminal.show();

    // Equivalent to:
    // cd out/sim
    // bin/simer.exe -env glue:SIMBUS_LOGLEVEL=3
    const command = [
      `Set-Location -LiteralPath '${simDir.replace(/'/g, "''")}'`,
      '& ".\\bin\\simer.exe" -env "glue:SIMBUS_LOGLEVEL=3"'
    ].join("; ");

    terminal.sendText(command);

    return;
  }

  // Linux package: retain the existing Docker-based SIMER implementation.
  const DSE_SIMER_IMAGE = "ghcr.io/boschglobal/dse-simer:latest";

  const simPath = isCodespace || isRemoteSSH
    ? path.join(
      activeFileDirPath.replace("/workspaces", daemonWorkspace),
      "out/sim"
    )
    : convertToMntPath(
      simDir.replace(/\\/g, "/")
    );

  // Ensure model files are accessible to the SIMER runtime.
  const shellQuote = (value: string) =>
    `'${value.replace(/'/g, "'\\''")}'`;

  const modelDir = path.join(simDir, "model");

  const fixModelPermissions = isCodespace || isRemoteSSH
    ? `chmod -R a+rX ${shellQuote(modelDir)} && `
    : "";

  const tmpPath = path.join(tmpdir(), tmpSimRun);

  const simCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPath
    : convertToMntPath(tmpPath.replace(/\\/g, "/"));

  const gdbExecutablePath = getGdbExecutablePath();

  const extractGdbExecutable = debug
    ? `(
        container_id=$(docker create "${DSE_SIMER_IMAGE}") &&
        mkdir -p "$(dirname "${gdbExecutablePath}")" &&
        docker cp "$container_id:/usr/local/bin/modelc" "${gdbExecutablePath}" &&
        docker rm "$container_id" >/dev/null &&
        chmod +x "${gdbExecutablePath}"
      ) && `
    : "";

  const debugParams = debug && debugModel
    ? `-gdbserver ${debugModel} -logger 2 -timeout 5`
    : "";

  const debugPort = debug && debugModel
    ? "-p 2159:2159"
    : "";

  const stopPreviousSimer = debug && debugModel
    ? `docker ps -q --filter ancestor=${DSE_SIMER_IMAGE} --filter publish=2159 | xargs -r docker kill && `
    : "";

  const gdbReadyPath = isCodespace || isRemoteSSH
    ? path.join(tmpdir(), tmpGdbReady)
    : convertToMntPath(
      path.join(tmpdir(), tmpGdbReady).replace(/\\/g, "/")
    );

  const dockerCmd = debug && debugModel
    ? `${fixModelPermissions}${stopPreviousSimer}${extractGdbExecutable}container_id=$(docker run -d --rm \\
      ${debugPort} \\
      -v ${simPath}:/sim \\
      ${DSE_SIMER_IMAGE} ${debugParams}) && \\
      echo "Waiting for GDB server..." && \\
      until docker logs "$container_id" 2>&1 | grep -q "Listening on port 2159"; do \\
        if ! docker inspect -f '{{.State.Running}}' "$container_id" 2>/dev/null | grep -q true; then \\
          echo "Simer exited before GDB server became ready"; \\
          docker logs "$container_id"; \\
          exit 1; \\
        fi; \\
        sleep 0.2; \\
      done && \\
      touch ${gdbReadyPath} && \\
      docker logs -f "$container_id"`
    : `${fixModelPermissions}${extractGdbExecutable}docker run -it --rm \\
      -v ${simPath}:/sim \\
      ${DSE_SIMER_IMAGE} && touch ${simCompletionStatusFile}`;

  terminal?.sendText(`docker pull ${DSE_SIMER_IMAGE}`);
  terminal?.sendText(dockerCmd);

  const postRunFile = "post_run.sh";
  const postRunPath = path.join(activeFileDirPath, postRunFile);

  if (fs.existsSync(postRunPath)) {
    waitForFile(tmpPath, () => {
      console.log(`executing ${postRunFile}`);
      terminal?.sendText(`sh ${postRunFile}`);
    });

    removeFile(tmpPath);
  }
}

function clean(all: boolean = false) {
  const tmpPathClean = path.join(tmpdir(), "clean_completed");
  const cleanCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPathClean
    : convertToMntPath(tmpPathClean.replace(/\\/g, "/"));

  const tmpPathCleanall = path.join(tmpdir(), "cleanall_completed");
  const cleanallCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPathCleanall
    : convertToMntPath(tmpPathCleanall.replace(/\\/g, "/"));

  const execFile = "post_clean.sh";
  const postCleanPath = path.join(dseDirPath, execFile);

  if (all === false) {
    const cleanCmd = isCodespace || isRemoteSSH
      ? `sudo sh -c 'if [ -d out/ ]; then find out -mindepth 1 -maxdepth 1 ! -name downloads -exec rm -rf {} +; fi' && touch ${cleanCompletionStatusFile}`
      : `if [ -d out/ ]; then find out -mindepth 1 -maxdepth 1 ! -name downloads -exec rm -rf {} +; fi && touch ${cleanCompletionStatusFile}`;
    terminal?.sendText(cleanCmd);
    if (fs.existsSync(postCleanPath)) {
      waitForFile(tmpPathClean, () => {
        console.log(`executing ${execFile}`);
        terminal?.sendText(`sh ${execFile}`);
        removeFile(tmpPathClean);
      });
    }
  } else {
    const cleanallCmd = isCodespace || isRemoteSSH
      ? `sudo rm -rf out && touch ${cleanallCompletionStatusFile}`
      : `rm -rf out && touch ${cleanallCompletionStatusFile}`;
    terminal?.sendText(cleanallCmd);
    if (fs.existsSync(postCleanPath)) {
      waitForFile(tmpPathCleanall, () => {
        console.log(`executing ${execFile}`);
        terminal?.sendText(`sh ${execFile}`);
        removeFile(tmpPathCleanall);
      });
    }
  }
}

function setVars(astJsonPath: string, terminal: vscode.Terminal | undefined) {
  try {
    const rawData = fs.readFileSync(astJsonPath, "utf-8");
    const jsonData = JSON.parse(rawData);

    // setting env vars
    jsonData.children.stacks.forEach((stack: { env_vars: any[] }) => {
      stack.env_vars?.forEach((envVar) => {
        const name = envVar.object.payload.env_var_name.value;
        const value = envVar.object.payload.env_var_value.value;
        envVars[name] = value;
        terminal?.sendText(`export ${name}=${value}`);
      });
    });
  } catch (err) {
    console.error(err);
  }
}

function getActiveFileInfo(
  editor: vscode.TextEditor,
): [string, string, string, string] {
  const filePath = editor.document.uri.fsPath;
  const activeFileExt = path.extname(filePath);
  const activeFileName = path.basename(filePath, path.extname(filePath));
  const activeFileDirPath = path.dirname(filePath);
  dseDirPath = activeFileDirPath;
  return [filePath, activeFileExt, activeFileName, activeFileDirPath];
}

function removeFile(filePath: string) {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function clearTempFiles() {
  const fileNames: string[] = [
    tmpPreBuild,
    tmpPreRun,
    tmpPreClean,
    tmpPreCleanall,
    tmpSimRun,
    tmpBuild,
    tmpGdbReady,
  ];
  fileNames.forEach((file) => {
    const fullPath = path.join(tmpdir(), file);

    try {
      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      }
    } catch (err) {
      console.error(`Could not remove temporary path ${fullPath}:`, err);
    }
  });
}

function terminalSetup(
  terminal: vscode.Terminal | undefined,
  name?: string,
): vscode.Terminal | undefined {
  const terminalName = name ?? (
    isCodespace || isRemoteSSH ? "Codespace Terminal" : "WSL Terminal"
  );

  if (!terminal || terminal.exitStatus !== undefined || terminal.name !== terminalName) {
    if (isCodespace || isRemoteSSH) {
      terminal = vscode.window.createTerminal({
        name: terminalName,
        shellPath: "/bin/bash",
      });
      console.log("Running inside GitHub Codespaces");
    } else {
      terminal = vscode.window.createTerminal({
        name: terminalName,
        shellPath: "wsl.exe",
      });
      console.log("Running on local VS Code");
    }
  }
  return terminal;
}

// converting path to the mount path in WSL
function convertToMntPath(winPath: string): string {
  return winPath
    .replace(/\\/g, "/")
    .replace(/^([A-Za-z]):/, (_, drive) => `/mnt/${drive.toLowerCase()}`);
}

function convertToWinPath(mntPath: string): string {
  return mntPath
    .replace(/^\/mnt\/([a-z])\//, (_, drive) => `${drive.toUpperCase()}:\\`)
    .replace(/\//g, "\\");
}

async function promptForEnvFilePrefix(): Promise<string> {
  const loadChoice = await vscode.window.showQuickPick(
    [
      { label: "Yes", description: "Load variables from an env file" },
      { label: "No", description: "Continue without loading an env file" },
    ],
    {
      title: "Build: Load Env File",
      placeHolder: "Select whether to load an env file before running docker build",
      ignoreFocusOut: true,
    },
  );

  if (!loadChoice || loadChoice.label !== "Yes") {
    return "";
  }

  const envCandidateGroups = await Promise.all([
    vscode.workspace.findFiles("**/.env*", "**/node_modules/**", 200),
  ]);
  const envCandidatesMap = new Map<string, vscode.Uri>();
  envCandidateGroups.flat().forEach((uri) => {
    envCandidatesMap.set(uri.fsPath, uri);
  });
  const envCandidates = Array.from(envCandidatesMap.values());

  const envFilePickItems: vscode.QuickPickItem[] = envCandidates.map((uri) => ({
    label: path.basename(uri.fsPath),
    description: uri.fsPath,
  }));

  envFilePickItems.unshift({
    label: "$(folder-opened) Browse...",
    description: "Pick any file from disk",
  });

  const pickedEnvFile = await vscode.window.showQuickPick(envFilePickItems, {
    title: "Build: Select Env File",
    placeHolder: "Choose an env file to pass into the docker build command",
    ignoreFocusOut: true,
  });

  if (!pickedEnvFile) {
    return "";
  }

  let envFilePath = "";
  if (pickedEnvFile.label === "$(folder-opened) Browse...") {
    const selection = await vscode.window.showOpenDialog({
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      openLabel: "Load Env File",
      filters: {
        "Env Files": ["env*"],
      },
    });

    if (!selection || selection.length === 0) {
      return "";
    }

    envFilePath = selection[0].fsPath;
  } else {
    envFilePath = pickedEnvFile.description ?? "";
  }

  if (!envFilePath) {
    return "";
  }

  const confirmChoice = await vscode.window.showQuickPick(
    [
      { label: "Load", description: path.basename(envFilePath) },
      { label: "Cancel", description: "Do not load env file" },
    ],
    {
      title: "Build: Confirm Env File",
      placeHolder: "Confirm env file selection",
      ignoreFocusOut: true,
    },
  );

  if (!confirmChoice || confirmChoice.label !== "Load") {
    return "";
  }

  vscode.window.showInformationMessage(
    `Using env file: ${path.basename(envFilePath)}`,
  );

  return envFilePath;
}

async function openFile(filePath: string) {
  try {
    const uri = vscode.Uri.file(filePath);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
  } catch (error) {
    console.log(`Error opening file: ${error}`);
  }
}

async function dslToAstConvertion(inFilePath: string, extPath: string) {
  const astJsonOutputPath = path.join(extPath, "ast_dag", "ast.json");
  try {
    const dslContent = fs.readFileSync(inFilePath, "utf8");
    const astOutput = parse(dslContent);
    fs.writeFileSync(astJsonOutputPath, JSON.stringify(astOutput), "utf8");
    return true;
  } catch (error) {
    console.error(`exec error: ${error}`);
    return false;
  }
}

async function processAndServeFile(extPath: string): Promise<boolean> {
  updateD3InputFile(extPath);

  // Kill any existing server process
  if (httpServerProcess) {
    httpServerProcess.kill();
    httpServerProcess = null;
  }

  // Clean up lingering processes on current port
  await killProcessOnPort(port);

  // Find an available port (with fallback to basePort)
  const availablePort = await findAvailablePort(basePort);
  port = availablePort;
  console.log(`[INFO] HTTP server will use port ${port}`);

  const fileServePath = path.join(extPath, "ast_dag");
  const file_serve_command = `http-server ${fileServePath} -p ${port} --cors`;

  return new Promise<boolean>((resolve) => {
    try {
      httpServerProcess = exec(file_serve_command, (error, stdout, stderr) => {
        if (error) {
          console.error(`[ERROR] HTTP server failed: ${error.message}`);
          return;
        }
        if (stderr && !stderr.includes("Hit CTRL-C") && !stderr.includes("Started HTTP server")) {
          console.error(`[ERROR] HTTP server stderr: ${stderr}`);
        }
        if (stdout) {
          console.log(`[INFO] HTTP server: ${stdout}`);
        }
      });

      // Handle process exit
      httpServerProcess.on('exit', (code: number) => {
        console.log(`[INFO] HTTP server process exited with code ${code}`);
        httpServerProcess = null;
      });

      // Delay to ensure server starts before checking
      setTimeout(() => {
        waitForHttpServer(port, 40, 250).then(resolve);
      }, 500);
    } catch (err) {
      console.error(`[ERROR] Failed to start HTTP server: ${err}`);
      resolve(false);
    }
  });
}

function isPortAvailable(portNum: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = require('net').createServer();

    server.once('error', (err: any) => {
      if (err.code === 'EADDRINUSE') {
        resolve(false);
      } else {
        resolve(false);
      }
    });

    server.once('listening', () => {
      server.close();
      resolve(true);
    });

    server.listen(portNum, '0.0.0.0');
  });
}

async function findAvailablePort(startPort: number, maxAttempts: number = 10): Promise<number> {
  let currentPort = startPort;

  for (let i = 0; i < maxAttempts; i++) {
    const available = await isPortAvailable(currentPort);
    if (available) {
      console.log(`[INFO] Port ${currentPort} is available`);
      return currentPort;
    }
    console.log(`[INFO] Port ${currentPort} is in use, trying ${currentPort + 1}`);
    currentPort++;
  }

  console.warn(`[WARN] Could not find available port within ${maxAttempts} attempts, using port ${currentPort}`);
  return currentPort;
}

async function killProcessOnPort(portNum: number): Promise<void> {
  const isWindows = process.platform === 'win32';
  const isLinux = process.platform === 'linux';
  const isMac = process.platform === 'darwin';

  return new Promise((resolve) => {
    if (isWindows) {
      // Windows: use netstat and taskkill
      exec(`netstat -ano | findstr :${portNum}`, (err, stdout) => {
        if (err || !stdout) {
          console.log(`[INFO] No process found on Windows port ${portNum}`);
          resolve();
          return;
        }

        const lines = stdout.split("\n").filter(line => line.includes(`:${portNum}`));
        if (lines.length > 0) {
          const parts = lines[0].trim().split(/\s+/);
          const pid = parts[parts.length - 1];

          if (pid && pid !== 'PID' && !isNaN(parseInt(pid))) {
            console.log(`[INFO] Killing Windows process ${pid} on port ${portNum}`);
            exec(`taskkill /PID ${pid} /F`, () => {
              console.log(`[INFO] Process ${pid} terminated`);
              resolve();
            });
            return;
          }
        }
        resolve();
      });
    } else if (isLinux || isMac) {
      // Linux/macOS: use lsof
      exec(`lsof -i :${portNum} -t 2>/dev/null || true`, (err, stdout) => {
        if (!stdout || stdout.trim() === '') {
          console.log(`[INFO] No process found on Linux/macOS port ${portNum}`);
          resolve();
          return;
        }

        const pids = stdout.trim().split('\n').filter(pid => pid && !isNaN(parseInt(pid)));
        if (pids.length > 0) {
          console.log(`[INFO] Killing Linux/macOS processes on port ${portNum}: ${pids.join(', ')}`);
          const killCmd = `kill -9 ${pids.join(' ')} 2>/dev/null || true`;
          exec(killCmd, () => {
            console.log(`[INFO] Processes terminated`);
            resolve();
          });
          return;
        }
        resolve();
      });
    } else {
      console.log(`[WARN] Unsupported platform for port cleanup`);
      resolve();
    }
  });
}

function waitForHttpServer(
  portNum: number,
  retries: number = 40,
  delayMs: number = 250,
): Promise<boolean> {
  return new Promise((resolve) => {
    const attempt = (retriesLeft: number) => {
      const url = `http://127.0.0.1:${portNum}/input.json`;
      http
        .get(url, (response) => {
          response.resume();
          if (response.statusCode && response.statusCode >= 200 && response.statusCode < 500) {
            console.log(`[INFO] HTTP server on port ${portNum} is ready`);
            resolve(true);
            return;
          }
          if (retriesLeft <= 0) {
            console.error(`[ERROR] HTTP server on port ${portNum} not ready after retries`);
            resolve(false);
            return;
          }
          setTimeout(() => attempt(retriesLeft - 1), delayMs);
        })
        .on("error", (err) => {
          if (retriesLeft <= 0) {
            console.error(`[ERROR] Failed to connect to HTTP server on port ${portNum}: ${err.message}`);
            resolve(false);
            return;
          }
          setTimeout(() => attempt(retriesLeft - 1), delayMs);
        });
    };

    attempt(retries);
  });
}

function generateContainerHTML(
  outputPath: string,
  codespaceHost: string | undefined,
) {
  const url = `https://${codespaceHost}-${port}.app.github.dev/input.json`;
  const htmlContent = `<!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>AST</title>
        <style>
            .node {
                text-align: center;
            }
            .link {
                stroke: #00000081;
            }
            .node text {
                font: 14px sans-serif;
                pointer-events: none;
                color: black;
            }
            svg {
                padding: 10px;
            }
        </style>
    </head>
    <body>
        <div class="tree-container">
            <svg></svg>
        </div>
        <script src="https://d3js.org/d3.v6.min.js"></script>
        <script type="text/javascript" src="./ast.js?v=${new Date().getTime()}" codespace_url="${url}"></script>
    </body>
    </html>`;
  fs.writeFileSync(outputPath, htmlContent, "utf8");
}

function getWebviewContent(url: string): string {
  return `
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Live Preview</title>
            <style>
                html, body {
                    height: 100%;
                    margin: 0;
                    padding: 0;
                    display: flex;
                    justify-content: flex-start;
                    align-items: flex-start;
                    flex-direction: column;
                }
                iframe {
                    width: 100%;
                    height: calc(100% - 40px);
                    border: none;
                    background-color:white;
                    overflow-x: hidden;
                }
            </style>
        </head>
        <body>
            <iframe id="livePreviewIframe" src="${url}?t=${new Date().getTime()}"></iframe>
            <script>
                const vscode = acquireVsCodeApi();

                function refreshIframe() {
                    const iframe = document.getElementById('livePreviewIframe');
                    if (iframe) {
                        iframe.src = "${url}?t=" + new Date().getTime(); // Force reload by appending timestamp
                    }
                }

                // Listen for messages from the extension
                window.addEventListener('message', event => {
                    if (event.data === 'refresh') {
                        refreshIframe();
                    }
                });

                window.addEventListener('resize', function () {
                    const iframe = document.querySelector('iframe');
                    if (iframe) {
                        iframe.style.width = window.innerWidth + 400 + 'px';
                        iframe.style.height = window.innerHeight - 40 + 'px';
                    }
                });

                window.dispatchEvent(new Event('resize'));
            </script>

        </body>
        </html>
    `;
}

function killProcess(portNum: number) {
  // Deprecated: Use killProcessOnPort instead
  killProcessOnPort(portNum).catch(err => {
    console.log(`[INFO] Could not kill process on port ${portNum}`);
  });
}

function jsonFormatterD3(json_data: any): typeof default_struct {
  outJson = { ...default_struct };
  try {
    if (json_data !== undefined) {
      outJson.nodes = [];
      outJson.links = [];

      let model_count = 0;
      for (const stack of json_data.children.stacks) {
        model_count += stack.children.models.length;
      }

      let id = 1;
      for (const stack of json_data.children.stacks) {
        for (const model of stack.children.models) {
          const node_data: Node = {
            id,
            name: model.object.payload.model_name.value,
            type: "rect",
          };
          outJson.nodes.push(node_data);

          for (const channel of model.children.channels) {
            const node_data: Node = {} as Node;
            if (
              !outJson.nodes.find(
                (node) =>
                  node.name === channel.object.payload.channel_name.value,
              )
            ) {
              model_count += 1;
              node_data.id = model_count;
              node_data.name = channel.object.payload.channel_name.value;
              node_data.alias = channel.object.payload.channel_alias.value;
              node_data.type = "vertical_rounded_rect";
              outJson.nodes.push(node_data);
            }
          }
          id += 1;
        }
      }

      for (const channel of json_data.children.channels) {
        const channel_name = channel.object.payload.channel_name.value;
        for (const network of channel.children.networks) {
          const node_data: Node = {} as Node;
          if (
            !outJson.nodes.find(
              (node) => node.name === network.object.payload.network_name.value,
            )
          ) {
            model_count += 1;
            node_data.id = model_count;
            node_data.channel_name = channel_name;
            node_data.name = network.object.payload.network_name.value;
            node_data.mime_type = network.object.payload.mime_type.value;
            node_data.type = "horizontal_rect";
            outJson.nodes.push(node_data);
          }
        }
      }

      for (const stack of json_data.children.stacks) {
        for (const model of stack.children.models) {
          const node_id = outJson.nodes.find(
            (node) => node.name === model.object.payload.model_name.value,
          )!.id;

          for (const channel of model.children.channels) {
            const channel_data = outJson.nodes.find(
              (node) => node.name === channel.object.payload.channel_name.value,
            );
            if (channel_data) {
              const link_data: Link = {
                source: node_id,
                target: channel_data.id,
                type: "link_to_channel",
              };
              outJson.links.push(link_data);
            }

            const channel_name = channel.object.payload.channel_name.value;
            const foundNode = outJson.nodes.find(
              (node) => node.channel_name === channel_name,
            );
            if (foundNode) {
              const can_id = foundNode.id;
              const tmp_link = {
                source: node_id,
                target: can_id,
                type: "link_to_can",
              };
              const exists = outJson.links.some(
                (link) =>
                  link.source === tmp_link.source &&
                  link.target === tmp_link.target,
              );
              exists ? "" : outJson.links.push(tmp_link);
            }
          }
        }
      }

      const targetCount: Record<number, number> = {};
      outJson.links.forEach((link) => {
        targetCount[link.target] = (targetCount[link.target] || 0) + 1;
      });

      for (const tgt in targetCount) {
        outJson.nodes.forEach((node) => {
          if (node.id.toString() === tgt && targetCount[tgt] >= 5) {
            node["type"] = "horizontal_rounded_rect";
          }
        });
      }
    }
  } catch (error) {
    outJson = { ...default_struct };
    console.log(error);
  }
  console.log(JSON.stringify(outJson, null, 2));
  return outJson;
}

function updateD3InputFile(extPath: string): void {
  const file = path.join(extPath, "ast_dag", "ast.json");
  try {
    const data = fs.readFileSync(file, "utf8");
    const json_data = JSON.parse(data);
    const d3Data = jsonFormatterD3(json_data);
    d3Data.nodes.sort((a, b) => a.id - b.id);
    writeFileSync(
      path.join(extPath, "/ast_dag/input.json"),
      JSON.stringify(d3Data, null, 2),
      "utf8",
    );
  } catch (error) {
    console.error("Error preparing D3 input file:", error);
  }
}

function dockerLoginNeeded(): boolean {
  try {
    const dockerConfig = path.join(
      process.env.DOCKER_CONFIG ??
      path.join(process.env.HOME ?? "", ".docker"),
      "config.json",
    );

    const config = JSON.parse(fs.readFileSync(dockerConfig, "utf8"));

    return !config?.auths?.["artifactory.boschdevcloud.com"]?.auth;
  } catch {
    return true;
  }
}

export async function deactivate() {
  console.log(`[INFO] Extension deactivating, cleaning up port ${port}...`);

  if (httpServerProcess) {
    console.log(`[INFO] Killing HTTP server process...`);
    httpServerProcess.kill();
    httpServerProcess = null;
  }

  try {
    await killProcessOnPort(port);
  } catch (err) {
    console.log(`[WARN] Could not cleanup port ${port}: ${err}`);
  }

  if (client) {
    try {
      await client.stop();
    } catch (err) {
      console.log(`[WARN] Error stopping language client: ${err}`);
    }
  }

  console.log(`[INFO] Extension deactivated successfully`);
}

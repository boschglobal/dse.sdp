import { ChildProcess, execFile, spawn, SpawnOptions } from "child_process";

export class DebugServerProcess {
  private child: ChildProcess | undefined;

  get running(): boolean {
    return this.child !== undefined;
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], error => {
          if (error) {
            console.error("Unable to stop Windows Simer process:", error);
          }
        });
      } else {
        child.kill();
      }
    }
  }

  start(command: string, args: string[], options: SpawnOptions, output: (text: string) => void, timeoutMs = 120000): Promise<void> {
    if (this.running) {
      return Promise.reject(new Error("A Windows Simer debug session is already running."));
    }

    return new Promise((resolve, reject) => {
      const child = spawn(command, args, options);
      this.child = child;
      let settled = false;
      let recentOutput = "";
      const timer = setTimeout(() => fail(new Error("Timed out waiting for Windows Simer GDB server. See the DSE Windows Simer output.")), timeoutMs);

      const fail = (error: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.child === child) {
            this.stop();
          }
          reject(error);
        }
      };
      const handleOutput = (data: Buffer) => {
        const text = data.toString();
        output(text);
        recentOutput = (recentOutput + text).slice(-4096);
        if (!settled && /Listening on port 2159/i.test(recentOutput)) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout?.on("data", handleOutput);
      child.stderr?.on("data", handleOutput);
      child.on("error", fail);
      child.on("exit", (code, signal) => {
        if (this.child === child) {
          this.child = undefined;
        }
        fail(new Error(`Windows Simer exited before GDB was ready (code ${code}, signal ${signal}). See the DSE Windows Simer output.`));
      });
    });
  }
}
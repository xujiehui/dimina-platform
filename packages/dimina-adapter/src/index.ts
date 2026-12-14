import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CompilerAdapter, CompilerInput, Diagnostic } from "@dimina-studio/contracts";

const MAX_COMPILER_OUTPUT_BYTES = 1024 * 1024;
const MAX_DIAGNOSTIC_OUTPUT_CHARACTERS = 16_384;
const SAFE_ENVIRONMENT_NAMES = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "SystemRoot", "WINDIR"];

export interface DiminaCompilerOptions {
  nodeExecutable: string;
  compilerEntry: string;
}

export function resolveCompilerEntry(moduleUrl?: string): string {
  const resolutionBases = moduleUrl ? [moduleUrl, join(process.cwd(), "package.json")] : [join(process.cwd(), "package.json")];
  for (const resolutionBase of resolutionBases) {
    try {
      const packageEntry = createRequire(resolutionBase).resolve("@dimina/compiler");
      const compilerEntry = join(dirname(packageEntry), "bin", "index.js");
      if (existsSync(compilerEntry)) return compilerEntry;
    } catch {
      // The bundled CLI may need the consuming repository's root dependency instead.
    }
  }
  throw new Error("Cannot resolve the official @dimina/compiler dist/bin/index.js. Install the root toolchain or pass compilerEntry explicitly.");
}

export class DiminaCompilerAdapter implements CompilerAdapter {
  private readonly nodeExecutable: string;
  private readonly compilerEntry: string;

  constructor(options: DiminaCompilerOptions) {
    this.nodeExecutable = resolve(options.nodeExecutable);
    this.compilerEntry = resolve(options.compilerEntry);
  }

  async compile(input: CompilerInput): Promise<Diagnostic[]> {
    input.signal.throwIfAborted();
    const childEnvironment: NodeJS.ProcessEnv = { NO_COLOR: "1" };
    for (const environmentName of SAFE_ENVIRONMENT_NAMES) {
      if (process.env[environmentName] !== undefined) childEnvironment[environmentName] = process.env[environmentName];
    }
    return new Promise<Diagnostic[]>((resolveCompilation, rejectCompilation) => {
      const compilerProcess = spawn(this.nodeExecutable, [
        this.compilerEntry,
        "build", "-c", input.sourceDirectory, "-s", input.outputDirectory,
        "--no-app-id-dir", "--sourcemap", "--compatibility-report",
      ], {
        cwd: input.sourceDirectory,
        env: childEnvironment,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let processError: Error | undefined;
      let terminationTimer: ReturnType<typeof setTimeout> | undefined;
      let outputBytes = 0;
      let outputLimitExceeded = false;
      let outputTail = "";
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      function terminateCompiler(): void {
        if (compilerProcess.exitCode !== null || compilerProcess.signalCode !== null || terminationTimer) return;
        compilerProcess.kill("SIGTERM");
        terminationTimer = setTimeout(() => compilerProcess.kill("SIGKILL"), 1_500);
        terminationTimer.unref();
      }

      function appendOutput(content: string): void {
        if (!content) return;
        outputTail = `${outputTail}${content}`.slice(-MAX_DIAGNOSTIC_OUTPUT_CHARACTERS);
        try {
          input.onLog(content);
        } catch {
          // Logging callbacks cannot change subprocess settlement or cancellation.
        }
      }

      function handleOutput(chunk: Buffer, decoder: StringDecoder): void {
        const previousOutputBytes = outputBytes;
        outputBytes += chunk.length;
        const remainingBudget = Math.max(0, MAX_COMPILER_OUTPUT_BYTES - previousOutputBytes);
        if (remainingBudget > 0) appendOutput(decoder.write(chunk.subarray(0, remainingBudget)));
        if (outputBytes > MAX_COMPILER_OUTPUT_BYTES && !outputLimitExceeded) {
          outputLimitExceeded = true;
          terminateCompiler();
        }
      }

      compilerProcess.stdout.on("data", (chunk: Buffer) => handleOutput(chunk, stdoutDecoder));
      compilerProcess.stderr.on("data", (chunk: Buffer) => handleOutput(chunk, stderrDecoder));
      compilerProcess.on("error", (error) => { processError = error; });
      const handleAbort = () => terminateCompiler();
      input.signal.addEventListener("abort", handleAbort, { once: true });
      if (input.signal.aborted) terminateCompiler();
      // Waiting for close, not exit, ensures the child and both output streams are finished.
      compilerProcess.once("close", (exitCode, exitSignal) => {
        input.signal.removeEventListener("abort", handleAbort);
        if (terminationTimer) clearTimeout(terminationTimer);
        appendOutput(stdoutDecoder.end());
        appendOutput(stderrDecoder.end());
        if (input.signal.aborted) {
          const abortError = new Error("DMCC compilation was cancelled after the compiler process closed.");
          abortError.name = "AbortError";
          rejectCompilation(abortError);
        } else if (processError) {
          resolveCompilation([{ severity: "error", source: "dmcc", message: `Cannot start the official DMCC compiler: ${processError.message}` }]);
        } else if (outputLimitExceeded) {
          resolveCompilation([{ severity: "error", source: "dmcc", message: "DMCC output exceeded the 1 MiB logging limit; the compiler was terminated." }]);
        } else if (exitCode !== 0) {
          const exitDescription = exitSignal ? `signal ${exitSignal}` : `code ${exitCode}`;
          const diagnosticOutput = outputTail.trim();
          resolveCompilation([{ severity: "error", source: "dmcc", message: `DMCC exited with ${exitDescription}.${diagnosticOutput ? `\n${diagnosticOutput}` : ""}` }]);
        } else {
          resolveCompilation([]);
        }
      });
    });
  }
}

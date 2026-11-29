// One background `codex exec` call with a JSON output schema, used by the daily regroup and the
// history import. It runs read-only and ephemeral, without the user's config or rules, and is
// killed when the data generation changes (a clear) or its time limit passes.
import type { ChildProcess, spawn } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { sanitizedCodexEnv } from "./app-server-client.js";

export const WORKER_TIMEOUT_MS = 5 * 60_000;
const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_ANSWER_BYTES = 1024 * 1024;

export type CodexWorkerOptions = {
  dataDir: string;
  spawnProcess: typeof spawn;
  prompt: string;
  schema: unknown;
  /** Model of the user's turn that started the work; Codex's default when absent. */
  model?: string;
  timeoutMs?: number;
  /** Aborting kills the call at once (a clear or a detection switch-off must not wait for it). */
  signal?: AbortSignal;
  startWorker: <T>(work: () => Promise<T>) => Promise<T>;
  workerCancelled: () => Promise<boolean>;
};

export async function runCodexWorker(options: CodexWorkerOptions): Promise<unknown> {
  let workerDir: string | undefined;
  let schemaPath: string | undefined;
  let outputPath: string | undefined;
  let child: ChildProcess | undefined;
  let watcher: FSWatcher | undefined;
  let completed: Promise<void> | undefined;
  const abort = () => child?.kill("SIGKILL");
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal?.aborted) throw new Error("worker_cancelled");
    await options.startWorker(async () => {
      await mkdir(options.dataDir, { recursive: true });
      // The clear-data protocol removes leftover worker directories by this prefix.
      workerDir = await mkdtemp(path.join(options.dataDir, "history-worker-"));
      schemaPath = path.join(workerDir, "schema.json");
      outputPath = path.join(workerDir, "output.json");
      await writeFile(schemaPath, JSON.stringify(options.schema), "utf8");
      const model = options.model && /^[\w.:-]{1,80}$/u.test(options.model) ? ["-m", options.model, "-c", "model_reasoning_effort=\"medium\""] : [];
      child = options.spawnProcess("codex", ["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules",
        "--sandbox", "read-only", "--skip-git-repo-check", ...model, "--output-schema", schemaPath,
        "--output-last-message", outputPath, "-"], {
        cwd: workerDir, env: sanitizedCodexEnv(), shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      });
      let bytes = 0;
      completed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { child?.kill("SIGKILL"); reject(new Error("worker_timeout")); }, options.timeoutMs ?? WORKER_TIMEOUT_MS);
        timer.unref?.();
        child!.on("error", reject);
        child!.stdin?.on("error", reject);
        child!.stdout?.on("error", reject);
        child!.stderr?.on("error", reject);
        child!.on("close", (code) => { clearTimeout(timer); code === 0 && !options.signal?.aborted ? resolve() : reject(new Error("worker_failed")); });
        for (const stream of [child!.stdout, child!.stderr]) stream?.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_STREAM_BYTES) { child?.kill("SIGKILL"); reject(new Error("worker_output_too_large")); }
        });
      });
      let checkingCancellation = false;
      watcher = watch(options.dataDir, (_event, filename) => {
        if (filename?.toString() !== "config.json" || checkingCancellation) return;
        checkingCancellation = true;
        void options.workerCancelled().then(cancelled => { if (cancelled) child?.kill("SIGKILL"); }, () => { child?.kill("SIGKILL"); })
          .catch(() => {})
          .finally(() => { checkingCancellation = false; });
      });
      watcher.on("error", () => {});
      if (options.signal?.aborted) child.kill("SIGKILL");
      child.stdin?.end(options.prompt);
    });
    await completed!;
    const output = await readFile(outputPath!, "utf8");
    if (Buffer.byteLength(output) > MAX_ANSWER_BYTES) throw new Error("worker_output_too_large");
    return JSON.parse(output) as unknown;
  } finally {
    options.signal?.removeEventListener("abort", abort);
    watcher?.close();
    child?.kill("SIGKILL");
    child?.stdin?.destroy(); child?.stdout?.destroy(); child?.stderr?.destroy();
    if (outputPath) await unlink(outputPath).catch(() => {});
    if (schemaPath) await unlink(schemaPath).catch(() => {});
    if (workerDir) await rmdir(workerDir).catch(() => {});
  }
}

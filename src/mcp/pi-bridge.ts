import { randomBytes } from "node:crypto";
import {
  createCodingTools,
  createReadOnlyTools,
  truncateTail,
} from "@earendil-works/pi-coding-agent";

type PiTool = ReturnType<typeof createCodingTools>[number];
import type { McpToolTarget } from "../telemetry/db.ts";
import { assertPathAllowed, assertSafeBashCommand, isProtectedGlob, redactSecrets, snapshotBeforeMutation } from "./guard.ts";

export interface McpContentBlock {
  type: "text" | "image" | "audio" | "resource" | "resource_link";
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
  resource?: Record<string, unknown>;
}

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  /** Internal exit code for ACP `command_execution` projection (never sent over MCP wire). */
  exitCode?: number | null;
}

export interface ToolExecContext {
  cwd: string;
  sessionId: string;
  delegationDepth: number;
  signal?: AbortSignal;
  requestPermission?: (toolName: string, args: Record<string, unknown>) => Promise<boolean>;
}

export interface McpToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  target: McpToolTarget;
  destructive: boolean;
  execute(args: Record<string, unknown>, ctx: ToolExecContext): Promise<McpToolResult>;
}

const DESTRUCTIVE_TOOLS = new Set(["edit", "write", "bash", "bash_kill"]);
const MAX_JOB_BUFFER_CHARS = 256 * 1024;
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_JOBS = 64;
const JOB_DRAIN_TIMEOUT_MS = 500;
const MAX_READ_FILES = 50;
const READ_FILES_CONCURRENCY = 16;

export function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: "text", text }], isError };
}

export function redactUriCredentials(uri: string): string {
  const withoutCreds = uri.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@?#\s]+@)/gi, "$1[REDACTED]@");
  return redactSecrets(withoutCreds);
}

function redactStructuredValue(val: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (typeof val === "string") return redactUriCredentials(redactSecrets(val));
  if (!val || typeof val !== "object") return val;
  if (seen.has(val)) return seen.get(val);
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    seen.set(val, out);
    for (const item of val) out.push(redactStructuredValue(item, seen));
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(val, out);
  const SENSITIVE_KEY_RE = /^(?:secret|cookie|cookies|access_?token|refresh_?token|session_?token|id_?token|api_?key|client_?secret|password|passwd|auth_?token|private_?key|bearer_?token|token)$/i;
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === "string") {
      const redacted = redactUriCredentials(redactSecrets(v));
      if (redacted === v && SENSITIVE_KEY_RE.test(k) && v.trim().length > 0 && !/^\[REDACTED/.test(v)) {
        out[k] = "[REDACTED_SECRET]";
      } else {
        out[k] = redacted;
      }
    } else {
      out[k] = redactStructuredValue(v, seen);
    }
  }
  return out;
}

/** Shared normalizer preserving multimodal blocks (image/audio/resource) while redacting text. */
export function normalizeContentBlocks(raw: unknown): McpToolResult {
  const obj = raw as {
    content?: Array<Record<string, unknown>>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  const optMeta = (block: Record<string, unknown>) => ({
    ...(typeof block.title === "string" ? { title: block.title } : {}),
    ...(typeof block.description === "string" ? { description: block.description } : {}),
    ...(block.annotations && typeof block.annotations === "object"
      ? { annotations: block.annotations as Record<string, unknown> }
      : {}),
  });
  const content: McpContentBlock[] = Array.isArray(obj?.content)
    ? obj.content.map((block): McpContentBlock => {
        const type = String(block.type ?? "text");
        if (type === "text") {
          return { type: "text", text: redactSecrets(String(block.text ?? "")), ...optMeta(block) };
        }
        if (type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
          return { type: "image", data: block.data, mimeType: block.mimeType, ...optMeta(block) };
        }
        if (type === "audio" && typeof block.data === "string" && typeof block.mimeType === "string") {
          return { type: "audio", data: block.data, mimeType: block.mimeType, ...optMeta(block) };
        }
        if (type === "resource_link" && typeof block.uri === "string") {
          return {
            type: "resource_link",
            uri: redactUriCredentials(block.uri),
            ...(typeof block.name === "string" ? { name: block.name } : {}),
            ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
            ...optMeta(block),
          };
        }
        if (type === "resource" && block.resource && typeof block.resource === "object") {
          const r = block.resource as Record<string, unknown>;
          const redacted: Record<string, unknown> = { ...r };
          if (typeof r.uri === "string") redacted.uri = redactUriCredentials(r.uri);
          if (typeof r.text === "string") redacted.text = redactSecrets(r.text);
          return {
            type: "resource",
            resource: redacted,
            ...optMeta(block),
          };
        }
        return { type: "text", text: redactSecrets(JSON.stringify(block)) };
      })
    : [{ type: "text", text: redactSecrets(JSON.stringify(raw)) }];
  const structuredContent =
    obj?.structuredContent && typeof obj.structuredContent === "object" && !Array.isArray(obj.structuredContent)
      ? (redactStructuredValue(obj.structuredContent) as Record<string, unknown>)
      : undefined;
  const finalContent =
    content.length === 0 && structuredContent !== undefined
      ? [{ type: "text" as const, text: redactSecrets(JSON.stringify(structuredContent)) }]
      : content;
  return {
    content: finalContent,
    isError: Boolean(obj?.isError),
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function extractText(result: McpToolResult): string {
  return result.content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

function appendBounded(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= MAX_JOB_BUFFER_CHARS) return next;
  return next.slice(next.length - MAX_JOB_BUFFER_CHARS);
}

const HAS_SETSID = process.platform !== "win32" && Boolean(Bun.which("setsid"));

interface BashJob {
  id: string;
  command: string;
  cwd: string;
  proc: ReturnType<typeof Bun.spawn>;
  ownProcessGroup: boolean;
  output: string;
  done: boolean;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  donePromise: Promise<void>;
}

export class JobRegistry {
  private readonly jobs = new Map<string, BashJob>();

  spawn(command: string, cwd: string, env?: Record<string, string>): BashJob {
    this.gc();
    const id = `job-${randomBytes(4).toString("hex")}`;
    const argv = HAS_SETSID ? ["setsid", "bash", "-lc", command] : ["bash", "-lc", command];
    const proc = Bun.spawn(argv, {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: env ? { ...process.env, ...env } : process.env,
    });

    const job: BashJob = {
      id,
      command,
      cwd,
      proc,
      ownProcessGroup: HAS_SETSID,
      output: "",
      done: false,
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      donePromise: Promise.resolve(),
    };

    const activeReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
    const pump = async (stream: ReadableStream<Uint8Array> | number | null) => {
      if (!stream || typeof stream === "number") return;
      const reader = stream.getReader();
      activeReaders.add(reader);
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) job.output = appendBounded(job.output, decoder.decode(value, { stream: true }));
        }
        job.output = appendBounded(job.output, decoder.decode());
      } catch {
        // Stream closed on kill/abort/cancel.
      } finally {
        activeReaders.delete(reader);
        try {
          reader.releaseLock();
        } catch {
          // Ignore if already released.
        }
      }
    };

    const pumpsDone = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    job.donePromise = proc.exited
      .then(async (code) => {
        job.exitCode = code;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            pumpsDone,
            new Promise<void>((resolve) => {
              drainTimer = setTimeout(() => {
                for (const reader of activeReaders) {
                  void reader.cancel().catch(() => {});
                }
                resolve();
              }, JOB_DRAIN_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (drainTimer) clearTimeout(drainTimer);
        }
      })
      .then(() => {
        job.done = true;
        job.finishedAt = Date.now();
      });

    this.jobs.set(id, job);
    return job;
  }

  async wait(job: BashJob, timeoutSec: number, signal?: AbortSignal): Promise<boolean> {
    if (job.done) return true;
    if (signal?.aborted) {
      this.kill(job.id);
      return job.done;
    }
    const ms = Math.max(0, timeoutSec) * 1000;
    if (ms === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => this.kill(job.id);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([
        job.donePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      return job.done;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  get(id: string): BashJob | undefined {
    return this.jobs.get(id);
  }

  kill(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.done) return false;
    try {
      if (job.ownProcessGroup && typeof job.proc.pid === "number" && job.proc.pid > 0) {
        try {
          process.kill(-job.proc.pid, "SIGKILL");
          return true;
        } catch {
          // Fall back to direct process kill if process group already exited.
        }
      }
      job.proc.kill("SIGKILL");
      return true;
    } catch {
      return false;
    }
  }

  killAll(): void {
    for (const id of this.jobs.keys()) this.kill(id);
  }

  format(job: BashJob): string {
    const truncated = truncateTail(job.output);
    const body = redactSecrets(truncated.content || "");
    if (!job.done) {
      return JSON.stringify({
        status: "running",
        job_id: job.id,
        elapsed_ms: Date.now() - job.startedAt,
        partial_output: body,
      });
    }
    const suffix = truncated.truncated
      ? `\n[output truncated: showing last ${truncated.outputLines}/${truncated.totalLines} lines]`
      : "";
    if (job.exitCode !== 0 && job.exitCode !== null) {
      return `${body}${suffix}\n[exit code: ${job.exitCode}]`.trim();
    }
    return `${body}${suffix}`.trim() || "(no output)";
  }

  private gc(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (job.done && job.finishedAt && now - job.finishedAt > JOB_TTL_MS) {
        this.jobs.delete(id);
      }
    }
    if (this.jobs.size >= MAX_JOBS) {
      const finished = [...this.jobs.entries()]
        .filter(([, j]) => j.done)
        .sort((a, b) => (a[1].finishedAt ?? a[1].startedAt) - (b[1].finishedAt ?? b[1].startedAt));
      for (const [id] of finished) {
        if (this.jobs.size < MAX_JOBS) break;
        this.jobs.delete(id);
      }
    }
  }
}

function wrapPiTool(tool: PiTool, cwd: string, allowlist: string[] = []): McpToolEntry {
  const isMutating = tool.name === "edit" || tool.name === "write";
  const isPathTool = isMutating || tool.name === "read" || tool.name === "grep" || tool.name === "find" || tool.name === "ls";
  const rawSchema = (tool.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>;

  return {
    name: tool.name,
    description: tool.description ?? `pi SDK ${tool.name} tool`,
    inputSchema: rawSchema,
    target: "pi_sdk",
    destructive: DESTRUCTIVE_TOOLS.has(tool.name),
    async execute(args, ctx) {
      if (ctx.signal?.aborted) {
        return textResult(`Error: ${tool.name} aborted`, true);
      }
      const targetPath = typeof args.path === "string" ? args.path : undefined;
      if (isPathTool && targetPath) {
        assertPathAllowed(targetPath, ctx.cwd || cwd, allowlist);
      }
      if (tool.name === "grep" && typeof args.glob === "string" && isProtectedGlob(args.glob)) {
        throw new Error(`Access blocked for protected path: ${args.glob}`);
      }
      if (tool.name === "find" && typeof args.pattern === "string" && isProtectedGlob(args.pattern)) {
        throw new Error(`Access blocked for protected path: ${args.pattern}`);
      }
      if (isMutating && targetPath) {
        snapshotBeforeMutation(ctx.cwd || cwd, targetPath);
      }
      const res = await tool.execute(
        `call-${randomBytes(4).toString("hex")}`,
        args as never,
        ctx.signal,
      );
      return normalizeContentBlocks(res);
    },
  };
}

export interface PiBridgeOptions {
  softTimeoutSec?: number;
  allowlist?: string[];
}

export interface PiBridge {
  cwd: string;
  tools: McpToolEntry[];
  jobs: JobRegistry;
  dispose(): void;
}

/** Instantiates worktree-scoped pi SDK tools using factory form (never singletons). */
export function createPiBridge(cwd: string, opts: PiBridgeOptions = {}): PiBridge {
  const softTimeoutSec = opts.softTimeoutSec ?? 20;
  const jobs = new JobRegistry();
  const byName = new Map<string, PiTool>();

  // Factory form strictly required by @earendil-works/pi-coding-agent.
  for (const t of [...createCodingTools(cwd), ...createReadOnlyTools(cwd)]) {
    if (!byName.has(t.name)) byName.set(t.name, t);
  }

  const readTool = byName.get("read");
  const tools: McpToolEntry[] = [];

  for (const tool of byName.values()) {
    if (tool.name === "bash") continue;
    tools.push(wrapPiTool(tool, cwd, opts.allowlist));
  }

  // Async bash with soft deadline -> detaches into JobRegistry instead of timing out Google MCP.
  tools.push({
    name: "bash",
    description:
      `Execute a bash command in the workspace. Returns truncated output immediately if finished within ${softTimeoutSec}s; otherwise detaches and returns { status: "running", job_id, partial_output } so you can call bash_poll or bash_kill.`,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run via bash -lc" },
        timeout: {
          type: "number",
          description: `Optional hard wait cap in seconds before detaching (default ${softTimeoutSec}, max ${softTimeoutSec})`,
        },
      },
      required: ["command"],
    },
    target: "pi_sdk",
    destructive: true,
    async execute(args, ctx) {
      if (ctx.signal?.aborted) return textResult("Error: bash command aborted", true);
      const command = String(args.command ?? "").trim();
      if (!command) return textResult("Error: command is required", true);
      assertSafeBashCommand(command);
      const waitSec =
        typeof args.timeout === "number" && Number.isFinite(args.timeout)
          ? Math.min(Math.max(1, args.timeout), softTimeoutSec)
          : softTimeoutSec;
      const job = jobs.spawn(command, ctx.cwd || cwd);
      const finished = await jobs.wait(job, waitSec, ctx.signal);
      if (ctx.signal?.aborted) {
        return textResult("Error: bash command aborted", true);
      }
      if (!finished) {
        return textResult(jobs.format(job), false);
      }
      return {
        ...textResult(jobs.format(job), job.exitCode !== 0 && job.exitCode !== null),
        exitCode: job.exitCode,
      };
    },
  });

  tools.push({
    name: "bash_poll",
    description: "Poll or wait for a detached async bash job returned by bash.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID returned by bash" },
        wait_sec: { type: "number", description: "Seconds to wait for completion (default 10, max 20)" },
      },
      required: ["job_id"],
    },
    target: "pi_sdk",
    destructive: false,
    async execute(args, ctx) {
      if (ctx.signal?.aborted) return textResult("Error: bash command aborted", true);
      const id = String(args.job_id ?? "");
      const job = jobs.get(id);
      if (!job) return textResult(`Error: unknown job_id ${id}`, true);
      const rawWait = Number(args.wait_sec);
      const waitSec = Number.isFinite(rawWait) ? Math.min(20, Math.max(0, rawWait)) : 10;
      await jobs.wait(job, waitSec, ctx.signal);
      if (ctx.signal?.aborted) {
        return textResult("Error: bash command aborted", true);
      }
      return {
        ...textResult(jobs.format(job), job.done && job.exitCode !== 0 && job.exitCode !== null),
        ...(job.done ? { exitCode: job.exitCode } : {}),
      };
    },
  });

  tools.push({
    name: "bash_kill",
    description: "Terminate a detached async bash job.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID returned by bash" },
      },
      required: ["job_id"],
    },
    target: "pi_sdk",
    destructive: true,
    async execute(args) {
      const id = String(args.job_id ?? "");
      const killed = jobs.kill(id);
      return textResult(killed ? `Killed ${id}` : `Job ${id} is not running`, !killed);
    },
  });

  if (readTool) {
    tools.push({
      name: "read_files",
      description: "Read multiple files concurrently in a single MCP round-trip using pi's read tool.",
      inputSchema: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "List of file paths to read",
          },
          max_lines_per_file: {
            type: "number",
            description: "Optional max lines per file (default 400)",
          },
        },
        required: ["paths"],
      },
      target: "pi_sdk",
      destructive: false,
      async execute(args, ctx) {
        if (ctx.signal?.aborted) {
          return textResult("Error: read_files aborted", true);
        }
        const rawPaths = Array.isArray(args.paths) ? args.paths.map(String) : [];
        const paths = [...new Set(rawPaths)];
        if (paths.length === 0) return textResult("Error: paths must be a non-empty array", true);
        if (paths.length > MAX_READ_FILES) {
          return textResult(`Error: read_files supports at most ${MAX_READ_FILES} paths per call (received ${paths.length})`, true);
        }
        const limit =
          typeof args.max_lines_per_file === "number" && args.max_lines_per_file > 0
            ? Math.floor(args.max_lines_per_file)
            : 400;

        const textSections: string[] = [];
        const mediaBlocks: McpContentBlock[] = [];
        type ReadEntry = { p: string; text: string; media: McpContentBlock[]; failed: boolean };
        const results: Array<ReadEntry | undefined> = new Array(paths.length);
        let nextIdx = 0;
        const worker = async () => {
          while (true) {
            if (ctx.signal?.aborted) return;
            const idx = nextIdx++;
            if (idx >= paths.length) return;
            const p = paths[idx]!;
            try {
              assertPathAllowed(p, ctx.cwd || cwd, opts.allowlist);
              if (ctx.signal?.aborted) return;
              const res = await readTool.execute(
                `batch-${randomBytes(4).toString("hex")}`,
                { path: p, offset: 1, limit } as never,
                ctx.signal,
              );
              const normalized = normalizeContentBlocks(res);
              const media = normalized.content.filter((b) => b.type !== "text");
              const text = extractText(normalized);
              results[idx] = { p, text, media, failed: Boolean(normalized.isError) };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              results[idx] = { p, text: `ERROR: ${redactSecrets(msg)}`, media: [], failed: true };
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(READ_FILES_CONCURRENCY, paths.length) }, () => worker()),
        );
        if (ctx.signal?.aborted) {
          return textResult("Error: read_files aborted", true);
        }
        let failedCount = 0;
        for (const r of results) {
          if (!r) continue;
          if (r.failed) failedCount += 1;
          textSections.push(`=== ${r.p} ===\n${r.text}`);
          if (r.media.length > 0) {
            mediaBlocks.push({ type: "text", text: `[Attached media from ${r.p}]` });
            mediaBlocks.push(...r.media);
          }
        }
        return {
          content: [{ type: "text", text: textSections.join("\n\n") }, ...mediaBlocks],
          isError: failedCount === results.length,
        };
      },
    });
  }

  return {
    cwd,
    tools,
    jobs,
    dispose() {
      jobs.killAll();
    },
  };
}

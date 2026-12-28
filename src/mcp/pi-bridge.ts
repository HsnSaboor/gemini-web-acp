import { randomBytes } from "node:crypto";
import { assertPathAllowed, assertSafeBashCommand, isProtectedGlob, snapshotBeforeMutation } from "./guard.ts";
import {
  normalizeContentBlocks,
  redactSecrets,
  redactUriCredentials,
  textResult,
  type McpContentBlock,
  type McpToolEntry,
  type McpToolResult,
  type ToolExecContext,
} from "./result-utils.ts";

export {
  normalizeContentBlocks,
  redactSecrets,
  redactUriCredentials,
  textResult,
  type McpContentBlock,
  type McpToolEntry,
  type McpToolResult,
  type ToolExecContext,
};

type PiCodingAgentModule = typeof import("@earendil-works/pi-coding-agent");

type PiToolName = "read" | "edit" | "write" | "grep" | "find" | "ls";

type PiTool = {
  name: string;
  description?: string;
  parameters?: unknown;
  execute(toolCallId: string, params: never, signal?: AbortSignal): Promise<unknown>;
};

let piSdkPromise: Promise<PiCodingAgentModule> | null = null;
let piSdkLoaded = false;

/** Lazily loads `@earendil-works/pi-coding-agent` on first Pi SDK tool invocation. */
export function loadPiSdk(): Promise<PiCodingAgentModule> {
  if (!piSdkPromise) {
    piSdkPromise = import("@earendil-works/pi-coding-agent").then(
      (mod) => {
        piSdkLoaded = true;
        return mod;
      },
      (err) => {
        piSdkPromise = null;
        throw err;
      },
    );
  }
  return piSdkPromise;
}

export function isPiSdkLoaded(): boolean {
  return piSdkLoaded;
}

const DEFAULT_TRUNCATE_MAX_LINES = 2000;
const DEFAULT_TRUNCATE_MAX_BYTES = 51200;

function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, "utf-8");
  if (buf.length <= maxBytes) return str;
  if (maxBytes <= 0) return "";
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (0b10xxxxxx) to avoid splitting a multi-byte char.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf-8");
}

function truncateTail(
  content: string,
  options: { maxLines?: number; maxBytes?: number } = {},
): { content: string; truncated: boolean; outputLines: number; totalLines: number } {
  const maxLines = options.maxLines ?? DEFAULT_TRUNCATE_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_TRUNCATE_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = content.length === 0 ? [] : content.split("\n");
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return { content, truncated: false, outputLines: totalLines, totalLines };
  }
  const outputLinesArr: string[] = [];
  let outputBytesCount = 0;
  for (let i = lines.length - 1; i >= 0 && outputLinesArr.length < maxLines; i -= 1) {
    const line = lines[i]!;
    const sepBytes = outputLinesArr.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf-8") + sepBytes;
    if (outputBytesCount + lineBytes > maxBytes) {
      const remainingBytes = maxBytes - outputBytesCount - sepBytes;
      if (
        outputLinesArr.length === 0 ||
        (line.trim().length > 0 && outputLinesArr.every((l) => l.trim().length === 0) && remainingBytes > 0)
      ) {
        const truncatedLine = truncateStringToBytesFromEnd(line, remainingBytes);
        outputLinesArr.unshift(truncatedLine);
      }
      break;
    }
    outputLinesArr.unshift(line);
    outputBytesCount += lineBytes;
  }
  return {
    content: outputLinesArr.join("\n"),
    truncated: true,
    outputLines: outputLinesArr.length,
    totalLines,
  };
}

interface PiToolSpec {
  name: PiToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  create(sdk: PiCodingAgentModule, cwd: string): PiTool;
}

const PI_TOOL_SPECS: readonly PiToolSpec[] = [
  {
    name: "read",
    description:
      "Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Path to the file to read (relative or absolute)" },
        offset: { type: "number", description: "Line number to start reading from (1-indexed)" },
        limit: { type: "number", description: "Maximum number of lines to read" },
      },
    },
    create: (sdk, cwd) => sdk.createReadTool(cwd) as unknown as PiTool,
  },
  {
    name: "edit",
    description:
      "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
    inputSchema: {
      type: "object",
      required: ["path", "edits"],
      properties: {
        path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
        edits: {
          type: "array",
          items: {
            type: "object",
            required: ["oldText", "newText"],
            properties: {
              oldText: {
                type: "string",
                description:
                  "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
              },
              newText: { type: "string", description: "Replacement text for this targeted edit." },
            },
          },
          description:
            "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
        },
      },
    },
    create: (sdk, cwd) => sdk.createEditTool(cwd) as unknown as PiTool,
  },
  {
    name: "write",
    description:
      "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "Path to the file to write (relative or absolute)" },
        content: { type: "string", description: "Content to write to the file" },
      },
    },
    create: (sdk, cwd) => sdk.createWriteTool(cwd) as unknown as PiTool,
  },
  {
    name: "grep",
    description:
      "Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to 100 matches or 50KB (whichever is hit first). Long lines are truncated to 500 chars.",
    inputSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "Search pattern (regex or literal string)" },
        path: { type: "string", description: "Directory or file to search (default: current directory)" },
        glob: {
          type: "string",
          description:
            "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
        },
        ignoreCase: { type: "boolean", description: "Case-insensitive search (default: false)" },
        literal: { type: "boolean", description: "Treat pattern as literal string instead of regex (default: false)" },
        context: { type: "number", description: "Number of lines to show before and after each match (default: 0)" },
        limit: { type: "number", description: "Maximum number of matches to return (default: 100)" },
      },
    },
    create: (sdk, cwd) => sdk.createGrepTool(cwd) as unknown as PiTool,
  },
  {
    name: "find",
    description:
      "Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to 1000 results or 50KB (whichever is hit first).",
    inputSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: {
          type: "string",
          description:
            "Glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
        },
        path: { type: "string", description: "Directory to search in (default: current directory)" },
        limit: { type: "number", description: "Maximum number of results (default: 1000)" },
      },
    },
    create: (sdk, cwd) => sdk.createFindTool(cwd) as unknown as PiTool,
  },
  {
    name: "ls",
    description:
      "List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to 500 entries or 50KB (whichever is hit first).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to list (default: current directory)" },
        limit: { type: "number", description: "Maximum number of entries to return (default: 500)" },
      },
    },
    create: (sdk, cwd) => sdk.createLsTool(cwd) as unknown as PiTool,
  },
];

const DESTRUCTIVE_TOOLS = new Set(["edit", "write", "bash", "bash_kill"]);
const MAX_JOB_BUFFER_CHARS = 256 * 1024;
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_JOBS = 64;
const JOB_DRAIN_TIMEOUT_MS = 500;
const MAX_READ_FILES = 50;
const READ_FILES_CONCURRENCY = 16;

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

  clear(): void {
    this.jobs.clear();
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

function wrapLazyPiTool(
  spec: PiToolSpec,
  getPiTool: (spec: PiToolSpec) => Promise<PiTool>,
  cwd: string,
  allowlist: string[] = [],
): McpToolEntry {
  const isMutating = spec.name === "edit" || spec.name === "write";
  const isPathTool =
    isMutating || spec.name === "read" || spec.name === "grep" || spec.name === "find" || spec.name === "ls";

  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    target: "pi_sdk",
    destructive: DESTRUCTIVE_TOOLS.has(spec.name),
    async execute(args, ctx) {
      if (ctx.signal?.aborted) {
        return textResult(`Error: ${spec.name} aborted`, true);
      }
      const targetPath = typeof args.path === "string" ? args.path : undefined;
      if (isPathTool && targetPath) {
        assertPathAllowed(targetPath, ctx.cwd || cwd, allowlist);
      }
      if (spec.name === "grep" && typeof args.glob === "string" && isProtectedGlob(args.glob)) {
        throw new Error(`Access blocked for protected path: ${args.glob}`);
      }
      if (spec.name === "find" && typeof args.pattern === "string" && isProtectedGlob(args.pattern)) {
        throw new Error(`Access blocked for protected path: ${args.pattern}`);
      }
      if (isMutating && targetPath) {
        snapshotBeforeMutation(ctx.cwd || cwd, targetPath);
      }
      const tool = await getPiTool(spec);
      if (ctx.signal?.aborted) {
        return textResult(`Error: ${spec.name} aborted`, true);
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

/** Instantiates worktree-scoped pi SDK tools lazily on first invocation (factory form, never singletons). */
export function createPiBridge(cwd: string, opts: PiBridgeOptions = {}): PiBridge {
  const softTimeoutSec = opts.softTimeoutSec ?? 20;
  const jobs = new JobRegistry();
  const piToolCache = new Map<PiToolName, PiTool>();
  let disposed = false;

  const getPiTool = async (spec: PiToolSpec): Promise<PiTool> => {
    const cached = piToolCache.get(spec.name);
    if (cached) return cached;
    const sdk = await loadPiSdk();
    const tool = spec.create(sdk, cwd);
    if (!disposed) {
      piToolCache.set(spec.name, tool);
    }
    return tool;
  };

  const tools: McpToolEntry[] = PI_TOOL_SPECS.map((spec) =>
    wrapLazyPiTool(spec, getPiTool, cwd, opts.allowlist),
  );
  const readSpec = PI_TOOL_SPECS[0]!;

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

      const readTool = await getPiTool(readSpec);
      if (ctx.signal?.aborted) {
        return textResult("Error: read_files aborted", true);
      }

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

  return {
    cwd,
    tools,
    jobs,
    dispose() {
      disposed = true;
      jobs.killAll();
      jobs.clear();
      piToolCache.clear();
    },
  };
}

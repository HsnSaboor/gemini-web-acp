import type { McpToolTarget } from "../telemetry/db.ts";
import { redactSecrets } from "./guard.ts";

export { redactSecrets };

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

export function normalizeNamespaceName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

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

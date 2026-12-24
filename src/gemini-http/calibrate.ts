import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CALIBRATION_PATH } from "../config.ts";

export interface DevmodeCalibration {
  capturedAt: string;
  kind: "stream_generate" | "process_session";
  endpoint: string;
  queryParams: Record<string, string>;
  headers: Record<string, string>;
  modelHeaderName?: string;
  modelHeaderValue?: string;
  formTemplate?: Record<string, string>;
}

const SECRET_HEADER_RE =
  /^(?:cookie|authorization|proxy-authorization|x-goog-authuser|x-client-data|x-server-token|x-goog-api-key)$/i;

const VALUE_TAKING_CURL_FLAGS = new Set([
  "-e",
  "--referer",
  "-b",
  "--cookie",
  "-X",
  "--request",
  "-A",
  "--user-agent",
  "-u",
  "--user",
  "-x",
  "--proxy",
  "-o",
  "--output",
  "-F",
  "--form",
  "-m",
  "--max-time",
  "--connect-timeout",
  "--resolve",
  "--connect-to",
  "--interface",
  "--cacert",
  "--cert",
  "--key",
  "--ciphers",
  "--proxy-user",
  "-U",
]);

function unescapeShellArg(raw: string): string {
  if (raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1);
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  }
  if (raw.startsWith("$'") && raw.endsWith("'")) {
    return raw.slice(2, -1).replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\(['\\])/g, "$1");
  }
  return raw;
}

function tokenizeCurl(input: string): string[] {
  const joined = input.replace(/\\\r?\n/g, " ");
  const tokens: string[] = [];
  const re = /\$'(?:\\.|[^'\\])*'|'(?:[^'])*'|"(?:\\.|[^"\\])*"|\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(joined)) !== null) {
    tokens.push(unescapeShellArg(m[0]));
  }
  return tokens;
}

export function parseCurlCommand(curlText: string): DevmodeCalibration {
  const tokens = tokenizeCurl(curlText.trim());
  let rawUrl = "";
  const headers: Record<string, string> = {};
  const dataParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "curl") continue;
    if (tok === "-H" || tok === "--header") {
      const hdr = tokens[++i] ?? "";
      const colon = hdr.indexOf(":");
      if (colon > 0) {
        const name = hdr.slice(0, colon).trim();
        const value = hdr.slice(colon + 1).trim();
        if (!SECRET_HEADER_RE.test(name)) {
          headers[name] = value;
        }
      }
      continue;
    }
    if (
      tok === "--data-raw" ||
      tok === "--data" ||
      tok === "-d" ||
      tok === "--data-urlencode" ||
      tok === "--data-binary" ||
      tok === "--data-ascii"
    ) {
      const val = tokens[++i] ?? "";
      if (val) dataParts.push(val);
      continue;
    }
    if (tok === "--url") {
      const val = tokens[++i] ?? "";
      if (val && /^https?:\/\//i.test(val) && !rawUrl) rawUrl = val;
      continue;
    }
    if (VALUE_TAKING_CURL_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (!tok.startsWith("-") && /^https?:\/\//i.test(tok) && !rawUrl) {
      rawUrl = tok;
    }
  }

  if (!rawUrl) {
    throw new Error("Could not find a target URL in the cURL command.");
  }

  const parsedUrl = new URL(rawUrl);
  const queryParams: Record<string, string> = {};
  parsedUrl.searchParams.forEach((v, k) => {
    if (k !== "_reqid") queryParams[k] = v;
  });

  const endpoint = `${parsedUrl.origin}${parsedUrl.pathname}`;
  const kind: DevmodeCalibration["kind"] = /processSession/i.test(endpoint)
    ? "process_session"
    : "stream_generate";

  const modelHeaderEntry = Object.entries(headers).find(([k]) => /^x-goog-ext-525001261/i.test(k));
  const formTemplate: Record<string, string> = {};
  if (dataParts.length > 0) {
    const params = new URLSearchParams(dataParts.join("&"));
    params.forEach((v, k) => {
      if (k !== "at") formTemplate[k] = v;
    });
  }

  return {
    capturedAt: new Date().toISOString(),
    kind,
    endpoint,
    queryParams,
    headers,
    ...(modelHeaderEntry ? { modelHeaderName: modelHeaderEntry[0], modelHeaderValue: modelHeaderEntry[1] } : {}),
    ...(Object.keys(formTemplate).length > 0 ? { formTemplate } : {}),
  };
}

export function saveCalibration(cal: DevmodeCalibration, path = CALIBRATION_PATH): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cal, null, 2) + "\n", { mode: 0o600 });
  return path;
}

function isStringRecord(val: unknown): val is Record<string, string> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  return Object.values(val as Record<string, unknown>).every((v) => typeof v === "string");
}

export function loadCalibration(path = CALIBRATION_PATH): DevmodeCalibration | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (
      typeof obj.capturedAt !== "string" ||
      (obj.kind !== "stream_generate" && obj.kind !== "process_session") ||
      typeof obj.endpoint !== "string" ||
      !/^https?:\/\//i.test(obj.endpoint) ||
      !isStringRecord(obj.queryParams) ||
      !isStringRecord(obj.headers)
    ) {
      return null;
    }
    if (obj.modelHeaderName !== undefined && typeof obj.modelHeaderName !== "string") return null;
    if (obj.modelHeaderValue !== undefined && typeof obj.modelHeaderValue !== "string") return null;
    if (obj.formTemplate !== undefined && !isStringRecord(obj.formTemplate)) return null;
    return raw as DevmodeCalibration;
  } catch {
    return null;
  }
}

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

const SECRET_HEADER_RE = /^(?:cookie|authorization|x-goog-authuser|x-client-data)$/i;

function unescapeShellArg(raw: string): string {
  if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
    return raw.slice(1, -1).replace(/\\(["'\\])/g, "$1");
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
    if (tok === "--data-raw" || tok === "--data" || tok === "-d" || tok === "--data-urlencode") {
      const val = tokens[++i] ?? "";
      if (val) dataParts.push(val);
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

export function loadCalibration(path = CALIBRATION_PATH): DevmodeCalibration | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as DevmodeCalibration;
  } catch {
    return null;
  }
}

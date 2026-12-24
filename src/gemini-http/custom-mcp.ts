import type { AccountEntry } from "../config.ts";
import type { BootstrapCache } from "./bootstrap.ts";
import type { GeminiHttpClient } from "./client.ts";
import { callBatchExecute, type BatchExecuteFrame } from "./rpc.ts";

export const CUSTOM_MCP_EXTENSION_PREFIX = "custom_mcp__";

export interface CustomMcpApp {
  id: string;
  url: string;
  name: string;
  state: number;
  subState: number;
  oauth: boolean;
}

export interface CustomMcpToolPermission {
  toolName: string;
  permissionId: unknown[];
  category: number;
  state: number;
  noAlways: boolean;
}

function arrayAt(value: unknown, ...path: number[]): unknown[] | null {
  let cur: unknown = value;
  for (const index of path) {
    if (!Array.isArray(cur) || index < 0 || index >= cur.length) return null;
    cur = cur[index];
  }
  return Array.isArray(cur) ? cur : null;
}

function stringAt(value: unknown, ...path: number[]): string {
  let cur: unknown = value;
  for (const index of path) {
    if (!Array.isArray(cur) || index < 0 || index >= cur.length) return "";
    cur = cur[index];
  }
  return typeof cur === "string" ? cur : "";
}

function intAt(value: unknown, ...path: number[]): number {
  let cur: unknown = value;
  for (const index of path) {
    if (!Array.isArray(cur) || index < 0 || index >= cur.length) return 0;
    cur = cur[index];
  }
  return typeof cur === "number" ? Math.trunc(cur) : 0;
}

export function parseCustomMcpList(payload: unknown): CustomMcpApp[] {
  const rows = arrayAt(payload, 0);
  if (!rows) return [];
  const apps: CustomMcpApp[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const id = stringAt(row, 0).trim();
    if (!id) continue;
    apps.push({
      id,
      url: stringAt(row, 1),
      name: stringAt(row, 2),
      state: intAt(row, 6, 0),
      subState: intAt(row, 6, 1),
      oauth: stringAt(row, 10) !== "",
    });
  }
  return apps;
}

export function parseCustomMcpPermissions(payload: unknown): CustomMcpToolPermission[] {
  const rows = arrayAt(payload, 13);
  if (!rows) return [];
  const out: CustomMcpToolPermission[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const permissionId = arrayAt(row, 0);
    if (!permissionId) continue;
    const toolName = stringAt(permissionId, 0, 1);
    if (!toolName) continue;
    out.push({
      toolName,
      permissionId,
      category: intAt(row, 4, 4),
      state: intAt(row, 5),
      noAlways: row[6] === true,
    });
  }
  return out;
}

export function buildCustomMcpPermissionPayload(
  appId: string,
  tools: CustomMcpToolPermission[],
  state: number,
): unknown[] {
  const items = tools.map((tool) => [null, tool.permissionId, state]);
  return [items];
}

async function customRpc(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  rpcId: string;
  payload: unknown;
  sourcePath?: string;
  extension: string;
}): Promise<BatchExecuteFrame> {
  return callBatchExecute({
    client: params.client,
    bootstrap: params.bootstrap,
    account: params.account,
    rpcId: params.rpcId,
    reqPayloadJson: JSON.stringify(params.payload),
    sourcePath: params.sourcePath ?? "/customize/connectors",
    clientExtension: params.extension,
  });
}

export async function listCustomMcpApps(
  client: GeminiHttpClient,
  bootstrap: BootstrapCache,
  account: Pick<AccountEntry, "id" | "profile" | "user_index">,
): Promise<CustomMcpApp[]> {
  const frame = await customRpc({
    client,
    bootstrap,
    account,
    rpcId: "SFvMZb",
    payload: [100, null, 0, 0],
    extension: "[]",
  });
  return parseCustomMcpList(frame.parsed);
}

export async function getCustomMcpPermissions(
  client: GeminiHttpClient,
  bootstrap: BootstrapCache,
  account: Pick<AccountEntry, "id" | "profile" | "user_index">,
  appId: string,
): Promise<CustomMcpToolPermission[]> {
  const frame = await customRpc({
    client,
    bootstrap,
    account,
    rpcId: "PXXNzd",
    payload: [appId, 1, 1],
    sourcePath: "/app",
    extension: "[0]",
  });
  return parseCustomMcpPermissions(frame.parsed);
}

export async function allowCustomMcpTools(
  client: GeminiHttpClient,
  bootstrap: BootstrapCache,
  account: Pick<AccountEntry, "id" | "profile" | "user_index">,
  appId: string,
): Promise<number> {
  const perms = await getCustomMcpPermissions(client, bootstrap, account, appId);
  const allow = perms.filter((p) => !p.noAlways && p.state !== 1);
  if (allow.length === 0) return 0;
  await customRpc({
    client,
    bootstrap,
    account,
    rpcId: "QOyZyd",
    payload: buildCustomMcpPermissionPayload(appId, allow, 1),
    sourcePath: "/app",
    extension: "[0]",
  });
  return allow.length;
}

export function selectCustomMcpApp(
  apps: CustomMcpApp[],
  mention: string,
  configuredAppId?: string,
  configuredAppName?: string,
  configuredPublicUrl?: string,
): CustomMcpApp | null {
  if (configuredAppId) {
    return apps.find((a) => a.id === configuredAppId) ?? null;
  }
  const norm = (v: string) => v.trim().replace(/^@+/, "").toLowerCase();
  const normUrl = (v: string) => v.trim().replace(/\/+$/, "").toLowerCase();
  const wantedName = norm(configuredAppName ?? mention);
  const wantedUrl = configuredPublicUrl ? normUrl(configuredPublicUrl) : "";
  if (wantedName) {
    const byName = apps.find((a) => norm(a.name) === wantedName);
    if (byName) return byName;
    if (wantedUrl) {
      const byUrl = apps.find((a) => a.url && normUrl(a.url) === wantedUrl);
      if (byUrl) return byUrl;
    }
    return null;
  }
  if (wantedUrl) {
    return apps.find((a) => a.url && normUrl(a.url) === wantedUrl) ?? null;
  }
  return apps.find((a) => a.state === 1) ?? apps[0] ?? null;
}

export function customMcpPromptPrefix(appName: string, prompt: string): string {
  const cleanName = appName.trim().replace(/^@+/, "");
  const prefix = `@${cleanName}  `;
  if (prompt.startsWith(prefix) || prompt.startsWith(`@${cleanName} `)) return prompt;
  return prefix + prompt;
}

export async function cancelGeneration(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  cid: string;
  rid: string;
  controlToken?: string;
}): Promise<void> {
  if (!params.cid || !params.rid) return;
  await customRpc({
    client: params.client,
    bootstrap: params.bootstrap,
    account: params.account,
    rpcId: "NkpXw",
    payload: [[params.cid, params.rid], params.controlToken ? [params.controlToken] : []],
    sourcePath: `/u/${params.account.user_index}/app`,
    extension: "[0]",
  });
}

export async function onboardTaskMode(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  preferencesDone: boolean;
}): Promise<boolean> {
  if (params.preferencesDone) return false;
  const message = new Array(222).fill(null);
  message[221] = 1;
  await customRpc({
    client: params.client,
    bootstrap: params.bootstrap,
    account: params.account,
    rpcId: "L5adhe",
    payload: [message, null, [222]],
    sourcePath: "/app",
    extension: "[0]",
  });
  return true;
}

export async function acceptTaskTerms(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  language: string;
  termsToken: string;
}): Promise<void> {
  await customRpc({
    client: params.client,
    bootstrap: params.bootstrap,
    account: params.account,
    rpcId: "UVb0T",
    payload: [0, params.language, params.termsToken, null, null, null, null, null, null, null, null, null, null, 12, null, null, 2],
    sourcePath: "/app",
    extension: "[0]",
  });
}

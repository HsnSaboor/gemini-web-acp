import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import type { Encoding } from "@goliapkg/tiktoken-wasm";
import tiktokenWasmPath from "@goliapkg/tiktoken-wasm/tiktoken_wasm_bg.wasm" with { type: "file" };
import kitokenWasmPath from "../../node_modules/kitoken/dist/web_bg.wasm" with { type: "file" };
import gemma4KitGzPath from "../../assets/gemma4-262k.kit.gz" with { type: "file" };

export type TokenizerId = "gemma4-262k-sp-ffi" | "gemma4-262k-kitoken" | "o200k-fallback";

const O200K_GEMMA4_MULTIPLIER = 1.18;
const TOKEN_CACHE_MAX_ENTRIES = 256;
const TOKEN_CACHE_MAX_TEXT_LENGTH = 16_384;
const DEFAULT_TOKENIZER_IDLE_MS = 300_000;

interface TokenizerBackend {
  readonly id: TokenizerId;
  readonly isWasm: boolean;
  count(text: string): number;
  free?(): void;
}

let activeBackend: TokenizerBackend | null = null;
let tiktokenEncoder: Encoding | null = null;
let idleEvictTimer: ReturnType<typeof setTimeout> | null = null;
const tokenCountCache = new Map<string, number>();

function resolveTokenizerIdleMs(): number {
  const raw = process.env.GEMINI_ACP_TOKENIZER_IDLE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_TOKENIZER_IDLE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : DEFAULT_TOKENIZER_IDLE_MS;
}

function triggerGc(full: boolean): void {
  const bunRuntime = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun;
  if (typeof bunRuntime?.gc === "function") {
    try {
      bunRuntime.gc(full);
    } catch {
      // ignore runtime GC errors
    }
  }
}

function scheduleIdleEviction(): void {
  if (idleEvictTimer !== null) {
    clearTimeout(idleEvictTimer);
    idleEvictTimer = null;
  }
  const idleMs = resolveTokenizerIdleMs();
  if (idleMs <= 0) return;
  idleEvictTimer = setTimeout(() => {
    idleEvictTimer = null;
    evictTokenizer();
  }, idleMs);
  idleEvictTimer.unref?.();
}

/** Clears the idle timer, frees any loaded WASM tokenizer instances, and resets the LRU cache. */
export function evictTokenizer(): void {
  if (idleEvictTimer !== null) {
    clearTimeout(idleEvictTimer);
    idleEvictTimer = null;
  }

  const backend = activeBackend;
  activeBackend = null;

  if (backend?.free) {
    try {
      backend.free();
    } catch {
      // ignore free errors
    }
  }

  if (tiktokenEncoder) {
    try {
      if (typeof (tiktokenEncoder as { free?: unknown }).free === "function") {
        (tiktokenEncoder as { free(): void }).free();
      }
    } catch {
      // ignore free errors
    }
    tiktokenEncoder = null;
  }

  tokenCountCache.clear();
  triggerGc(false);
}

const DEFAULT_SP_LIB_CANDIDATES = [
  "/usr/lib/libsentencepiece_c.so",
  "/usr/lib/x86_64-linux-gnu/libsentencepiece_c.so",
  "/usr/local/lib/libsentencepiece_c.so",
];

const DEFAULT_SP_MODEL_CANDIDATES = [
  join(homedir(), ".local", "share", "gemini-web-acp", "gemma4-262k.model"),
  "/usr/local/share/gemini-web-acp/gemma4-262k.model",
];

function tryLoadSentencePieceFfi(): TokenizerBackend | null {
  const libCandidates = process.env.GEMINI_SP_LIB_PATH
    ? [process.env.GEMINI_SP_LIB_PATH]
    : DEFAULT_SP_LIB_CANDIDATES;
  const modelCandidates = process.env.GEMINI_GEMMA4_SP_MODEL_PATH
    ? [process.env.GEMINI_GEMMA4_SP_MODEL_PATH]
    : DEFAULT_SP_MODEL_CANDIDATES;

  const libPath = libCandidates.find((p) => p && existsSync(p));
  const modelPath = modelCandidates.find((p) => p && existsSync(p));
  if (!libPath || !modelPath) return null;

  try {
    const lib = dlopen(libPath, {
      sp_load: { args: [FFIType.cstring], returns: FFIType.ptr },
      sp_count_tokens: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    });
    const modelBytes = Buffer.from(`${modelPath}\0`, "utf8");
    const handle = lib.symbols.sp_load(ptr(modelBytes)) as Pointer | null;
    if (!handle) {
      lib.close();
      return null;
    }
    const textEncoder = new TextEncoder();
    return {
      id: "gemma4-262k-sp-ffi",
      isWasm: false,
      count(text: string): number {
        const bytes = textEncoder.encode(text);
        if (bytes.byteLength === 0) return 0;
        const n = lib.symbols.sp_count_tokens(handle, ptr(bytes), bytes.byteLength);
        return n >= 0 ? n : 0;
      },
    };
  } catch {
    return null;
  }
}

function tryLoadGemma4Kitoken(): TokenizerBackend | null {
  try {
    const { Kitoken, initSync: initKitokenSync } = require("kitoken/web") as typeof import("kitoken/web");
    initKitokenSync({ module: readFileSync(kitokenWasmPath) });
    const compressed = readFileSync(gemma4KitGzPath);
    const decompressed = Bun.gunzipSync(compressed);
    const kitoken = new Kitoken(decompressed);
    let freed = false;
    return {
      id: "gemma4-262k-kitoken",
      isWasm: true,
      count(text: string): number {
        return kitoken.encode(text, false).length;
      },
      free(): void {
        if (freed) return;
        freed = true;
        if (typeof (kitoken as { free?: unknown }).free === "function") {
          (kitoken as { free(): void }).free();
        }
      },
    };
  } catch {
    return null;
  }
}

function loadO200kFallback(): TokenizerBackend {
  if (!tiktokenEncoder) {
    const { getEncoding, initSync: initTiktokenSync } =
      require("@goliapkg/tiktoken-wasm") as typeof import("@goliapkg/tiktoken-wasm");
    initTiktokenSync({ module: readFileSync(tiktokenWasmPath) });
    tiktokenEncoder = getEncoding("o200k_base");
    tiktokenEncoder.prepare();
  }
  const enc = tiktokenEncoder;
  return {
    id: "o200k-fallback",
    isWasm: true,
    count(text: string): number {
      const raw = enc.count(text);
      return raw === 0 ? 0 : Math.round(raw * O200K_GEMMA4_MULTIPLIER);
    },
    free(): void {
      if (tiktokenEncoder && typeof (tiktokenEncoder as { free?: unknown }).free === "function") {
        (tiktokenEncoder as { free(): void }).free();
      }
      tiktokenEncoder = null;
    },
  };
}

function getBackend(): TokenizerBackend {
  if (activeBackend) return activeBackend;

  const forced = (process.env.GEMINI_TOKENIZER_FORCE ?? "").trim().toLowerCase();
  if (forced === "o200k" || forced === "o200k-fallback") {
    activeBackend = loadO200kFallback();
    tokenCountCache.clear();
    scheduleIdleEviction();
    return activeBackend;
  }

  if (forced !== "kitoken" && forced !== "gemma4-262k-kitoken") {
    const sp = tryLoadSentencePieceFfi();
    if (sp) {
      activeBackend = sp;
      tokenCountCache.clear();
      return activeBackend;
    }
  }

  const kt = tryLoadGemma4Kitoken();
  if (kt) {
    activeBackend = kt;
    tokenCountCache.clear();
    scheduleIdleEviction();
    return activeBackend;
  }

  activeBackend = loadO200kFallback();
  tokenCountCache.clear();
  scheduleIdleEviction();
  return activeBackend;
}

/** Returns the identifier of the active 3-tier tokenizer backend. */
export function getActiveTokenizerId(): TokenizerId {
  return getBackend().id;
}

/** Counts tokens using Gemma 4 262k (SP FFI -> bundled kitoken -> o200k*1.18 fallback). */
export function countTokens(input: string | null | undefined): number {
  if (!input) return 0;

  const cacheable = input.length <= TOKEN_CACHE_MAX_TEXT_LENGTH;
  if (cacheable) {
    const cached = tokenCountCache.get(input);
    if (cached !== undefined) {
      tokenCountCache.delete(input);
      tokenCountCache.set(input, cached);
      if (activeBackend?.isWasm) {
        scheduleIdleEviction();
      }
      return cached;
    }
  }

  const backend = getBackend();
  const count = backend.count(input);

  if (cacheable) {
    if (tokenCountCache.has(input)) {
      tokenCountCache.delete(input);
    }
    tokenCountCache.set(input, count);
    if (tokenCountCache.size > TOKEN_CACHE_MAX_ENTRIES) {
      const oldestKey = tokenCountCache.keys().next().value;
      if (oldestKey !== undefined) {
        tokenCountCache.delete(oldestKey);
      }
    }
  }

  if (backend.isWasm) {
    scheduleIdleEviction();
  }

  return count;
}

/** Counts tokens for any JSON-serializable payload (safe on BigInt/circular values). */
export function countJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return countTokens(value);
  try {
    return countTokens(JSON.stringify(value));
  } catch {
    return countTokens(String(value));
  }
}

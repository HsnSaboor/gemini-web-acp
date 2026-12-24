import { readFileSync } from "node:fs";
import { getEncoding, initSync, type Encoding } from "@goliapkg/tiktoken-wasm";
import wasmFilePath from "@goliapkg/tiktoken-wasm/tiktoken_wasm_bg.wasm" with { type: "file" };

let encoder: Encoding | null = null;

function getEncoder(): Encoding {
  if (!encoder) {
    initSync({ module: readFileSync(wasmFilePath) });
    encoder = getEncoding("o200k_base");
    // Pre-build lookup tables once so hot-path count() calls never stall.
    encoder.prepare();
  }
  return encoder;
}

/** Zero-allocation BPE token counting via Rust WASM SIMD (@goliapkg/tiktoken-wasm). */
export function countTokens(input: string | null | undefined): number {
  if (!input) return 0;
  return getEncoder().count(input);
}

/** Counts BPE tokens for any JSON-serializable payload (safe on BigInt/circular values). */
export function countJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return countTokens(value);
  try {
    return countTokens(JSON.stringify(value));
  } catch {
    return countTokens(String(value));
  }
}

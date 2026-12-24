function writeVarint(out: number[], value: number): void {
  let n = BigInt(Math.trunc(value));
  if (n < 0n) n = BigInt.asUintN(64, n);
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
}

function varint(value: number): number[] {
  const out: number[] = [];
  writeVarint(out, value);
  return out;
}

function tag(fieldNumber: number, wireType: number): number[] {
  return varint(fieldNumber * 8 + wireType);
}

function bytesField(fieldNumber: number, bytes: number[]): number[] {
  return [...tag(fieldNumber, 2), ...varint(bytes.length), ...bytes];
}

function isNumberArray(value: unknown[]): value is number[] {
  return value.length > 0 && value.every((v) => typeof v === "number");
}

// JSPB arrays are 0-based; protobuf field numbers are index + 1.
export function encodeJSPB(values: readonly unknown[]): Uint8Array {
  const out: number[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === null || value === undefined) continue;
    const fieldNumber = index + 1;
    if (typeof value === "number") {
      out.push(...tag(fieldNumber, 0), ...varint(value));
    } else if (typeof value === "string") {
      out.push(...bytesField(fieldNumber, [...Buffer.from(value, "utf8")]));
    } else if (typeof value === "boolean") {
      out.push(...tag(fieldNumber, 0), ...varint(value ? 1 : 0));
    } else if (Array.isArray(value)) {
      if (isNumberArray(value)) {
        const packed: number[] = [];
        for (const item of value) writeVarint(packed, item);
        out.push(...bytesField(fieldNumber, packed));
      } else {
        out.push(...bytesField(fieldNumber, [...encodeJSPB(value)]));
      }
    } else {
      throw new TypeError(`Unsupported JSPB value at field ${fieldNumber}: ${typeof value}`);
    }
  }
  return Uint8Array.from(out);
}

export function encodeJSPBBase64(values: readonly unknown[]): string {
  return Buffer.from(encodeJSPB(values)).toString("base64");
}

function writeVarint(out: number[], value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Invalid JSPB varint value: ${value}`);
  }
  let n = BigInt(Math.trunc(value));
  if (n < 0n) n = BigInt.asUintN(64, n);
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
}

function appendBytes(out: number[], bytes: ArrayLike<number>): void {
  for (let i = 0; i < bytes.length; i += 1) {
    out.push(bytes[i]!);
  }
}

function writeTag(out: number[], fieldNumber: number, wireType: number): void {
  writeVarint(out, fieldNumber * 8 + wireType);
}

function writeBytesField(out: number[], fieldNumber: number, bytes: ArrayLike<number>): void {
  writeTag(out, fieldNumber, 2);
  writeVarint(out, bytes.length);
  appendBytes(out, bytes);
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
      writeTag(out, fieldNumber, 0);
      writeVarint(out, value);
    } else if (typeof value === "string") {
      writeBytesField(out, fieldNumber, Buffer.from(value, "utf8"));
    } else if (typeof value === "boolean") {
      writeTag(out, fieldNumber, 0);
      writeVarint(out, value ? 1 : 0);
    } else if (Array.isArray(value)) {
      if (isNumberArray(value)) {
        const packed: number[] = [];
        for (const item of value) writeVarint(packed, item);
        writeBytesField(out, fieldNumber, packed);
      } else {
        writeBytesField(out, fieldNumber, encodeJSPB(value));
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

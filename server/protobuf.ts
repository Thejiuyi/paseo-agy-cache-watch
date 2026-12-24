export interface ParsedStepMetadata {
  createdAtMs: number | null;
  completedAtMs: number | null;
  modelId: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  hasUsage: boolean;
}

const MAX_REASONABLE_UNIX_SECONDS = 10_000_000_000;

function decodeVarint(
  buf: Uint8Array,
  startPos: number,
): { value: number; nextPos: number } | null {
  let pos = startPos;
  let value = 0;
  let factor = 1;
  let bytesRead = 0;

  while (pos < buf.length && bytesRead < 10) {
    const byte = buf[pos]!;
    pos += 1;
    bytesRead += 1;
    const low = byte & 0x7f;
    // Stay within IEEE 754 safe integer precision
    if (bytesRead <= 7 || (bytesRead === 8 && low <= 0x0f)) {
      value += low * factor;
    } else {
      return null;
    }
    if ((byte & 0x80) === 0) {
      return { value, nextPos: pos };
    }
    factor *= 128;
  }

  return null;
}

function skipField(buf: Uint8Array, pos: number, wireType: number): number | null {
  if (wireType === 0) {
    const v = decodeVarint(buf, pos);
    return v ? v.nextPos : null;
  }
  if (wireType === 1) {
    return pos + 8 <= buf.length ? pos + 8 : null;
  }
  if (wireType === 2) {
    const lenRes = decodeVarint(buf, pos);
    if (!lenRes) return null;
    const end = lenRes.nextPos + lenRes.value;
    return end >= lenRes.nextPos && end <= buf.length ? end : null;
  }
  if (wireType === 5) {
    return pos + 4 <= buf.length ? pos + 4 : null;
  }
  return null;
}

function parseTimestamp(buf: Uint8Array, start: number, end: number): number | null {
  let pos = start;
  let seconds = 0;
  let nanos = 0;

  while (pos < end) {
    const tagRes = decodeVarint(buf, pos);
    if (!tagRes || tagRes.nextPos > end) return null;
    pos = tagRes.nextPos;
    const fieldNumber = Math.floor(tagRes.value / 8);
    const wireType = tagRes.value & 7;
    if (fieldNumber <= 0) return null;

    if (wireType === 0 && (fieldNumber === 1 || fieldNumber === 2)) {
      const valRes = decodeVarint(buf, pos);
      if (!valRes || valRes.nextPos > end) return null;
      pos = valRes.nextPos;
      if (fieldNumber === 1) seconds = valRes.value;
      else nanos = valRes.value;
    } else {
      const nextPos = skipField(buf, pos, wireType);
      if (nextPos === null || nextPos > end) return null;
      pos = nextPos;
    }
  }

  if (seconds <= 0 || seconds > MAX_REASONABLE_UNIX_SECONDS) {
    return null;
  }
  const safeNanos = nanos >= 0 && nanos < 1_000_000_000 ? nanos : 0;
  return seconds * 1000 + Math.floor(safeNanos / 1_000_000);
}

function parseUsage(
  buf: Uint8Array,
  start: number,
  end: number,
): {
  modelId: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
} | null {
  let pos = start;
  let modelId: number | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;

  while (pos < end) {
    const tagRes = decodeVarint(buf, pos);
    if (!tagRes || tagRes.nextPos > end) return null;
    pos = tagRes.nextPos;
    const fieldNumber = Math.floor(tagRes.value / 8);
    const wireType = tagRes.value & 7;
    if (fieldNumber <= 0) return null;

    if (
      wireType === 0 &&
      (fieldNumber === 1 || fieldNumber === 2 || fieldNumber === 3 || fieldNumber === 5)
    ) {
      const valRes = decodeVarint(buf, pos);
      if (!valRes || valRes.nextPos > end) return null;
      pos = valRes.nextPos;
      if (fieldNumber === 1) modelId = valRes.value;
      else if (fieldNumber === 2) inputTokens = valRes.value;
      else if (fieldNumber === 3) outputTokens = valRes.value;
      else if (fieldNumber === 5) cacheReadTokens = valRes.value;
    } else {
      // Strictly skip all other fields (never decode strings/content)
      const nextPos = skipField(buf, pos, wireType);
      if (nextPos === null || nextPos > end) return null;
      pos = nextPos;
    }
  }

  return { modelId, inputTokens, outputTokens, cacheReadTokens };
}

/**
 * Strictly parses ONLY numeric timestamps and token counts from `steps.metadata` protobuf blobs.
 * Never decodes text payloads or conversation content.
 */
export function parseStepMetadataBlob(
  blob: Uint8Array | null | undefined,
): ParsedStepMetadata | null {
  if (!blob || blob.byteLength === 0) return null;

  const buf = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  let pos = 0;
  const end = buf.length;

  let createdAtMs: number | null = null;
  let completedAtMs: number | null = null;
  let modelId: number | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let hasUsage = false;
  let sawAnyValidField = false;

  while (pos < end) {
    const tagRes = decodeVarint(buf, pos);
    if (!tagRes) return null;
    pos = tagRes.nextPos;
    const fieldNumber = Math.floor(tagRes.value / 8);
    const wireType = tagRes.value & 7;
    if (fieldNumber <= 0 || fieldNumber > 10_000) return null;

    if (wireType === 2 && (fieldNumber === 1 || fieldNumber === 8 || fieldNumber === 9)) {
      const lenRes = decodeVarint(buf, pos);
      if (!lenRes) return null;
      const subStart = lenRes.nextPos;
      const subEnd = subStart + lenRes.value;
      if (subEnd < subStart || subEnd > end) return null;

      if (fieldNumber === 1) {
        const ts = parseTimestamp(buf, subStart, subEnd);
        if (ts !== null) createdAtMs = ts;
      } else if (fieldNumber === 8) {
        const ts = parseTimestamp(buf, subStart, subEnd);
        if (ts !== null) completedAtMs = ts;
      } else if (fieldNumber === 9) {
        const usage = parseUsage(buf, subStart, subEnd);
        if (usage) {
          modelId = usage.modelId;
          inputTokens = usage.inputTokens;
          outputTokens = usage.outputTokens;
          cacheReadTokens = usage.cacheReadTokens;
          hasUsage = true;
        }
      }
      pos = subEnd;
      sawAnyValidField = true;
    } else {
      const nextPos = skipField(buf, pos, wireType);
      if (nextPos === null) return null;
      pos = nextPos;
      sawAnyValidField = true;
    }
  }

  if (!sawAnyValidField) return null;

  return {
    createdAtMs,
    completedAtMs,
    modelId,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    hasUsage,
  };
}

// Matches raw Gemini VM file-tag placeholders such as `[file-tag: clips.jsonl.gz]`,
// while refusing to match legitimate Markdown links (`[file-tag: ...](url)` or `[file-tag: ...][ref]`).
const FILE_TAG_QUICK_RE = /\[file-tag:/i;
const STANDALONE_FILE_TAG_LINE_RE =
  /^[ \t]*(?:[-*+][ \t]+)?(?:\[file-tag:\s*[^\]\r\n]+\](?![(\[])[ \t]*)+(?:\r?\n|$)/gim;
const INLINE_FILE_TAG_RE = /[ \t]*\[file-tag:\s*[^\]\r\n]+\](?![(\[])[ \t]*/gi;

export function splitMarkdownCodeSegments(text: string): Array<{ text: string; isCode: boolean }> {
  const segments: Array<{ text: string; isCode: boolean }> = [];
  const pushProseWithInlineCode = (prose: string) => {
    if (!prose) return;
    let cursor = 0;
    while (cursor < prose.length) {
      const tickStart = prose.indexOf("`", cursor);
      if (tickStart === -1) {
        segments.push({ text: prose.slice(cursor), isCode: false });
        break;
      }
      if (tickStart > cursor) {
        segments.push({ text: prose.slice(cursor, tickStart), isCode: false });
      }
      let tickEnd = tickStart;
      while (tickEnd < prose.length && prose[tickEnd] === "`") tickEnd += 1;
      const ticks = prose.slice(tickStart, tickEnd);
      const nlPos = prose.indexOf("\n", tickEnd);
      const closeIdx = prose.indexOf(ticks, tickEnd);
      if (closeIdx !== -1 && (nlPos === -1 || closeIdx < nlPos)) {
        const end = closeIdx + ticks.length;
        segments.push({ text: prose.slice(tickStart, end), isCode: true });
        cursor = end;
      } else {
        segments.push({ text: ticks, isCode: false });
        cursor = tickEnd;
      }
    }
  };

  const lines = text.split(/(?<=\n)/);
  let proseBuf = "";
  let inFence: { char: string; len: number; buf: string } | null = null;
  for (const line of lines) {
    if (inFence) {
      inFence.buf += line;
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*\r?\n?$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === inFence.char && closeMatch[1]!.length >= inFence.len) {
        segments.push({ text: inFence.buf, isCode: true });
        inFence = null;
      }
      continue;
    }
    const openMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    if (openMatch) {
      const fence = openMatch[1]!;
      const restOfLine = line.slice(openMatch[0].length);
      if (fence[0] !== "`" || !restOfLine.includes("`")) {
        if (proseBuf) {
          pushProseWithInlineCode(proseBuf);
          proseBuf = "";
        }
        inFence = { char: fence[0]!, len: fence.length, buf: line };
        continue;
      }
    }
    proseBuf += line;
  }
  if (inFence) {
    segments.push({ text: inFence.buf, isCode: true });
  } else if (proseBuf) {
    pushProseWithInlineCode(proseBuf);
  }
  return segments;
}

export function stripFileTagsOutsideCode(segment: string): string {
  if (!FILE_TAG_QUICK_RE.test(segment)) return segment;
  let result = segment.replace(STANDALONE_FILE_TAG_LINE_RE, "");
  result = result.replace(INLINE_FILE_TAG_RE, (match) =>
    match.startsWith(" ") && match.endsWith(" ") ? " " : "",
  );
  return result.replace(/\n{3,}/g, "\n\n");
}

/**
 * Strips raw `[file-tag: <filename>]` placeholders leaked by Gemini Web's VM
 * file delivery from assistant Markdown while preserving fenced code blocks,
 * inline code spans, and legitimate Markdown links verbatim.
 */
export function stripFileTagMarkers(text: string): string {
  if (!text || !FILE_TAG_QUICK_RE.test(text)) return text;
  const hadTrailingNewline = text.endsWith("\n");
  const segments = splitMarkdownCodeSegments(text);
  let out = "";
  for (const seg of segments) {
    out += seg.isCode ? seg.text : stripFileTagsOutsideCode(seg.text);
  }
  out = out.replace(/\n{3,}/g, "\n\n");
  if (out.trim().length === 0) return "";
  if (!hadTrailingNewline) {
    out = out.replace(/\n+$/, "");
  }
  return out;
}

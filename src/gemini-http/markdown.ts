/**
 * Returns true if the entire text is a Gemini Web safety confirmation action-card
 * placeholder URL (`http://googleusercontent.com/action_card_content/<id>`).
 */
export function isActionCardContentUrl(text: string): boolean {
  return /^https?:\/\/googleusercontent\.com\/action_card_content\/[a-z0-9_-]+$/i.test(text.trim());
}

const GOOGLE_WRAPPER_RE =
  /https?:\/\/(?:www\.)?google\.com\/(?:search|url)\?(?:[^)\s\]>]*&)?(?:q|url)=([^\s)>\]]+)/gi;

function unwrapSingleGoogleHref(match: string, rawEncodedTarget: string): string {
  // Extract the primary q/url parameter value, dropping any trailing Google params (&authuser, &sa, etc.).
  const cleaned = rawEncodedTarget.split("&")[0] ?? "";
  let target = cleaned.replace(/%25([0-9A-Fa-f]{2})/g, "%$1");
  // Check if the wrapped target is a local/custom scheme that Gemini Web mangled.
  const decodedCheck = (() => {
    try {
      return decodeURIComponent(target);
    } catch {
      return target;
    }
  })();
  if (/^(?:t3-thread|t3-context):\/\//i.test(target)) {
    return target;
  }
  if (/^(?:t3-thread|t3-context):\/\//i.test(decodedCheck)) {
    return decodedCheck;
  }
  if (/^(?:file:\/\/\/|~\/|\/[^\s/])/.test(decodedCheck)) {
    return decodedCheck;
  }
  return match;
}

function sanitizeOutsideCode(segment: string): string {
  let result = segment;
  if (/google\.com\/(?:search|url)\?/i.test(result)) {
    result = result.replace(GOOGLE_WRAPPER_RE, unwrapSingleGoogleHref);
  }
  if (/googleusercontent\.com\/action_card_content\//i.test(result)) {
    // Strip markdown links whose href is an action_card_content placeholder (prevents `[label]()`).
    result = result.replace(
      /\[[^\]]*\]\(\s*https?:\/\/googleusercontent\.com\/action_card_content\/[a-z0-9_-]+\s*\)/gi,
      "",
    );
    result = result
      .replace(/[ \t]*https?:\/\/googleusercontent\.com\/action_card_content\/[a-z0-9_-]+[ \t]*/gi, (match) =>
        match.startsWith(" ") && match.endsWith(" ") ? " " : "",
      )
      .replace(/\n{3,}/g, "\n\n");
  }
  return result;
}

function splitMarkdownCodeSegments(text: string): Array<{ text: string; isCode: boolean }> {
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
      // Backtick info strings cannot contain backticks (CommonMark spec); otherwise it's inline code on that line.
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
    // Unclosed fence extends to EOF — treat as code so streaming code blocks are never mutated.
    segments.push({ text: inFence.buf, isCode: true });
  } else if (proseBuf) {
    pushProseWithInlineCode(proseBuf);
  }
  return segments;
}

/**
 * Unwraps Gemini Web's server-side link sanitizer which rewrites custom schemes
 * (`t3-thread://`, `t3-context://`) and local paths (`/abs/path`, `~/...`, `file:///...`)
 * into `https://www.google.com/search?q=...` or `google.com/url?q=...` redirects,
 * and strips any leaked `action_card_content` placeholder URLs while preserving
 * fenced code blocks (backtick/tilde, 3+ chars, including unclosed streaming fences)
 * and inline code spans verbatim.
 */
export function sanitizeGeminiMarkdown(text: string): string {
  if (!text) return text;
  if (!/google\.com\/(?:search|url)\?|googleusercontent\.com\/action_card_content\//i.test(text)) {
    return text;
  }
  const segments = splitMarkdownCodeSegments(text);
  let out = "";
  for (const seg of segments) {
    out += seg.isCode ? seg.text : sanitizeOutsideCode(seg.text);
  }
  return out.trim().length === 0 ? "" : out;
}

/**
 * Verifies that `latestText.slice(0, cutEnd)` is plausibly a minor reflow of
 * `trimmedEmitted` (rather than a completely different response that happened
 * to share a short tail word like `"Verification"`).
 */
function isCoherentContinuation(trimmedEmitted: string, latestText: string, cutEnd: number): boolean {
  const emittedLen = trimmedEmitted.length;
  if (emittedLen === 0 || cutEnd <= 0) return false;
  // Reject huge length shrinkage or blowup that cannot come from markdown/whitespace reflow.
  if (cutEnd < Math.floor(emittedLen * 0.6) || cutEnd > Math.ceil(emittedLen * 1.4) + 200) {
    return false;
  }
  const normalizeHead = (s: string): string =>
    s
      .slice(0, 200)
      .toLowerCase()
      .replace(/[#*_`~>\[\]()|]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const headA = normalizeHead(trimmedEmitted);
  const headB = normalizeHead(latestText);
  if (!headA || !headB) return false;
  // Fast-path: leading normalized prefix matches.
  const cmpLen = Math.min(24, headA.length, headB.length);
  let sharedPrefix = 0;
  while (sharedPrefix < cmpLen && headA.charCodeAt(sharedPrefix) === headB.charCodeAt(sharedPrefix)) {
    sharedPrefix += 1;
  }
  if (cmpLen > 0 && sharedPrefix / cmpLen >= 0.6) return true;
  // Fallback: token overlap across the opening ~200 chars (handles heading/prefix reflows).
  const tokensA = new Set(headA.split(" ").filter((t) => t.length >= 3));
  const tokensB = new Set(headB.split(" ").filter((t) => t.length >= 3));
  if (tokensA.size === 0 || tokensB.size === 0) return headA === headB;
  let overlap = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) overlap += 1;
  }
  return overlap / Math.min(tokensA.size, tokensB.size) >= 0.35;
}

/**
 * Computes the safe remaining text delta to emit when flushing a Gemini Web
 * response whose DOM may have been slightly reformatted after an earlier
 * streamed prefix (`emittedText`) was already sent to ACP.
 *
 * Never slices blindly by `emittedText.length` (which chops mid-word when an
 * earlier paragraph shrinks or reflows, e.g. `"Antigravity"` -> `"tigravity"`),
 * and never tail-anchors into an unrelated/replaced response whose opening does
 * not match `emittedText` (e.g. matching `"Verification"` inside a new heading).
 */
export function computeStreamDelta(emittedText: string, latestText: string): string {
  if (!latestText) return "";
  if (!emittedText) return latestText;
  if (latestText === emittedText) return "";

  // 1. Exact prefix fast-path.
  if (latestText.startsWith(emittedText)) {
    return latestText.slice(emittedText.length);
  }

  // 2. Exact tail-anchor match: locate the end of `emittedText` inside `latestText`
  //    so any earlier whitespace/markdown reflow doesn't shift the cut index.
  //    Gated on `isCoherentContinuation` so an unrelated response sharing a common
  //    word (e.g. "Verification") can never be sliced in half.
  const trimmedEmitted = emittedText.trimEnd();
  const trailingWs = emittedText.slice(trimmedEmitted.length);
  if (trimmedEmitted.length >= 16) {
    const anchorLengths = [80, 48, 28, 16];
    for (const len of anchorLengths) {
      if (trimmedEmitted.length < len) continue;
      const anchor = trimmedEmitted.slice(-len);
      if (!anchor.trim()) continue;
      const idx = latestText.lastIndexOf(anchor);
      if (idx !== -1) {
        const after = idx + anchor.length;
        if (isCoherentContinuation(trimmedEmitted, latestText, after)) {
          let cut = after;
          if (trailingWs) {
            let matched = 0;
            while (
              matched < trailingWs.length &&
              cut + matched < latestText.length &&
              latestText.charCodeAt(cut + matched) === trailingWs.charCodeAt(matched)
            ) {
              matched += 1;
            }
            cut += matched;
          }
          return latestText.slice(cut);
        }
      }
    }
  }

  // 3. Normalized last-line match: handles minor markdown/whitespace edits on the
  //    last emitted line (also gated on prefix/positional coherence).
  const emittedLines = trimmedEmitted
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length >= 8);
  const lastEmittedLine = emittedLines.at(-1);
  if (lastEmittedLine) {
    const latestLines = latestText.split(/\r?\n/);
    let offset = 0;
    const lineEnds: number[] = [];
    for (const line of latestLines) {
      offset += line.length + 1;
      lineEnds.push(offset);
    }
    for (let i = latestLines.length - 1; i >= 0; i--) {
      const norm = latestLines[i]!.replace(/\s+/g, " ").trim();
      if (norm === lastEmittedLine || norm.endsWith(lastEmittedLine)) {
        if (!isCoherentContinuation(trimmedEmitted, latestText, lineEnds[i]!)) {
          continue;
        }
        const remainderLines = latestLines.slice(i + 1);
        const rem = remainderLines.join("\n");
        if (!rem) return "";
        const trailingNewlines = (emittedText.match(/\n+$/) ?? [""])[0]!.length;
        if (trailingNewlines > 0) {
          let strip = trailingNewlines - 1;
          let start = 0;
          while (strip > 0 && start < rem.length && rem[start] === "\n") {
            start += 1;
            strip -= 1;
          }
          return rem.slice(start);
        }
        return `\n${rem}`;
      }
    }
  }

  // 4. Safe boundary fallback: compute longest common prefix and snap back to a
  //    paragraph/line/word boundary so we NEVER slice mid-word.
  let common = 0;
  const minLen = Math.min(emittedText.length, latestText.length);
  while (common < minLen && emittedText.charCodeAt(common) === latestText.charCodeAt(common)) {
    common += 1;
  }
  if (common === 0) {
    // Completely rewritten response — emit the full latest text on a fresh paragraph
    // so the user never receives a half-chopped tail.
    return emittedText.endsWith("\n\n") ? latestText : `\n\n${latestText}`;
  }
  let cut = common;
  // If `cut` landed inside an alphanumeric word, walk back to the start of that word/line.
  if (cut < latestText.length && /[A-Za-z0-9_]/.test(latestText[cut]!) && /[A-Za-z0-9_]/.test(latestText[cut - 1]!)) {
    const prevBreak = Math.max(latestText.lastIndexOf("\n", cut - 1), latestText.lastIndexOf(" ", cut - 1));
    cut = prevBreak >= 0 ? prevBreak + 1 : 0;
  }
  return latestText.slice(cut);
}

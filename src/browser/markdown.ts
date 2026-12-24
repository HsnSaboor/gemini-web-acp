import { homedir } from "node:os";

/**
 * Gemini Web funnels local file links through Google Search (`/search?q=/abs/path`)
 * or a `/url?q=...` redirect. Restore the original link so T3 Code file links work.
 */
export function unwrapGeminiHref(href: string, homeDir = homedir()): string {
  if (!href) return href;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "www.google.com" && host !== "google.com" && !host.endsWith(".google.com")) {
    return href;
  }
  if (url.pathname !== "/search" && url.pathname !== "/url") return href;
  const raw =
    url.searchParams.get("q") ??
    url.searchParams.get("url") ??
    url.searchParams.get("u");
  if (!raw) return href;
  const isLocal =
    raw.startsWith("file://") ||
    raw.startsWith("/") ||
    raw.startsWith("~/") ||
    raw.startsWith("t3-thread://") ||
    raw.startsWith("t3-context://");
  if (isLocal) {
    if (
      raw.startsWith("file://") ||
      raw.startsWith("t3-thread://") ||
      raw.startsWith("t3-context://")
    ) {
      return raw;
    }
    if (raw.startsWith("~/")) {
      const base = homeDir.replace(/\/+$/, "");
      return `file://${base}/${raw.slice(2)}`;
    }
    return `file://${raw}`;
  }
  // Real external redirect (`/url?q=https://...`) unwraps; a plain Google search stays.
  return url.pathname === "/url" ? raw : href;
}

/**
 * Browser-side DOM -> GitHub-Flavored Markdown serializer injected into Gemini Web's
 * `<message-content>` node so T3 Code renders headings, bold, inline code, fenced
 * code blocks, bullet/numbered lists, GFM tables, blockquotes, and clickable links
 * identically to native `pi` / `agy` responses.
 */
export const HTML_TO_MARKDOWN_JS = `const __HOME_DIR = ${JSON.stringify(homedir())};
const __unwrapGeminiHref = (href) => (${unwrapGeminiHref.toString()})(href, __HOME_DIR);
function __geminiNodeToMd(root) {
  function escCell(s) {
    return s.replace(/\\|/g, '\\\\|').replace(/\\r?\\n+/g, ' ').trim();
  }
  function inline(node) {
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') return '\\n';
    if (
      tag === 'button' ||
      tag === 'mat-icon' ||
      tag === 'svg' ||
      tag === 'style' ||
      tag === 'script' ||
      tag === 'spark-thinking-steps' ||
      tag === 'model-thoughts' ||
      tag === 'message-actions' ||
      tag === 'bard-avatar'
    ) return '';
    if (
      node.classList?.contains('thoughts-container') ||
      node.classList?.contains('thinking-content') ||
      node.classList?.contains('spark-thinking-container')
    ) return '';
    if (tag === 'code' && !node.closest('pre')) {
      const t = (node.textContent || '').replace(/\\n/g, ' ');
      if (!t) return '';
      return t.includes('\`') ? '\`\` ' + t + ' \`\`' : '\`' + t + '\`';
    }
    const inner = [...node.childNodes].map(inline).join('');
    if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : '';
    if (tag === 'em' || tag === 'i') return inner.trim() ? '*' + inner.trim() + '*' : '';
    if (tag === 'del' || tag === 's') return inner.trim() ? '~~' + inner.trim() + '~~' : '';
    if (tag === 'input') return '';
    if (tag === 'a') {
      const href = __unwrapGeminiHref(node.getAttribute('href') || '');
      const label = inner.trim();
      if (!href || /^javascript:/i.test(href)) return label;
      if (!label) return href;
      return '[' + label + '](' + href + ')';
    }
    return inner;
  }
  function renderList(listEl, ordered, depth) {
    const pad = '  '.repeat(depth);
    let idx = 1;
    const out = [];
    for (const child of listEl.children) {
      if (child.tagName.toLowerCase() !== 'li') continue;
      const prefix = ordered ? (idx++) + '. ' : '- ';
      const textParts = [];
      const subBlocks = [];
      for (const n of child.childNodes) {
        const nt = n.nodeType === 1 ? n.tagName.toLowerCase() : '';
        if (nt === 'ul' || nt === 'ol') {
          subBlocks.push(renderList(n, nt === 'ol', depth + 1));
        } else if (nt === 'input' && (n.getAttribute('type') || '').toLowerCase() === 'checkbox') {
          textParts.push(n.checked || n.hasAttribute('checked') ? '[x]' : '[ ]');
        } else if (nt === 'pre' || nt === 'code-block' || nt === 'blockquote') {
          const rendered = renderBlock(n);
          if (rendered) {
            const blockPad = '  '.repeat(depth + 1);
            subBlocks.push(rendered.split('\\n').map((l) => blockPad + l).join('\\n'));
          }
        } else if (nt === 'p') {
          textParts.push([...n.childNodes].map(inline).join('').trim());
        } else {
          textParts.push(inline(n));
        }
      }
      const line = textParts.join(' ').replace(/[ \\t]+/g, ' ').trim();
      if (line) out.push(pad + prefix + line);
      else if (subBlocks.length > 0) out.push(pad + prefix.trimEnd());
      for (const sub of subBlocks) {
        if (sub) out.push(sub);
      }
    }
    return out.join('\\n');
  }
  function renderTable(tableEl) {
    const rows = [...tableEl.querySelectorAll('tr')].map((tr) =>
      [...tr.querySelectorAll('th, td')].map((cell) => escCell([...cell.childNodes].map(inline).join('')))
    ).filter((r) => r.length > 0);
    if (rows.length === 0) return '';
    const colCount = Math.max(...rows.map((r) => r.length));
    const norm = rows.map((r) => {
      const padded = [...r];
      while (padded.length < colCount) padded.push('');
      return '| ' + padded.join(' | ') + ' |';
    });
    const sep = '| ' + Array(colCount).fill('---').join(' | ') + ' |';
    return [norm[0], sep, ...norm.slice(1)].join('\\n');
  }
  function renderBlock(node) {
    if (node.nodeType === 3) {
      const t = (node.nodeValue || '').trim();
      return t ? t : '';
    }
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    if (
      tag === 'button' ||
      tag === 'mat-icon' ||
      tag === 'svg' ||
      tag === 'style' ||
      tag === 'script' ||
      tag === 'spark-thinking-steps' ||
      tag === 'model-thoughts' ||
      tag === 'message-actions' ||
      tag === 'bard-avatar'
    ) return '';
    if (
      node.classList?.contains('thoughts-container') ||
      node.classList?.contains('thinking-content') ||
      node.classList?.contains('spark-thinking-container') ||
      node.getAttribute?.('data-test-id') === 'model-thoughts' ||
      node.getAttribute?.('data-test-id') === 'message-actions'
    ) return '';
    if (tag === 'hr') return '---';
    if (/^h[1-6]$/.test(tag)) {
      const lvl = Number(tag[1]);
      const t = [...node.childNodes].map(inline).join('').trim();
      return t ? '#'.repeat(lvl) + ' ' + t : '';
    }
    if (tag === 'pre' || tag === 'code-block') {
      const codeEl = node.querySelector('code') || node;
      const langHeader = node.querySelector('.code-block-decoration span, .code-block-header span');
      const clsMatch = /language-([a-z0-9_+-]+)/i.exec(codeEl.className || '');
      const lang = (clsMatch?.[1] || langHeader?.textContent || '').trim().toLowerCase();
      const body = (codeEl.textContent || '').replace(/\\n$/, '');
      return '\`\`\`' + (lang && lang !== 'code' ? lang : '') + '\\n' + body + '\\n\`\`\`';
    }
    if (tag === 'table' || tag === 'table-block' || node.classList?.contains('table-container') || node.classList?.contains('table-block-component') || node.classList?.contains('table-content')) {
      const t = tag === 'table' ? node : node.querySelector('table');
      return t ? renderTable(t) : '';
    }
    if (tag === 'ul') return renderList(node, false, 0);
    if (tag === 'ol') return renderList(node, true, 0);
    if (tag === 'blockquote') {
      const body = [...node.childNodes].map(renderBlock).filter(Boolean).join('\\n\\n');
      return body.split('\\n').map((l) => '> ' + l).join('\\n');
    }
    if (tag === 'p') {
      return [...node.childNodes].map(inline).join('').replace(/[ \\t]+\\n/g, '\\n').trim();
    }
    // Generic wrapper div/section/response-element/custom element: recurse if it contains block nodes.
    const hasBlockChild = [...node.children].some((c) =>
      /^(div|p|h[1-6]|ul|ol|pre|table|blockquote|hr|section|code-block|table-block|response-element)$/i.test(c.tagName)
    ) || Boolean(node.querySelector('table, pre, code-block'));
    if (hasBlockChild) {
      return [...node.childNodes].map(renderBlock).filter(Boolean).join('\\n\\n');
    }
    return [...node.childNodes].map(inline).join('').trim();
  }
  return [...root.childNodes]
    .map(renderBlock)
    .filter(Boolean)
    .join('\\n\\n')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim();
}`;

/**
 * Pure helper to determine which stable completed Markdown prefix can be emitted
 * without risking half-open tables or fenced code blocks breaking ACP appended chunks.
 */
export function stableMarkdownPrefix(md: string, generating: boolean): string {
  if (!generating) return md;
  const lastDoubleNl = md.lastIndexOf("\n\n");
  if (lastDoubleNl === -1) return "";
  let candidate = md.slice(0, lastDoubleNl + 2);
  // Do not split an unclosed fenced code block mid-stream.
  const fences = (candidate.match(/^```/gm) ?? []).length;
  if (fences % 2 !== 0) return "";
  // Do not emit an incomplete GFM table (missing separator row or ragged columns).
  const blocks = candidate.split("\n\n");
  const lastBlock = (blocks.at(-2) ?? "").trim();
  if (lastBlock.startsWith("|")) {
    const rows = lastBlock
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("|"));
    const colCounts = rows.map((row) => row.split("|").length);
    const valid = rows.length >= 2 && new Set(colCounts).size === 1;
    if (!valid) {
      blocks.splice(blocks.length - 2, 1);
      candidate = blocks.join("\n\n");
      if (candidate && !candidate.endsWith("\n\n")) candidate += "\n\n";
    }
  }
  return candidate;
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
          return latestText.slice(after);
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
        return rem ? `\n${rem}` : "";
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

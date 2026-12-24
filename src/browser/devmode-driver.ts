import { unlinkSync } from "node:fs";
import { hashFileContent, logStderr, type AppConfig, type InteractionMode, type ModelSpec, type ThinkingLevel } from "../config.ts";
import { buildTurn1ContextBlock } from "../acp/context.ts";
import {
  buildContextHandoffBlock,
  isMeaningfulGeminiTitle,
  type SessionHistoryMessage,
} from "../acp/handoff.ts";
import { discoverSkills } from "../acp/skills.ts";
import type { NoticePayload, PromptExecutor, PromptTurnResult } from "../acp/server.ts";
import type { SessionContext } from "../acp/session.ts";
import type { TelemetryDB } from "../telemetry/db.ts";
import type { BrowserClient } from "./ardia-client.ts";
import { captureArtifacts } from "./artifacts.ts";
import { HTML_TO_MARKDOWN_JS, computeStreamDelta, stableMarkdownPrefix } from "./markdown.ts";
import { normalizeDevmodeConversationUrl, type AccountPool } from "./pool.ts";
import { captureUsageSnapshot } from "./usage-scraper.ts";

/** Abort-aware sleep so cancellation interrupts polling immediately with zero lag. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const CHAT_MODE_PREAMBLE =
  "SYSTEM RULE (Chat Mode — MCP-first, Native Search/YouTube Allowed): ALWAYS use connected `@GeminiACP` MCP tools instead of Gemini Web native tools whenever they overlap. (1) Workspace files, code, edits, local search, git, shell: ALWAYS use local MCP `pi` tools (`read`, `read_files`, `edit`, `write`, `bash`, `bash_poll`, `bash_kill`, `grep`, `find`, `ls`) — NEVER Gemini native Python/Code Execution, cloud microVM, or Google Drive/Workspace tools. (2) Batching & Pi MCP Servers (`codemode`): Use `codemode` to run parallel/multi-step tool batches in one call (avoiding per-turn tool-call limits), filter large outputs in JS, and call configured Pi MCP servers (`tools.search.*`, `tools.n8n.*`, `tools.android_pilot.*`, `tools.sheet.*`, etc.; discover schemas via `await api()` or `await searchTools(...)`). (3) Visuals, charts, HTML UI, artifacts: ALWAYS use T3 Code `html_preview` then `html_render` — NEVER Gemini Canvas, Dynamic View, or native Generative UI unless the user explicitly asks for Gemini Canvas. (4) Shared browser/pages & devices/delegation/threads: ALWAYS use T3 Code `preview_*`, `device_*`, `orchestrator_capabilities`, `delegate_task`, `t3_thread_*` — NEVER Gemini's built-in browser for shared pages or fabricated outputs. (5) Gemini Native Tools Allowlist: You MAY use native Google Search and YouTube Search for live web research, current docs/news, and YouTube discovery (use `codemode` `tools.search.*` like `webfetch`/`fetchGithubReadme` when you need full raw page/README text or programmatic parsing); use native Image Generation, Maps, or personal Google Workspace ONLY when explicitly requested. Efficiency: batch reads with `read_files` or `codemode`, use `edit` with `edits[]`, poll long `bash` jobs with `bash_poll`, pass `search` to `orchestrator_capabilities`. Output clean GitHub-Flavored Markdown (headings, bold labels, inline `code`, fenced code blocks, lists, GFM tables, and `[basename](file:///abs/path)` links).";

export const TASK_MODE_GUARDRAIL =
  "SYSTEM RULE (Task Mode — Split-Brain Guardrail, MCP-first, Native Search/YouTube Allowed): ALWAYS prefer connected `@GeminiACP` MCP tools over overlapping Gemini Web native tools. (1) Repository reads, edits, writes, git ops, and local tests MUST use local MCP `pi` tools (`read`, `read_files`, `edit`, `write`, `bash`, `bash_poll`, `bash_kill`, `grep`, `find`, `ls`) or `codemode` — NEVER save project changes in Google's cloud microVM or use Google Drive/Workspace tools for repo files. (2) Use `codemode` to batch multi-step tool calls and invoke configured Pi MCP servers (`tools.search.*`, `tools.n8n.*`, `tools.android_pilot.*`, `tools.sheet.*`). (3) Cloud microVM & remote browser are strictly for isolated live staging QA, JS-heavy scraping, heavy data crunching, or untrusted sandboxing. (4) Inline T3 visuals/charts/UI: ALWAYS use `html_preview` then `html_render` — NEVER Gemini Canvas or native Generative UI unless explicitly requested. (5) Shared browser/pages & devices/delegation: ALWAYS use T3 Code `preview_*`, `device_*`, `delegate_task`, `t3_thread_*`. (6) Gemini Native Tools Allowlist: Native Google Search and YouTube Search are allowed for live web/video discovery (pair with `codemode` `tools.search.*` for raw page/README extraction); use native Image Gen/Maps/Workspace only when explicitly asked. Efficiency: batch reads with `read_files` or `codemode`, poll long `bash` jobs with `bash_poll`, pass `search` to `orchestrator_capabilities`. Format replies in clean GitHub-Flavored Markdown (headings, inline `code`, GFM tables, `[basename](file:///abs/path)` links).";

const RATE_LIMIT_RE =
  /reached your (?:current )?(?:usage |plan )?(?:limit|limit for now)|usage limit reached|quota exceeded|you(?:'re| are) out of (?:quota|messages)|try again (?:later|tomorrow)|rate limit/i;
const SANDBOX_FULL_RE =
  /(?:task mode )?sandbox storage (?:is )?full|sandbox (?:is )?(?:out of storage|storage full)|task storage (?:is )?full|sandbox[^.\n]{0,30}(?:full|out of storage|storage limit)|clear execution data/i;
const MCP_TRANSPORT_ERR_RE =
  /transport for env [^\n]+ not found in configuration|mcp server (?:error|unreachable)/i;
/**
 * Exact reply-shaped sandbox error (only honoured in Task mode for fresh responses).
 * Anchored to the full known sentence so a normal reply that merely repeats or quotes
 * the phrase cannot abort a turn.
 */
const SANDBOX_STRICT_REPLY_RE =
  /^(?:>\s*)?(?:(?:task mode )?sandbox storage|sandbox|task storage)\s+(?:is\s+)?full\s*[—–-]\s*clear execution data in gemini settings\s*(?:→|->|>)\s*task settings\.?\s*$/i;
/** Strict reply-shaped quota refusal (only honoured for short fresh replies). */
const RATE_LIMIT_STRICT_REPLY_RE =
  /^(?:>\s*)?(?:you(?:'ve| have)? reached your|you(?:'re| are) (?:currently )?(?:at|out of)|usage limit|quota limit|limit reached)/i;

/** Builds the optimized prompt sent to Gemini Web DevMode (mode-specific Chat vs Task preamble). */
export function buildDevmodePrompt(params: {
  promptText: string;
  systemContext?: string;
  sessionId: string;
  appMention: string;
  interactionMode: InteractionMode;
  thinkingLevel?: ThinkingLevel;
  isFirstTurn: boolean;
  includeTaskGuardrail: boolean;
}): string {
  const parts: string[] = [];
  if (params.isFirstTurn) {
    const levelTag = params.thinkingLevel ? ` thinking=${params.thinkingLevel}` : "";
    parts.push(`${params.appMention} [acp_session_id=${params.sessionId} mode=${params.interactionMode}${levelTag}]`);
    if (params.interactionMode === "task") {
      if (params.includeTaskGuardrail) parts.push(TASK_MODE_GUARDRAIL);
    } else {
      parts.push(CHAT_MODE_PREAMBLE);
    }
    if (params.systemContext?.trim()) {
      parts.push(params.systemContext.trim());
    }
  } else {
    parts.push(`[acp_session_id=${params.sessionId}]`);
  }
  parts.push(params.promptText);
  return parts.join("\n\n");
}

export interface PageTurnCheck {
  rateLimited: boolean;
  sandboxFull: boolean;
  mcpTransportError: boolean;
  observedBadge: string | null;
  downgraded: boolean;
}

/**
 * True when a model reply is short and plain enough that it could actually be a
 * system error line rather than a normal Markdown answer that merely mentions one.
 */
export function looksLikeSystemErrorReply(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 320) return false;
  if (/^```/m.test(t) || /^#{1,6}\s/m.test(t)) return false;
  if (/^\s*\|.*\|\s*$/m.test(t)) return false;
  const lines = t.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.length <= 3;
}

/**
 * Classifies Gemini Web page state.
 * `alertText` is the trusted error-surface text (visible banner/snackbar elements OUTSIDE
 * the model response). `responseText` is the assistant's own Markdown, which must never
 * trigger a system-error abort unless it is a short, fresh, plain error line in Task mode.
 */
export function classifyDomState(
  alertText: string,
  observedBadge: string | null,
  expectedBadge: ModelSpec["observedBadge"],
  opts?: { responseText?: string; interactionMode?: InteractionMode },
): PageTurnCheck {
  const alerts = alertText || "";
  const reply = opts?.responseText || "";
  const shortReply = looksLikeSystemErrorReply(reply);
  const rateLimited =
    RATE_LIMIT_RE.test(alerts) || (shortReply && RATE_LIMIT_STRICT_REPLY_RE.test(reply.trim()));
  const inChatMode = opts?.interactionMode === "chat";
  const sandboxFull = inChatMode
    ? false
    : SANDBOX_FULL_RE.test(alerts) || (shortReply && SANDBOX_STRICT_REPLY_RE.test(reply.trim()));
  const mcpTransportError =
    MCP_TRANSPORT_ERR_RE.test(alerts) ||
    (shortReply && /^(?:>\s*)?transport for env [^\n]+ not found in configuration/i.test(reply.trim()));
  const downgraded = Boolean(
    opts?.interactionMode !== "task" &&
      observedBadge &&
      expectedBadge === "Neon" &&
      !/neon/i.test(observedBadge) &&
      /helium|hydrogen|auto|flash/i.test(observedBadge),
  );
  return { rateLimited, sandboxFull, mcpTransportError, observedBadge, downgraded };
}

function jsString(s: string): string {
  return JSON.stringify(s);
}

/** Shared Quill/editor text-injection body used by both pre-upload injection and submit prep. */
function quillInjectBody(prompt: string): string {
  return `const editor = document.querySelector('rich-textarea [contenteditable="true"][aria-label*="prompt" i], [role="textbox"][aria-label*="prompt" i]') ||
        document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
        document.querySelector('textarea[aria-label*="prompt" i], textarea');
      if (!editor) throw new Error('Gemini prompt input not found in DevMode tab');
      const text = ${jsString(prompt)};
      const norm = (s) => (s || '').replace(/\\r\\n/g, '\\n').trim();
      editor.focus();
      if (editor.tagName === 'TEXTAREA') {
        if (norm(editor.value) !== norm(text)) {
          editor.value = text;
          editor.dispatchEvent(new Event('input', { bubbles: true }));
          editor.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else {
        const alreadySet = norm(editor.innerText) === norm(text) && norm(text).length > 0;
        if (!alreadySet) {
          // Strategy 1: Instant Quill-native <p> fragment injection.
          const lines = text.replace(/\\r\\n/g, '\\n').split('\\n');
          const frag = document.createDocumentFragment();
          for (let i = 0; i < lines.length; i++) {
            const p = document.createElement('p');
            if (lines[i].length > 0) p.textContent = lines[i];
            else p.appendChild(document.createElement('br'));
            frag.appendChild(p);
          }
          editor.replaceChildren(frag);
          editor.classList.remove('ql-blank');
          try {
            const sel = window.getSelection();
            if (sel) {
              const range = document.createRange();
              range.selectNodeContents(editor);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          } catch {}
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'insertFromPaste', data: null }));
          editor.dispatchEvent(new Event('change', { bubbles: true }));

          // Strategy 2: Fallback to ClipboardEvent paste if editor remained empty.
          if (norm(editor.innerText).length === 0 && norm(text).length > 0) {
            try {
              const dt = new DataTransfer();
              dt.setData('text/plain', text);
              editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
              editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
            } catch {}
          }

          // Strategy 3: Chunked execCommand('insertText') final fallback.
          if (norm(editor.innerText).length === 0 && norm(text).length > 0) {
            document.execCommand('selectAll', false, null);
            const CHUNK = 4000;
            for (let off = 0; off < text.length; off += CHUNK) {
              document.execCommand('insertText', false, text.slice(off, off + CHUNK));
            }
            editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
          }
        }
      }
      const __gwaEditorLen = norm(editor.value !== undefined ? editor.value : editor.innerText).length;`;
}

/**
 * Drives Gemini Web DevMode tabs in Ardia Browser:
 * - Toggles Chat vs Task mode & checks model badge
 * - Injects @GeminiACP + session_id + Task mode guardrail
 * - Streams DOM deltas to ACP session/update
 * - Rotates pooled accounts on rate-limit / downgrade; alerts on Task sandbox-full
 */
export class DevmodeDriver implements PromptExecutor {
  private readonly client: BrowserClient;
  private readonly pool: AccountPool;
  private readonly config: AppConfig;
  private readonly telemetry: TelemetryDB;

  constructor(
    client: BrowserClient,
    pool: AccountPool,
    config: AppConfig,
    telemetry: TelemetryDB,
  ) {
    this.client = client;
    this.pool = pool;
    this.config = config;
    this.telemetry = telemetry;
  }

  private async selectAppIfNeeded(tabId: string): Promise<string> {
    const appName = this.config.mcp.devmode_app_mention.replace(/^@/, "");
    // Short, idempotent step evaluated from Node so a slow/hydrating DevMode tab never
    // blocks a single Runtime.evaluate long enough to hit the CDP timeout.
    const stepExpr = `(() => {
      const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const targets = [norm(${jsString(appName)}), 'geminiacp', 'geminiwebacp'];
      const matches = (label) => {
        const n = norm(label);
        return Boolean(n) && targets.some((t) => n === t || n.startsWith(t));
      };
      const activeApp = document.querySelector('button[aria-label^="Change app:" i]');
      const activeLabel = (activeApp?.innerText || '').trim();
      if (activeApp && matches(activeLabel)) return { state: 'selected', label: activeLabel };
      const dialog = document.querySelector('dev-mode-app-picker-dialog, [role="dialog"], mat-dialog-container');
      if (dialog && /choose an app/i.test(dialog.innerText || '')) {
        const btn = [...dialog.querySelectorAll('button.app-row, button[role="option"]')].find((el) => {
          const title = (el.querySelector('.app-title')?.textContent || el.innerText || '').trim();
          return matches(title);
        });
        if (btn) {
          const pickedLabel = (btn.querySelector('.app-title')?.textContent || btn.innerText || '').trim();
          btn.click();
          return { state: 'clicked', label: pickedLabel };
        }
        return { state: 'dialog' };
      }
      const chooseBtn = [...document.querySelectorAll('button')].find(
        (b) => /^choose an app$/i.test((b.innerText || '').trim()),
      );
      if (chooseBtn) {
        chooseBtn.click();
        return { state: 'opened' };
      }
      return { state: 'waiting' };
    })()`;
    let lastState = 'waiting';
    for (let i = 0; i < 60; i++) {
      try {
        const res = await this.client.evalInTab<{ state?: string; label?: string }>(tabId, stepExpr, {
          timeoutMs: 8000,
        });
        lastState = res?.state ?? 'waiting';
        if (res?.label?.trim() && (res.state === 'selected' || res.state === 'clicked')) {
          logStderr("driver", `App selection check: ${res.state.toUpperCase()}:${res.label}`);
          return "@" + res.label.trim();
        }
      } catch (err) {
        logStderr("driver", `App selection warning: ${String(err)}`);
      }
      await Bun.sleep(lastState === 'opened' ? 180 : 250);
    }
    logStderr("driver", `App selection check: NO_APP_DIALOG (last=${lastState})`);
    return this.config.mcp.devmode_app_mention;
  }

  /** Waits (Node-side, short polls) until the DevMode GeminiACP app reports Active. */
  private async waitForDevModeActive(tabId: string, timeoutMs = 12_000): Promise<boolean> {
    const expr = `(() => {
      const panel = document.querySelector('[role="region"][aria-label="Developer Mode"]');
      if (!panel) return 'NO_PANEL';
      const t = panel.innerText || '';
      const m = /(\\d+)\\s*\\/\\s*(\\d+)\\s*tools/i.exec(t);
      const active = /(?:^|\\n)\\s*Active\\s*(?:\\n|$)/i.test(t);
      return (active ? 'ACTIVE' : 'WAITING') + ':' + (m ? m[1] + '/' + m[2] : '0/0');
    })()`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const status = await this.client.evalInTab<string>(tabId, expr, { timeoutMs: 8000 });
        if (typeof status !== "string" || status === "NO_PANEL") return false;
        const toolMatch = /:(\d+)\/(\d+)/.exec(status);
        const syncedTools = toolMatch ? Number(toolMatch[1]) : 0;
        if (status.startsWith("ACTIVE") || syncedTools > 0) {
          logStderr("driver", `DevMode app ready (${status})`);
          return true;
        }
      } catch (err) {
        logStderr("driver", `DevMode readiness warning: ${String(err)}`);
      }
      await Bun.sleep(250);
    }
    logStderr("driver", "DevMode app did not report Active before timeout; proceeding");
    return false;
  }

  private async ensureModeAndReadBadge(
    tabId: string,
    mode: InteractionMode,
    expectedBadge: string,
    thinkingLevel: ThinkingLevel,
  ): Promise<string | null> {
    // Stage 1: click the Chat/Task mode toggle and poll (from Node) until the model badge mounts.
    const modeExpr = `(() => {
      const targetMode = ${jsString(mode)};
      const buttons = [...document.querySelectorAll('button, [role="tab"], [role="radio"]')];
      const modeBtn = buttons.find((b) => {
        const label = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
        return targetMode === 'task' ? /^task$/i.test(label) : /^chat$/i.test(label);
      });
      if (modeBtn && modeBtn.getAttribute('aria-pressed') !== 'true' && modeBtn.getAttribute('aria-selected') !== 'true' && modeBtn.getAttribute('aria-checked') !== 'true') {
        modeBtn.click();
        return { clicked: true, hasBadge: false, badge: '' };
      }
      const badgeEl = document.querySelector('button[aria-label^="Open mode picker" i], [data-test-id="model-selector"], button[aria-label*="model" i], .model-picker-label');
      const badge = badgeEl ? ((badgeEl.innerText || '').trim() || (badgeEl.getAttribute('aria-label') || '').trim()) : '';
      return { clicked: false, hasBadge: Boolean(badgeEl), badge };
    })()`;
    let badgeReady = false;
    for (let i = 0; i < 50; i++) {
      try {
        const st = await this.client.evalInTab<{ clicked?: boolean; hasBadge?: boolean }>(tabId, modeExpr, {
          timeoutMs: 8000,
        });
        if (st?.hasBadge) {
          badgeReady = true;
          break;
        }
        await Bun.sleep(st?.clicked ? 350 : 200);
      } catch (err) {
        logStderr("driver", `Mode switch warning: ${String(err)}`);
        await Bun.sleep(250);
      }
    }
    if (!badgeReady) {
      logStderr("driver", `Mode=${mode} expected=${expectedBadge} observed=unknown (badge not found)`);
      return null;
    }

    // Stage 2: choose the model + thinking level in the badge overlay menu using short
    // synchronous Node-polled evals (no async/while loops inside Runtime.evaluate).
    const readBadgeExpr = `(() => {
      const el = document.querySelector('button[aria-label^="Open mode picker" i], [data-test-id="model-selector"], button[aria-label*="model" i], .model-picker-label');
      if (!el) return '';
      return ((el.innerText || '').trim() || (el.getAttribute('aria-label') || '').trim());
    })()`;
    try {
      let appliedThinking: string | null = null;
      // Both Chat and Task modes expose the model picker (Helium vs Neon) and, when
      // available in the overlay menu, the Thinking Level submenu.
      const current = await this.client.evalInTab<string>(
        tabId,
        `(() => {
          const el = document.querySelector('button[aria-label^="Open mode picker" i], [data-test-id="model-selector"], button[aria-label*="model" i], .model-picker-label');
          return el ? ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')).trim() : '';
        })()`,
        { timeoutMs: 6000, retryOnTimeout: false },
      );
      const expectedRe = expectedBadge ? new RegExp(`\\b${expectedBadge}\\b`, "i") : null;
      const needsModel = Boolean(typeof current === "string" && current.length > 0 && expectedRe && !expectedRe.test(current));
      const openMenuExpr = `(() => {
        if (document.querySelector('.cdk-overlay-pane')) return true;
        const el = document.querySelector('button[aria-label^="Open mode picker" i], [data-test-id="model-selector"], button[aria-label*="model" i], .model-picker-label');
        if (el) { el.click(); return true; }
        return false;
      })()`;
      if (needsModel) {
        await this.client.evalInTab<boolean>(tabId, openMenuExpr, { timeoutMs: 6000, retryOnTimeout: false });
        await Bun.sleep(250);
        const clickedModel = await this.client.evalInTab<boolean>(
          tabId,
          `(() => {
            const expected = ${jsString(expectedBadge)};
            const item = [...document.querySelectorAll('.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane [role="menuitemradio"]')].find(
              (e) => new RegExp('\\\\b' + expected + '\\\\b', 'i').test(e.innerText || '') && !e.hasAttribute('disabled') && e.getAttribute('aria-disabled') !== 'true',
            );
            if (item) { item.click(); return true; }
            return false;
          })()`,
          { timeoutMs: 6000, retryOnTimeout: false },
        );
        if (clickedModel === true) {
          const modelDeadline = Date.now() + 2500;
          while (Date.now() < modelDeadline) {
            await Bun.sleep(150);
            const cur = await this.client.evalInTab<string>(tabId, readBadgeExpr, { timeoutMs: 5000, retryOnTimeout: false }).catch(() => "");
            if (typeof cur !== "string" || !cur || expectedRe?.test(cur)) break;
          }
        }
      }
      await this.client.evalInTab<boolean>(tabId, openMenuExpr, { timeoutMs: 6000, retryOnTimeout: false });
      await Bun.sleep(220);
      const clickedTl = await this.client.evalInTab<boolean>(
        tabId,
        `(() => {
          const tlBtn = [...document.querySelectorAll('.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane div')].find(
            (e) => /^thinking level$/i.test((e.innerText || '').trim()),
          );
          if (tlBtn) { tlBtn.click(); return true; }
          return false;
        })()`,
        { timeoutMs: 6000, retryOnTimeout: false },
      );
      if (clickedTl) {
        await Bun.sleep(200);
        const picked = await this.client.evalInTab<boolean>(
          tabId,
          `(() => {
            const targetThinking = ${jsString(thinkingLevel)};
            const choice = [...document.querySelectorAll('.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane div')].find(
              (e) => new RegExp('^' + targetThinking + '\\\\b', 'i').test((e.innerText || '').trim()) && e.children.length <= 2,
            );
            if (choice) { choice.click(); return true; }
            return false;
          })()`,
          { timeoutMs: 6000, retryOnTimeout: false },
        );
        if (picked) {
          appliedThinking = thinkingLevel;
          await Bun.sleep(150);
        }
      }
      await this.client
        .evalInTab<boolean>(
          tabId,
          `(() => { if (document.querySelector('.cdk-overlay-pane')) { document.body.click(); return true; } return false; })()`,
          { timeoutMs: 5000, retryOnTimeout: false },
        )
        .catch(() => false);
      const badgeAfter = await this.client.evalInTab<string>(tabId, readBadgeExpr, { timeoutMs: 6000, retryOnTimeout: false });
      logStderr("driver", `Mode=${mode} expected=${expectedBadge} observed=${badgeAfter || "unknown"} thinking=${appliedThinking ?? thinkingLevel}`);
      return badgeAfter || null;
    } catch (err) {
      logStderr("driver", `Mode/badge/thinking check warning: ${String(err)}`);
      return null;
    }
  }

  private async captureConversationUrl(tabId: string, userIndex: number): Promise<string | null> {
    try {
      const quick = await this.client.evalInTab<{ url: string | null; opened: boolean }>(
        tabId,
        `(() => {
          const rx = /\\/(?:app|devmode)\\/([a-f0-9]{8,})/i;
          if (rx.test(location.href)) return { url: location.href, opened: false };
          const link = document.querySelector('conversations-list a[href*="/app/"], conversations-list a[href*="/devmode/"]');
          if (link) return { url: link.getAttribute('href') || location.href, opened: false };
          const openBtn = document.querySelector('button[aria-label="Open sidebar"]');
          if (openBtn instanceof HTMLElement) {
            openBtn.click();
            return { url: null, opened: true };
          }
          return { url: location.href, opened: false };
        })()`,
        { timeoutMs: 6000, retryOnTimeout: false },
      );
      if (quick?.url) return normalizeDevmodeConversationUrl(quick.url, userIndex);
      if (quick?.opened) {
        let found: string | null = null;
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          await Bun.sleep(150);
          found = await this.client
            .evalInTab<string | null>(
              tabId,
              `(() => {
                const link = document.querySelector('conversations-list a[href*="/app/"], conversations-list a[href*="/devmode/"]');
                return link ? link.getAttribute('href') : null;
              })()`,
              { timeoutMs: 5000, retryOnTimeout: false },
            )
            .catch(() => null);
          if (found) break;
        }
        await this.client
          .evalInTab(
            tabId,
            `(() => { const b = document.querySelector('button[aria-label="Close sidebar"]'); if (b instanceof HTMLElement) b.click(); return true; })()`,
            { timeoutMs: 4000, retryOnTimeout: false },
          )
          .catch(() => {});
        return normalizeDevmodeConversationUrl(found, userIndex);
      }
      return null;
    } catch (err) {
      logStderr("driver", `Conversation URL capture warning: ${String(err)}`);
      return null;
    }
  }

  private async captureConversationTitle(tabId: string): Promise<string | null> {
    const expr = `(() => {
      const candidates = [];
      const activeSidebar = document.querySelector(
        'conversations-list a.selected, conversations-list a[aria-current="page"], .conversation.selected, [data-test-id="conversation-title"], .conversation-title-text',
      );
      if (activeSidebar) {
        const t = (activeSidebar.innerText || activeSidebar.getAttribute('title') || '').trim();
        if (t) candidates.push(t);
      }
      const docTitle = (document.title || '')
        .replace(/\\s*[-|–—]\\s*(?:Google\\s+)?Gemini.*$/i, '')
        .replace(/^Google\\s+Gemini\\s*[-|–—:]?\\s*/i, '')
        .trim();
      if (docTitle) candidates.push(docTitle);
      return candidates;
    })()`;
    try {
      const candidates = await this.client.evalInTab<string[]>(tabId, expr, { timeoutMs: 4000 });
      if (Array.isArray(candidates)) {
        for (const c of candidates) {
          if (isMeaningfulGeminiTitle(c)) return c.replace(/\s+/g, " ").trim();
        }
      }
    } catch {
      // Ignore title capture errors.
    }
    return null;
  }

  /**
   * Ensures the Gemini Web tab is completely idle before uploading images or submitting a prompt:
   * - Auto-confirms any open "Cancel response generation?" modal (`Yes, cancel`).
   * - Detects BOTH enabled and disabled/greyed-out Stop buttons (closing the disabled-Stop blind spot).
   * - If a greyed-out Stop button stays stuck for >=10s, reloads the tab as a self-healing fallback.
   */
  private async ensureIdleBeforeSubmit(tabId: string, signal?: AbortSignal): Promise<void> {
    const stateExpr = `(() => {
      let modalState = 'NONE';
      const dialogs = [...document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane')];
      for (const d of dialogs) {
        const txt = (d.innerText || '').trim();
        if (!/cancel response generation|wait until the response is cancelled/i.test(txt)) continue;
        const yesBtn = [...d.querySelectorAll('button')].find((b) =>
          /^yes,?\\s*cancel$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()) ||
          /^yes$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()),
        );
        if (yesBtn && !yesBtn.disabled && yesBtn.getAttribute('aria-disabled') !== 'true') {
          yesBtn.click();
          modalState = 'CONFIRMED';
        } else {
          modalState = 'OPEN';
        }
        break;
      }
      const isVisible = (b) => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const stopBtns = [...document.querySelectorAll('button')].filter((b) => {
        const aria = (b.getAttribute('aria-label') || '').trim();
        const tooltip = (b.getAttribute('mattooltip') || b.getAttribute('title') || b.getAttribute('data-test-id') || '').trim();
        const cls = String(b.className || '');
        const txt = (b.innerText || '').trim();
        const iconText = [...b.querySelectorAll('mat-icon, span, i')]
          .map((e) => ((e.innerText || '') + ' ' + (e.getAttribute('fonticon') || '')).trim())
          .join(' ');
        const matches =
          /stop(?:\\s+response|\\s+generating)?/i.test(aria) ||
          /stop/i.test(tooltip) ||
          /stop/i.test(cls) ||
          /^stop$/i.test(txt) ||
          /^stop$/i.test(iconText);
        return matches && isVisible(b);
      });
      const stopEnabled = stopBtns.some((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true');
      const stopDisabled = !stopEnabled && stopBtns.length > 0;
      const lastModelResp = [...document.querySelectorAll('model-response, [data-message-author-role="model"]')].at(-1) || null;
      const lastHasActions = Boolean(
        lastModelResp && lastModelResp.querySelector('message-actions, [data-test-id="message-actions"], button[aria-label*="Good response" i], button[aria-label*="Copy" i]'),
      );
      const busySel = '.loading-indicator, mat-progress-bar[mode="indeterminate"], mat-progress-spinner, mat-spinner, [role="progressbar"], [aria-busy="true"], bard-avatar.thinking, .thinking-indicator';
      const busyRoot = lastModelResp || document.querySelector('.response-container-content');
      const busyIndicator = Boolean(
        !lastHasActions && busyRoot && [...busyRoot.querySelectorAll(busySel)].some((el) => isVisible(el)),
      );
      return { modalState, stopEnabled, stopDisabled, busyIndicator };
    })()`;

    let st: { modalState?: string; stopEnabled?: boolean; stopDisabled?: boolean; busyIndicator?: boolean } | null;
    try {
      st = await this.client.evalInTab(tabId, stateExpr, { timeoutMs: 6000, retryOnTimeout: false });
    } catch {
      return;
    }

    if (!st || typeof st !== "object") return;
    const isIdle = (s: typeof st) =>
      !s ||
      ((!s.modalState || s.modalState === "NONE") && !s.stopEnabled && !s.stopDisabled && !s.busyIndicator);

    if (isIdle(st)) {
      return;
    }

    logStderr(
      "driver",
      `Pre-submit idle guard triggered (modal=${st.modalState ?? "NONE"}, stopEnabled=${Boolean(st.stopEnabled)}, stopDisabled=${Boolean(st.stopDisabled)}, busy=${Boolean(st.busyIndicator)})`,
    );

    if (st.modalState === "CONFIRMED" || st.stopEnabled) {
      await this.clickStop(tabId, { untilIdleMs: 12_000 });
    }

    let disabledStopSince = st.stopDisabled ? Date.now() : 0;
    let reloaded = false;

    // No timeout here: wait until the Gemini tab is genuinely idle (or the turn is cancelled).
    while (true) {
      if (signal?.aborted) return;
      await sleepAbortable(220, signal);
      if (signal?.aborted) return;

      try {
        st = await this.client.evalInTab(tabId, stateExpr, { timeoutMs: 6000, retryOnTimeout: false });
      } catch {
        continue;
      }

      if (!st || isIdle(st)) {
        logStderr("driver", "Pre-submit idle guard: tab is now idle");
        return;
      }

      if (st.modalState === "CONFIRMED" || st.modalState === "OPEN" || st.stopEnabled) {
        disabledStopSince = 0;
        await this.clickStop(tabId, { untilIdleMs: 8_000 });
        continue;
      }

      if (st.stopDisabled || (!st.stopEnabled && st.busyIndicator)) {
        if (disabledStopSince === 0) disabledStopSince = Date.now();
        const stuckThresholdMs = st.stopDisabled ? 3_500 : 4_500;
        if (!reloaded && Date.now() - disabledStopSince >= stuckThresholdMs) {
          reloaded = true;
          logStderr(
            "driver",
            `Stuck ${st.stopDisabled ? "greyed-out Stop button" : "busy indicator"} >=${stuckThresholdMs}ms; reloading tab to recover composer`,
          );
          await this.reloadAndAwaitEditor(tabId, signal);
          disabledStopSince = 0;
        }
      } else {
        disabledStopSince = 0;
      }
    }
  }

  /**
   * Injects prompt text into Gemini's Quill editor synchronously (<20ms even for 50KB+ prompts).
   * Called BEFORE image uploads (so text is never added late) and re-verified before clicking Send.
   */
  private async injectEditorText(tabId: string, prompt: string): Promise<boolean> {
    const injectExpr = `(() => {
      try {
        ${quillInjectBody(prompt)}
        return __gwaEditorLen > 0 || text.trim().length === 0;
      } catch {
        return false;
      }
    })()`;
    return this.client.evalInTab<boolean>(tabId, injectExpr, {
      timeoutMs: 12_000,
      retryOnTimeout: false,
    });
  }

  private async submitPrompt(
    tabId: string,
    prompt: string,
    opts?: { skipHydrationWait?: boolean; skipIdleGuard?: boolean; signal?: AbortSignal },
  ): Promise<{ prevCount: number; prevUserQueryCount: number; prevLastTextLen: number; prevLastSig: string; prevLastUserQuerySig?: string }> {
    const editorExpr = `(() => {
      const editor = document.querySelector('rich-textarea [contenteditable="true"][aria-label*="prompt" i], [role="textbox"][aria-label*="prompt" i]') ||
        document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
        document.querySelector('textarea[aria-label*="prompt" i], textarea');
      return Boolean(editor);
    })()`;
    // Fast-path: on warm hydrated tabs, skip the separate editor probe and hydration loop.
    if (!opts?.skipHydrationWait) {
      let hasEditor = false;
      for (let i = 0; i < 50; i++) {
        if (opts?.signal?.aborted) throw new Error("Turn cancelled");
        try {
          hasEditor = await this.client.evalInTab<boolean>(tabId, editorExpr, { timeoutMs: 8000 });
        } catch {
          hasEditor = false;
        }
        if (hasEditor) break;
        await sleepAbortable(180, opts?.signal);
      }
      if (!hasEditor) throw new Error("Gemini prompt input not found in DevMode tab");

      // Wait for conversation hydration to settle before marking stale nodes.
      let stableTicks = 0;
      let lastCount = -1;
      for (let i = 0; i < 24; i++) {
        if (opts?.signal?.aborted) throw new Error("Turn cancelled");
        let cur = lastCount;
        try {
          cur = await this.client.evalInTab<number>(
            tabId,
            `document.querySelectorAll('model-response, [data-message-author-role="model"]').length`,
            { timeoutMs: 8000 },
          );
        } catch {
          // Treat a failed count read as no change.
        }
        if (cur === lastCount) stableTicks += 1;
        else {
          stableTicks = 0;
          lastCount = cur;
        }
        if (stableTicks >= 2) break;
        await sleepAbortable(120, opts?.signal);
      }
    }

    // Ensure any prior generation or "Cancel response generation?" modal is cleared BEFORE
    // stamping data-gwa-stale="1", so a still-running <model-response> is never hidden.
    if (!opts?.skipIdleGuard) {
      await this.ensureIdleBeforeSubmit(tabId, opts?.signal);
    }

    // Fast, timeout-proof Quill DOM fragment injection (<20ms even for 50KB+ prompts),
    // avoiding synchronous document.execCommand('insertText') which hangs Chrome for >20s on large prompts.
    const prepExpr = `(() => {
      const existingNodes = [...document.querySelectorAll('model-response, [data-message-author-role="model"]')];
      for (const n of existingNodes) n.setAttribute('data-gwa-stale', '1');
      const prevCount = existingNodes.length;
      const lastExisting = existingNodes.length ? existingNodes[existingNodes.length - 1] : null;
      const lastExistingText = lastExisting ? (lastExisting.innerText || '').trim() : '';
      const prevLastTextLen = lastExistingText.length;
      const prevLastSig = prevLastTextLen > 0
        ? prevLastTextLen + ':' + lastExistingText.slice(0, 48) + ':' + lastExistingText.slice(-48)
        : '';
      const uqNodes = [...document.querySelectorAll('user-query, [data-message-author-role="user"]')];
      const prevUserQueryCount = uqNodes.length;
      const lastUq = uqNodes.length ? uqNodes[uqNodes.length - 1] : null;
      const lastUqText = lastUq ? (lastUq.innerText || '').trim() : '';
      const prevLastUserQuerySig = lastUqText.length > 0
        ? lastUqText.length + ':' + lastUqText.slice(0, 48) + ':' + lastUqText.slice(-48)
        : '';
      window.__gwaSnapKey = '';
      ${quillInjectBody(prompt)}
      return { prevCount, prevUserQueryCount, prevLastTextLen, prevLastSig, prevLastUserQuerySig, editorLen: __gwaEditorLen };
    })()`;
    const meta = await this.client.evalInTab<{
      prevCount: number;
      prevUserQueryCount: number;
      prevLastTextLen: number;
      prevLastSig: string;
      prevLastUserQuerySig?: string;
      editorLen?: number;
    }>(tabId, prepExpr, { timeoutMs: 12_000, retryOnTimeout: false });
    if (prompt.trim().length > 0 && meta?.editorLen === 0) {
      await this.injectEditorText(tabId, prompt).catch(() => false);
    }

    // Node-polled synchronous submit loop: each eval completes in <5ms so a slow/transitioning
    // Gemini composer NEVER triggers `ardia browse cdp Runtime.evaluate timed out after 20s`.
    const promptNonEmpty = prompt.trim().length > 0;
    const sendStepExpr = (nudge: boolean) => `(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane')];
      for (const d of dialogs) {
        const txt = (d.innerText || '').trim();
        if (!/cancel response generation|wait until the response is cancelled/i.test(txt)) continue;
        const yesBtn = [...d.querySelectorAll('button')].find((b) =>
          /^yes,?\\s*cancel$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()) ||
          /^yes$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()),
        );
        if (yesBtn && !yesBtn.disabled) {
          yesBtn.click();
          return { state: 'MODAL_CONFIRMED' };
        }
        return { state: 'MODAL_OPEN' };
      }
      const uploadingWrappers = [...document.querySelectorAll('.attachment-preview-wrapper, [data-test-id*="attachment" i], .file-preview-container, uploader-file-preview, .image-preview-container')].filter((w) =>
        Boolean(w.querySelector('mat-spinner, mat-progress-spinner, mat-progress-bar, [role="progressbar"], [aria-busy="true"], .loading-indicator, .uploading, .spinner')),
      );
      if (uploadingWrappers.length > 0) {
        return { state: 'UPLOADING' };
      }
      const ed =
        document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
        document.querySelector('rich-textarea [contenteditable="true"][aria-label*="prompt" i]') ||
        document.querySelector('textarea[aria-label*="prompt" i], textarea');
      const editorText = ((ed?.value ?? ed?.innerText ?? '') + '').trim();
      const promptNonEmpty = ${promptNonEmpty ? "true" : "false"};
      const sendBtn = [...document.querySelectorAll('button')].find((b) => {
        const a = (b.getAttribute('aria-label') || '').toLowerCase();
        const r = b.getBoundingClientRect();
        return /send message|send|submit/i.test(a) && r.width > 0 && r.height > 0 && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      });
      if (sendBtn) {
        if (promptNonEmpty && editorText.length === 0) return { state: 'EDITOR_EMPTY' };
        sendBtn.click();
        return { state: 'CLICKED' };
      }
      const stopBtns = [...document.querySelectorAll('button')].filter((b) => {
        const aria = (b.getAttribute('aria-label') || '').trim();
        const tip = (b.getAttribute('mattooltip') || b.getAttribute('title') || b.getAttribute('data-test-id') || '').trim();
        const txt = (b.innerText || '').trim();
        if (!(/stop(?:\\s+response|\\s+generating)?/i.test(aria) || /stop/i.test(tip) || /^stop$/i.test(txt))) return false;
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (stopBtns.length > 0) {
        const enabledStop = stopBtns.find((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true');
        if (enabledStop) {
          enabledStop.click();
          return { state: 'STOP_CLICKED' };
        }
        return { state: 'STOP_DISABLED' };
      }
      if (promptNonEmpty && editorText.length === 0) return { state: 'EDITOR_EMPTY' };
      if (${nudge ? "true" : "false"}) {
        if (ed) {
          ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
          ed.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      return { state: 'WAITING' };
    })()`;

    let clickedSend = false;
    let nudged = false;
    let disabledStopSince = 0;
    let modalRecoveries = 0;
    let submitWaitedSince = Date.now();
    while (true) {
      if (opts?.signal?.aborted) throw new Error("Turn cancelled");
      // Just dispatch a harmless input event once if Gemini hasn't re-enabled Send yet;
      // never abort the submit while the page is still uploading / recovering.
      const shouldNudge = !nudged && Date.now() - submitWaitedSince > 5_000;
      if (shouldNudge) nudged = true;
      const step = await this.client
        .evalInTab<{ state?: string } | boolean>(tabId, sendStepExpr(shouldNudge), {
          timeoutMs: 8000,
          retryOnTimeout: false,
        })
        .catch(() => ({ state: "ERR" }));
      const state = typeof step === "object" && step ? step.state : "";
      if (step === true || state === "CLICKED") {
        clickedSend = true;
        break;
      }
      if (state === "UPLOADING") {
        disabledStopSince = 0;
        nudged = false;
        submitWaitedSince = Date.now();
        await sleepAbortable(150, opts?.signal);
        continue;
      }
      if (state === "EDITOR_EMPTY") {
        disabledStopSince = 0;
        await this.injectEditorText(tabId, prompt).catch(() => false);
        await sleepAbortable(120, opts?.signal);
        continue;
      }
      if (state === "MODAL_CONFIRMED" || state === "MODAL_OPEN" || state === "STOP_CLICKED") {
        modalRecoveries += 1;
        if (modalRecoveries <= 6) {
          logStderr("driver", `Submit loop: ${state}; waiting for Gemini to become idle before sending`);
          await this.ensureIdleBeforeSubmit(tabId, opts?.signal);
          await this.injectEditorText(tabId, prompt).catch(() => false);
          submitWaitedSince = Date.now();
        }
        await sleepAbortable(200, opts?.signal);
        continue;
      }
      if (state === "STOP_DISABLED") {
        if (disabledStopSince === 0) disabledStopSince = Date.now();
        if (Date.now() - disabledStopSince > 8_000) {
          await this.clickStop(tabId, { untilIdleMs: 4_000 });
          disabledStopSince = 0;
        }
        await sleepAbortable(200, opts?.signal);
        continue;
      }
      disabledStopSince = 0;
      await sleepAbortable(150, opts?.signal);
    }
    if (!clickedSend) {
      throw new Error("Gemini Send message button never became enabled (turn cancelled)");
    }

    // Verify submission landed (new/mutated user-query, fresh model-response, cleared composer,
    // or visible Stop button with cleared composer — handles virtualized long chats & image uploads).
    // CRITICAL: If a "Cancel response generation?" modal appears, NEVER treat `rem === 0` or
    // `stopVisible` (from the old turn) as submitted; return 'MODAL_SEEN' so we wait for idle,
    // re-inject the prompt, and click Send cleanly.
    const verifyExpr = (
      retryClick: boolean,
      curMeta: { prevUserQueryCount: number; prevCount: number; prevLastUserQuerySig?: string },
    ) => `(() => {
      const prevUqs = ${curMeta.prevUserQueryCount};
      const prevMrs = ${curMeta.prevCount};
      const prevLastUqSig = ${jsString(curMeta.prevLastUserQuerySig ?? "")};
      const promptNonEmpty = ${promptNonEmpty ? "true" : "false"};
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const dialogs = [...document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane')];
      for (const d of dialogs) {
        const txt = (d.innerText || '').trim();
        if (!/cancel response generation|wait until the response is cancelled/i.test(txt)) continue;
        const yesBtn = [...d.querySelectorAll('button')].find((b) =>
          /^yes,?\\s*cancel$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()) ||
          /^yes$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()),
        );
        if (yesBtn && !yesBtn.disabled) yesBtn.click();
        return 'MODAL_SEEN';
      }
      const uqNodes = [...document.querySelectorAll('user-query, [data-message-author-role="user"]')];
      const mrNodes = [...document.querySelectorAll('model-response, [data-message-author-role="model"]')];
      const uqNow = uqNodes.length;
      const mrNow = mrNodes.length;
      const freshMrs = mrNodes.filter((n) => !n.hasAttribute('data-gwa-stale')).length;
      if (uqNow > prevUqs || mrNow > prevMrs || freshMrs > 0) return 'SUBMITTED';
      const lastUq = uqNodes.length ? uqNodes[uqNodes.length - 1] : null;
      const lastUqText = lastUq ? (lastUq.innerText || '').trim() : '';
      const lastUqSig = lastUqText.length > 0
        ? lastUqText.length + ':' + lastUqText.slice(0, 48) + ':' + lastUqText.slice(-48)
        : '';
      if (lastUqSig && lastUqSig !== prevLastUqSig) return 'SUBMITTED';
      const ed =
        document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
        document.querySelector('rich-textarea [contenteditable="true"][aria-label*="prompt" i]') ||
        document.querySelector('textarea[aria-label*="prompt" i], textarea');
      const rem = ((ed?.value ?? ed?.innerText ?? '') + '').trim().length;
      // If we injected non-empty text and clicked Send, and the composer is now empty
      // (with no cancel modal open), Gemini Web accepted the prompt.
      if (promptNonEmpty && rem === 0) return 'SUBMITTED';
      const stopVisible = [...document.querySelectorAll('button')].some((b) => {
        const aria = (b.getAttribute('aria-label') || '').trim();
        const tip = (b.getAttribute('mattooltip') || b.getAttribute('title') || b.getAttribute('data-test-id') || '').trim();
        const cls = String(b.className || '');
        const txt = (b.innerText || '').trim();
        const iconText = [...b.querySelectorAll('mat-icon, span, i')]
          .map((e) => ((e.innerText || '') + ' ' + (e.getAttribute('fonticon') || '')).trim())
          .join(' ');
        const matches =
          /stop(?:\\s+response|\\s+generating)?/i.test(aria) ||
          /stop/i.test(tip) ||
          /stop/i.test(cls) ||
          /^stop$/i.test(txt) ||
          /^stop$/i.test(iconText);
        return matches && isVisible(b);
      });
      // Only treat Stop as submitted when composer is cleared (not when unsubmitted text sits in composer).
      if (stopVisible && (!promptNonEmpty || rem === 0)) return 'SUBMITTED';
      if (${retryClick ? "true" : "false"} && rem > 0) {
        const curSend = [...document.querySelectorAll('button')].find((b) => {
          const a = (b.getAttribute('aria-label') || '').toLowerCase();
          return /send message|send|submit/i.test(a) && isVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
        });
        if (curSend) {
          const wrapper = curSend.closest('gem-icon-button');
          if (wrapper && wrapper instanceof HTMLElement) wrapper.click();
          else curSend.click();
        }
        if (ed) {
          ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        }
      }
      return 'PENDING';
    })()`;

    let activeMeta = meta;
    let submitted = false;
    let verifyDeadline = Date.now() + 18_000;
    let retried = false;
    let postSendModalRecoveries = 0;
    while (Date.now() < verifyDeadline) {
      if (opts?.signal?.aborted) throw new Error("Turn cancelled");
      await sleepAbortable(150, opts?.signal);
      const shouldRetry = !retried && Date.now() > verifyDeadline - 5_000;
      if (shouldRetry) retried = true;
      const vRes = await this.client
        .evalInTab<string | boolean>(tabId, verifyExpr(shouldRetry, activeMeta), {
          timeoutMs: 6000,
          retryOnTimeout: false,
        })
        .catch(() => "PENDING");
      if (vRes === true || vRes === "SUBMITTED") {
        submitted = true;
        break;
      }
      if (vRes === "MODAL_SEEN" && postSendModalRecoveries < 4) {
        postSendModalRecoveries += 1;
        logStderr(
          "driver",
          `Post-submit verification saw 'Cancel response generation?' modal (attempt ${postSendModalRecoveries}); waiting for idle and re-submitting`,
        );
        await this.ensureIdleBeforeSubmit(tabId, opts?.signal);
        activeMeta = await this.client.evalInTab<typeof meta>(tabId, prepExpr, {
          timeoutMs: 12_000,
          retryOnTimeout: false,
        });
        if (promptNonEmpty && activeMeta?.editorLen === 0) {
          await this.injectEditorText(tabId, prompt).catch(() => false);
        }
        await this.client
          .evalInTab(tabId, sendStepExpr(false), { timeoutMs: 8000, retryOnTimeout: false })
          .catch(() => ({ state: "ERR" }));
        retried = false;
        verifyDeadline = Date.now() + 18_000;
      }
    }
    if (!submitted) {
      // One-shot recovery ONLY when composer still actually holds unsubmitted text;
      // never re-inject into an already-cleared composer.
      logStderr("driver", "Post-submit verification failed; retrying Send once");
      await this.client
        .evalInTab(
          tabId,
          `(() => {
            const btn = [...document.querySelectorAll('button')].find((b) => {
              const a = (b.getAttribute('aria-label') || '').toLowerCase();
              const r = b.getBoundingClientRect();
              return /send message|send|submit/i.test(a) && r.width > 0 && r.height > 0 && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
            });
            if (btn) { const w = btn.closest('gem-icon-button'); if (w instanceof HTMLElement) w.click(); else btn.click(); return true; }
            return false;
          })()`,
          { timeoutMs: 6000, retryOnTimeout: false },
        )
        .catch(() => {});
      for (let i = 0; i < 10 && !submitted; i++) {
        await sleepAbortable(300, opts?.signal);
        const vRes = await this.client
          .evalInTab<string | boolean>(tabId, verifyExpr(false, activeMeta), {
            timeoutMs: 6000,
            retryOnTimeout: false,
          })
          .catch(() => "PENDING");
        if (vRes === true || vRes === "SUBMITTED") submitted = true;
      }
      if (!submitted) {
        throw new Error("Gemini Web did not accept the prompt (composer still contains the text).");
      }
    }
    return activeMeta;
  }

  private async readDevmodeToolCount(tabId: string): Promise<number> {
    try {
      return await this.client.evalInTab<number>(
        tabId,
        `(() => { const t = document.querySelector('[role="region"][aria-label="Developer Mode"]')?.innerText || ''; const m = /(\\d+)\\s*\\/\\s*(\\d+)\\s*tools/i.exec(t); return m ? Number(m[1]) : 0; })()`,
        { timeoutMs: 8000 },
      );
    } catch {
      return 0;
    }
  }

  private async syncSchemasIfNeeded(tabId: string, expectedToolCount: number): Promise<void> {
    let current = await this.readDevmodeToolCount(tabId);
    if (current >= expectedToolCount) {
      logStderr("driver", `Schema sync check (expected=${expectedToolCount}): UP_TO_DATE:${current}`);
      return;
    }
    const clickExpr = `(async () => {
      const schemaTab = [...document.querySelectorAll('[role="tab"]')].find((t) => /tool schemas/i.test(t.innerText || ''));
      if (schemaTab && schemaTab.getAttribute('aria-selected') !== 'true') {
        schemaTab.click();
        await new Promise((r) => setTimeout(r, 150));
      }
      const syncBtn = [...document.querySelectorAll('button')].find((b) => /sync schema/i.test(b.innerText || ''));
      if (syncBtn && !syncBtn.disabled) {
        syncBtn.click();
        return 'CLICKED';
      }
      return 'NO_SYNC_BTN';
    })()`;
    try {
      const clicked = await this.client.evalInTab<string>(tabId, clickExpr, { timeoutMs: 8000, awaitPromise: true });
      if (clicked !== "CLICKED") {
        logStderr("driver", `Schema sync check (expected=${expectedToolCount}): ${clicked}:${current}`);
        return;
      }
      // Poll from Node instead of blocking the page for a fixed 2.5s.
      const deadline = Date.now() + 6000;
      let after = current;
      while (Date.now() < deadline) {
        await Bun.sleep(250);
        after = await this.readDevmodeToolCount(tabId);
        if (after >= expectedToolCount || after > current) break;
      }
      logStderr("driver", `Schema sync check (expected=${expectedToolCount}): SYNCED_FROM:${current}->${after}`);
    } catch (err) {
      logStderr("driver", `Schema sync warning: ${String(err)}`);
    }
  }

  private async reloadAndAwaitEditor(tabId: string, signal?: AbortSignal): Promise<void> {
    await this.client
      .evalInTab(tabId, `(() => { window.location.reload(); return true; })()`, {
        timeoutMs: 6000,
        retryOnTimeout: false,
      })
      .catch(() => {});
    await sleepAbortable(1000, signal);
    const remountDeadline = Date.now() + 12_000;
    while (Date.now() < remountDeadline && !signal?.aborted) {
      const hasEditor = await this.client
        .evalInTab<boolean>(
          tabId,
          `Boolean(document.querySelector('rich-textarea .ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], textarea'))`,
          { timeoutMs: 5000, retryOnTimeout: false },
        )
        .catch(() => false);
      if (hasEditor) return;
      await sleepAbortable(200, signal);
    }
  }

  private async clickStop(tabId: string, opts?: { untilIdleMs?: number; allowReload?: boolean }): Promise<boolean> {
    const deadline = Date.now() + Math.max(500, opts?.untilIdleMs ?? 10_000);
    const allowReload = opts?.allowReload ?? true;
    let clicked = false;
    let sawBusy = false;
    let stopFirstAttemptAt = 0;
    let reloaded = false;
    const stepExpr = `(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane')];
      for (const d of dialogs) {
        const txt = (d.innerText || '').trim();
        if (!/cancel response generation|wait until the response is cancelled/i.test(txt)) continue;
        const yesBtn = [...d.querySelectorAll('button')].find((b) =>
          /^yes,?\\s*cancel$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()) ||
          /^yes$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()),
        );
        if (yesBtn && !yesBtn.disabled && yesBtn.getAttribute('aria-disabled') !== 'true') {
          yesBtn.click();
          return 'MODAL_CONFIRMED';
        }
        return 'MODAL_OPEN';
      }
      const isVisible = (b) => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const stopBtns = [...document.querySelectorAll('button')].filter((b) => {
        const aria = (b.getAttribute('aria-label') || '').trim();
        const tip = (b.getAttribute('mattooltip') || b.getAttribute('title') || b.getAttribute('data-test-id') || '').trim();
        const cls = String(b.className || '');
        const txt = (b.innerText || '').trim();
        const iconText = [...b.querySelectorAll('mat-icon, span, i')]
          .map((e) => ((e.innerText || '') + ' ' + (e.getAttribute('fonticon') || '')).trim())
          .join(' ');
        const matches =
          /stop(?:\\s+response|\\s+generating)?/i.test(aria) ||
          /stop/i.test(tip) ||
          /stop/i.test(cls) ||
          /^stop$/i.test(txt) ||
          /^stop$/i.test(iconText);
        return matches && isVisible(b);
      });
      if (stopBtns.length > 0) {
        const enabledStop = stopBtns.find((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true');
        if (enabledStop) {
          enabledStop.click();
          return 'STOP_CLICKED';
        }
        return 'STOP_DISABLED';
      }
      const lastModelResp = [...document.querySelectorAll('model-response, [data-message-author-role="model"]')].at(-1) || null;
      const lastHasActions = Boolean(
        lastModelResp && lastModelResp.querySelector('message-actions, [data-test-id="message-actions"], button[aria-label*="Good response" i], button[aria-label*="Copy" i]'),
      );
      const busySel = '.loading-indicator, mat-progress-bar[mode="indeterminate"], mat-progress-spinner, mat-spinner, [role="progressbar"], [aria-busy="true"], bard-avatar.thinking, .thinking-indicator';
      const busy = Boolean(
        !lastHasActions &&
        lastModelResp &&
        [...lastModelResp.querySelectorAll(busySel)].some((el) => isVisible(el)),
      );
      return busy ? 'BUSY' : 'IDLE';
    })()`;
    while (Date.now() < deadline) {
      const res = await this.client
        .evalInTab<string>(tabId, stepExpr, { timeoutMs: 5000, retryOnTimeout: false })
        .catch(() => "IDLE");
      if (!res || res === "IDLE" || res === "ERR") return true;
      if (stopFirstAttemptAt === 0) stopFirstAttemptAt = Date.now();
      if (res === "MODAL_CONFIRMED") {
        if (!clicked) logStderr("driver", "Auto-confirmed Gemini 'Cancel response generation?' modal");
        clicked = true;
        sawBusy = true;
      } else if (res === "STOP_CLICKED") {
        clicked = true;
        sawBusy = true;
      } else {
        sawBusy = true;
      }
      // Gemini Web's client-side cancel state machine can deadlock on "Thinking it through..."
      // / "Cancel response generation?" even after the server has already cancelled.
      // Reloading the tab immediately clears the stuck UI and restores an idle composer.
      if (allowReload && !reloaded && Date.now() - stopFirstAttemptAt >= 3_500) {
        reloaded = true;
        logStderr(
          "driver",
          `Gemini Stop/cancel UI stuck (${res}) for >=3.5s; reloading tab to clear deadlocked state`,
        );
        await this.reloadAndAwaitEditor(tabId);
        stopFirstAttemptAt = Date.now();
        continue;
      }
      await Bun.sleep(220);
    }
    return clicked || !sawBusy;
  }

  private async streamResponse(params: {
    tabId: string;
    prevCount: number;
    prevUserQueryCount?: number;
    prevLastUserQuerySig?: string;
    prevLastTextLen?: number;
    prevLastSig?: string;
    expectedBadge: ModelSpec["observedBadge"];
    interactionMode: InteractionMode;
    hasInFlightTools?: () => boolean;
    getLastToolFinishedAt?: () => number;
    onChunk: (delta: string) => void;
    onThought?: (delta: string) => void;
    signal: AbortSignal;
  }): Promise<{ text: string; check: PageTurnCheck; cancelled: boolean; hasArtifacts: boolean; stalledNoFreshNode?: boolean }> {
    let emittedText = "";
    let emittedThoughtText = "";
    const emittedThoughtLines = new Set<string>();
    let lastText = "";
    let lastThoughtText = "";
    let stableTicks = 0;
    let observedBadge: string | null = null;
    let hasArtifacts = false;
    let consecutiveEvalErrors = 0;
    let mdHelperInjected = false;
    let recoveredStaleNode = false;
    let seenGenerating = false;
    let lastGenerating = false;
    const turnStartedAt = Date.now();

    // No activity-based or absolute turn timeout: a Gemini task may legitimately run for
    // hours or days. Completion is detected purely from DOM signals (stop button gone,
    // composer ready, message actions mounted), never wall-clock quiet time.
    while (true) {
      if (params.signal.aborted) {
        await this.clickStop(params.tabId);
        return {
          text: lastText,
          check: classifyDomState("", observedBadge, params.expectedBadge, {
            interactionMode: params.interactionMode,
          }),
          cancelled: true,
          hasArtifacts,
        };
      }
      // Adaptive abortable polling: 700ms while local MCP tools/subagents are executing,
      // fast 180ms confirmation right after generation finishes with text, 180ms while streaming,
      // and 450-800ms while idle.
      const toolExecutingNow = Boolean(params.hasInFlightTools?.());
      const postGenConfirm = !toolExecutingNow && !lastGenerating && lastText.length > 0;
      const pollMs = toolExecutingNow
        ? 700
        : postGenConfirm
          ? 180
          : 450;
      await sleepAbortable(pollMs, params.signal);
      if (params.signal.aborted) {
        await this.clickStop(params.tabId);
        return {
          text: lastText,
          check: classifyDomState("", observedBadge, params.expectedBadge, {
            interactionMode: params.interactionMode,
          }),
          cancelled: true,
          hasArtifacts,
        };
      }
      let snap: {
        needMd?: boolean;
        unchanged?: boolean;
        count: number;
        freshCount: number;
        text: string;
        thoughtText: string;
        generating: boolean;
        hasCompletedActions: boolean;
        hasArtifacts: boolean;
        userQueryCount: number;
        latestUqSig?: string;
        lastAllTextLen: number;
        lastAllSig: string;
        lastAllAfterLatestUq?: boolean;
        alertText: string;
        badge: string;
        modalOpen?: boolean;
        pageBusy?: boolean;
        sendReady?: boolean;
      };
      try {
        const preamble = mdHelperInjected
          ? `if (typeof window.__gwaToMd !== 'function') return { needMd: true, count: 0, freshCount: 0, text: '', thoughtText: '', generating: false, hasCompletedActions: false, hasArtifacts: false, userQueryCount: 0, lastAllTextLen: 0, lastAllSig: '', alertText: '', badge: '' };`
          : `if (typeof window.__gwaToMd !== 'function') { ${HTML_TO_MARKDOWN_JS}; window.__gwaToMd = __geminiNodeToMd; }`;
        snap = await this.client.evalInTab(
          params.tabId,
          `(() => {
          ${preamble}
          const uqNodes = [...document.querySelectorAll('user-query, [data-message-author-role="user"]')];
          const userQueryCount = uqNodes.length;
          const latestUq = uqNodes.length ? uqNodes[uqNodes.length - 1] : null;
          const latestUqText = latestUq ? (latestUq.innerText || '').trim() : '';
          const latestUqSig = latestUqText.length > 0
            ? latestUqText.length + ':' + latestUqText.slice(0, 48) + ':' + latestUqText.slice(-48)
            : '';
          const isAfterLatestUq = (el) =>
            !latestUq || Boolean(latestUq.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
          const nodes = [...document.querySelectorAll('model-response, [data-message-author-role="model"]')];
          // Root-cause fix: Angular can re-render an earlier turn's <model-response> and wipe
          // data-gwa-stale="1". A genuine reply for the current turn ALWAYS follows the latest
          // <user-query> in document order, so never treat a node preceding latestUq as fresh.
          const freshNodes = nodes.filter((n) => !n.hasAttribute('data-gwa-stale') && isAfterLatestUq(n));
          const last = freshNodes.length ? freshNodes[freshNodes.length - 1] : null;
          const lastAll = nodes.length ? nodes[nodes.length - 1] : null;
          const lastAllAfterLatestUq = Boolean(lastAll && isAfterLatestUq(lastAll));
          const lastAllText = lastAll ? (lastAll.innerText || '').trim() : '';
          const lastAllTextLen = lastAllText.length;
          const lastAllSig = lastAllTextLen > 0
            ? lastAllTextLen + ':' + lastAllText.slice(0, 48) + ':' + lastAllText.slice(-48)
            : '';
          const mc = last ? last.querySelector('message-content') : null;
          const thoughtEl = last ? last.querySelector(
            'model-thoughts, .thoughts-container, [data-test-id="model-thoughts"], .thinking-content, .thinking-container, .model-thoughts, [class*="thoughts-"], [class*="thinking-content"]'
          ) : null;
          let stepRowEls = last ? [...last.querySelectorAll(
            'spark-thinking-steps .step-row, .spark-thinking-container .step-row, .steps-list .step-row, .thinking-steps .step-row, [data-test-id*="step"] .step-row, .step-row'
          )] : [];
          if (stepRowEls.length === 0 && last) {
            stepRowEls = [...last.querySelectorAll('spark-thinking-steps [class*="step"], [class*="thinking-steps"] li, [class*="step-list"] li')]
              .filter((el) => el.querySelectorAll('*').length <= 4);
          }
          const stepLines = [];
          for (const row of stepRowEls) {
            const raw = ((row.querySelector('.step-text')?.innerText || row.innerText || '')).replace(/\\s+/g, ' ').trim();
            if (!raw) continue;
            if (/^(?:geminiacp|geminiwebacp|stopped|complete|completed|done|finished|show thinking|hide thinking|finished thinking|thinking(?: it through)?\\.{0,3})$/i.test(raw)) continue;
            if (stepLines[stepLines.length - 1] !== raw) stepLines.push(raw);
          }
          const thoughtRaw = thoughtEl ? (thoughtEl.innerText || '') : '';
          let modalOpen = false;
          let modalConfirmed = false;
          for (const d of document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane')) {
            const txt = (d.innerText || '').trim();
            if (!/cancel response generation|wait until the response is cancelled/i.test(txt)) continue;
            modalOpen = true;
            const yesBtn = [...d.querySelectorAll('button')].find((b) =>
              /^yes,?\\s*cancel$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()) ||
              /^yes$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()),
            );
            if (yesBtn && !yesBtn.disabled && yesBtn.getAttribute('aria-disabled') !== 'true') {
              yesBtn.click();
              modalConfirmed = true;
            }
            break;
          }
          const stopBtn = [...document.querySelectorAll('button')].find((b) => {
            const aria = (b.getAttribute('aria-label') || '').trim();
            const tooltip = (b.getAttribute('mattooltip') || b.getAttribute('title') || b.getAttribute('data-test-id') || '').trim();
            const cls = String(b.className || '');
            const txt = (b.innerText || '').trim();
            const iconText = [...b.querySelectorAll('mat-icon, span, i')]
              .map((e) => ((e.innerText || '') + ' ' + (e.getAttribute('fonticon') || '')).trim())
              .join(' ');
            const matches =
              /stop(?:\\s+response|\\s+generating)?/i.test(aria) ||
              /stop/i.test(tooltip) ||
              /stop/i.test(cls) ||
              /^stop$/i.test(txt) ||
              /^stop$/i.test(iconText);
            if (!matches) return false;
            const r = b.getBoundingClientRect();
            const cs = getComputedStyle(b);
            return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
          });
          const isVisible = (el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
          };
          const busySel = '.loading-indicator, mat-progress-bar[mode="indeterminate"], mat-progress-spinner, mat-spinner, [role="progressbar"], [aria-busy="true"], bard-avatar.thinking, .thinking-indicator';
          const hasCompletedActions = Boolean(last && last.querySelector('message-actions, [data-test-id="message-actions"], button[aria-label*="Good response" i], button[aria-label*="Copy" i]'));
          // Scope busy checks to VISIBLE indicators inside the active model-response only.
          // Never let hidden/offscreen/DevMode-sidebar aria-busy or stale spinners keep a
          // completed response stuck forever once message-actions are mounted and Stop is gone.
          const lastVisibleBusy = Boolean(
            last && !hasCompletedActions && [...last.querySelectorAll(busySel)].some((el) => isVisible(el)),
          );
          const pageBusy = Boolean(
            !hasCompletedActions &&
            (lastVisibleBusy ||
              (!last && [...document.querySelectorAll('.response-container-content ' + busySel)].some((el) => isVisible(el)))),
          );
          const thinkingBusy = lastVisibleBusy || pageBusy;
          const statusHeaderText = (!hasCompletedActions && last)
            ? [...last.children]
                .filter((el) => !el.matches('message-content') && !el.querySelector('message-content'))
                .map((el) => (el.innerText || '').trim())
                .join(' ')
                .slice(0, 280)
            : '';
          const thinkingLabelActive = Boolean(
            !hasCompletedActions && statusHeaderText && /thinking it through|searching the web|running tool|working on|analy[sz]ing|planning/i.test(statusHeaderText),
          );
          const hasComposer = Boolean(document.querySelector(
            'rich-textarea .ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"][aria-label*="prompt" i], textarea[aria-label*="prompt" i], textarea'
          ));
          const hasSendButton = [...document.querySelectorAll('button')].some((b) => {
            const a = (b.getAttribute('aria-label') || '').toLowerCase();
            const r = b.getBoundingClientRect();
            const cs = getComputedStyle(b);
            return /send message|send|submit/i.test(a) && r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
          });
          // Gemini disables Send when the composer is empty, so presence (not enabled state)
          // plus absence of Stop/modal/spinner is the true idle signal.
          const sendReady = !stopBtn && !modalOpen && !modalConfirmed && (hasComposer || hasSendButton);
          const generating = Boolean(stopBtn || thinkingBusy || thinkingLabelActive || modalOpen || modalConfirmed);
          const hasArtifacts = Boolean(last && last.querySelector('code-immersive-panel, [data-test-id="canvas-content"], img[src^="http"], img[src^="blob:"], video[src], video source[src], audio[src], audio source[src]'));
          const inConversation = (el) => Boolean(el.closest('model-response, user-query, message-content, conversations-list, .conversation-container'));
          const alertEls = [...document.querySelectorAll('[role="alert"], [role="alertdialog"], .error-banner, snack-bar-container, mat-snack-bar-container, .snack-bar-container, [class*="error-banner" i], [data-test-id*="error" i]')].filter((el) => !inConversation(el));
          const alertText = alertEls.map((e) => (e.innerText || '').trim()).filter(Boolean).join('\\n');
          const badgeEl = document.querySelector('button[aria-label^="Open mode picker" i], [data-test-id="model-selector"], button[aria-label*="model" i], .model-picker-label');
          const badge = badgeEl ? (badgeEl.innerText || '') : '';
          const thoughtSig = thoughtRaw ? thoughtRaw.length + ':' + thoughtRaw.slice(0, 32) + ':' + thoughtRaw.slice(-32) : '';
          const snapKey = last
            ? [nodes.length, freshNodes.length, lastAllSig, mc ? mc.innerHTML.length : (last.innerHTML || '').length, mc ? mc.childElementCount : last.childElementCount, thoughtSig, stepLines.length, stepLines.length ? stepLines[stepLines.length - 1] : ''].join(':')
            : '';
          if (last && snapKey && window.__gwaSnapKey === snapKey) {
            return {
              unchanged: true,
              count: nodes.length,
              freshCount: freshNodes.length,
              text: '',
              thoughtText: '',
              generating,
              hasCompletedActions,
              hasArtifacts,
              userQueryCount,
              latestUqSig,
              lastAllTextLen,
              lastAllSig,
              lastAllAfterLatestUq,
              alertText,
              badge,
              modalOpen,
              pageBusy,
              sendReady,
            };
          }
          window.__gwaSnapKey = snapKey;
          const rawText = mc ? window.__gwaToMd(mc) : (last ? window.__gwaToMd(last) : '');
          const baseThought = thoughtRaw.replace(/^show thinking\\s*/i, '').trim();
          const stepsThought = stepLines.join('\\n');
          const thoughtText = baseThought && stepsThought
            ? (baseThought.includes(stepsThought) ? baseThought : baseThought + '\\n' + stepsThought)
            : (stepsThought || baseThought);
          return {
            count: nodes.length,
            freshCount: freshNodes.length,
            text: rawText.trim(),
            thoughtText,
            generating,
            hasCompletedActions,
            hasArtifacts,
            userQueryCount,
            latestUqSig,
            lastAllTextLen,
            lastAllSig,
            lastAllAfterLatestUq,
            alertText,
            badge,
            modalOpen,
            pageBusy,
            sendReady,
          };
        })()`,
        );
        if (snap.needMd) {
          mdHelperInjected = false;
          continue;
        }
        mdHelperInjected = true;
        consecutiveEvalErrors = 0;
      } catch (err) {
        consecutiveEvalErrors += 1;
        if (consecutiveEvalErrors === 1 || consecutiveEvalErrors % 10 === 0) {
          logStderr("driver", `Transient stream eval error #${consecutiveEvalErrors}: ${String(err)}`);
        }
        await sleepAbortable(600, params.signal);
        continue;
      }

      if (snap.unchanged) {
        snap.text = lastText;
        snap.thoughtText = lastThoughtText;
      } else {
        lastThoughtText = snap.thoughtText;
      }
      lastGenerating = snap.generating;
      if (snap.generating) seenGenerating = true;
      if (snap.modalOpen) {
        logStderr("driver", "Observed and dismissed 'Cancel response generation?' modal while streaming");
      }
      if (snap.hasArtifacts) hasArtifacts = true;
      if (snap.badge) observedBadge = snap.badge;

      const lastToolDone = params.getLastToolFinishedAt?.() ?? 0;
      const toolsRanThisTurn = lastToolDone >= turnStartedAt || Boolean(params.hasInFlightTools?.());
      const inPostToolGrace = lastToolDone > 0 && Date.now() - lastToolDone < 4500;
      const toolsActive = Boolean(params.hasInFlightTools?.()) || inPostToolGrace;

      // Root-cause fix for virtualized DevMode DOM & Angular stale-attribute wipe:
      // 1) Any unstamped <model-response> AFTER the latest <user-query> is genuinely fresh
      //    even if Angular virtualized old nodes off the top (`snap.count <= params.prevCount`),
      //    EXCEPT if its signature is still identical to `params.prevLastSig` (which means
      //    Angular wiped `data-gwa-stale` on the previous turn's response before the new
      //    <user-query> mounted).
      // 2) If Angular recycled the tail <model-response> node in-place (preserving data-gwa-stale="1"),
      //    recover it ONLY if it follows the latest <user-query> and its signature mutated.
      const isIdenticalPrevReply =
        emittedText.length === 0 &&
        Boolean(params.prevLastSig) &&
        snap.lastAllSig === params.prevLastSig &&
        snap.count <= params.prevCount;
      // On multi-turn chats, also wait until the new <user-query> has mounted (count grew
      // or tail user-query signature changed) before trusting any existing-count <model-response>,
      // so an Angular re-render that both wipes data-gwa-stale AND mutates the previous reply
      // slightly before the new <user-query> appears can never leak the old reply.
      const awaitingNewUserQuery =
        emittedText.length === 0 &&
        (params.prevUserQueryCount ?? 0) > 0 &&
        snap.count <= params.prevCount &&
        snap.userQueryCount <= (params.prevUserQueryCount ?? 0) &&
        Boolean(params.prevLastUserQuerySig) &&
        snap.latestUqSig === params.prevLastUserQuerySig;
      let freshResponse = snap.freshCount > 0 && !isIdenticalPrevReply && !awaitingNewUserQuery;
      const sawNewActivity =
        toolsRanThisTurn ||
        seenGenerating ||
        (typeof params.prevUserQueryCount === "number" && snap.userQueryCount > params.prevUserQueryCount);
      const tailMutated =
        Boolean(snap.lastAllSig) &&
        (params.prevLastSig !== undefined
          ? snap.lastAllSig !== params.prevLastSig
          : snap.lastAllTextLen > (params.prevLastTextLen ?? 0) + 20);
      if (
        !freshResponse &&
        !recoveredStaleNode &&
        snap.freshCount === 0 &&
        snap.count > 0 &&
        snap.lastAllAfterLatestUq !== false &&
        sawNewActivity &&
        tailMutated
      ) {
        logStderr("driver", "Recovering recycled/stale tail model-response node whose content mutated after submit");
        await this.client
          .evalInTab(
            params.tabId,
            `(() => {
              const uqs = [...document.querySelectorAll('user-query, [data-message-author-role="user"]')];
              const latestUq = uqs.length ? uqs[uqs.length - 1] : null;
              const nodes = [...document.querySelectorAll('model-response, [data-message-author-role="model"]')];
              const last = nodes[nodes.length - 1];
              const afterUq = !latestUq || (last && Boolean(latestUq.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING));
              if (last && afterUq) { last.removeAttribute('data-gwa-stale'); window.__gwaSnapKey = ''; }
            })()`,
            { timeoutMs: 5000 },
          )
          .catch(() => {});
        recoveredStaleNode = true;
        continue;
      }

      const alertCheck = classifyDomState(snap.alertText, observedBadge, params.expectedBadge, {
        responseText: freshResponse ? snap.text : "",
        interactionMode: params.interactionMode,
      });
      if (alertCheck.rateLimited || alertCheck.sandboxFull || alertCheck.mcpTransportError) {
        return { text: freshResponse ? snap.text : lastText, check: alertCheck, cancelled: false, hasArtifacts };
      }

      if (freshResponse) {
        let progressed = false;
        // Never emit agent_thought_chunk after agent_message_chunk has already started
        // streaming: ACP clients (including T3 Code) split the assistant message into a
        // collapsed prior bubble + truncated trailing bubble whenever a reasoning chunk
        // arrives mid-message (e.g. Gemini Task Mode's late "Complete" step row).
        if (emittedText.length === 0 && snap.thoughtText.length > 0 && snap.thoughtText !== emittedThoughtText) {
          if (snap.thoughtText.startsWith(emittedThoughtText) && snap.thoughtText.length > emittedThoughtText.length) {
            const delta = snap.thoughtText.slice(emittedThoughtText.length);
            params.onThought?.(delta);
            emittedThoughtText = snap.thoughtText;
            for (const line of delta.split(/\r?\n/)) {
              const t = line.trim();
              if (t) emittedThoughtLines.add(t);
            }
            progressed = true;
          } else {
            // Non-prefix update (e.g. Gemini Task Mode collapsing/rewriting earlier step rows):
            // emit any newly observed non-empty lines so every reasoning/step summary streams live.
            const newLines: string[] = [];
            for (const line of snap.thoughtText.split(/\r?\n/)) {
              const t = line.trim();
              if (!t || emittedThoughtLines.has(t)) continue;
              emittedThoughtLines.add(t);
              newLines.push(t);
            }
            if (newLines.length > 0) {
              const prefix = emittedThoughtText.length > 0 ? "\n" : "";
              const delta = prefix + newLines.join("\n");
              params.onThought?.(delta);
              emittedThoughtText = emittedThoughtText + delta;
              progressed = true;
            }
          }
        }
        const isConnectingBanner = /^connecting to\b/i.test(snap.text);
        // Always hold back the final unfinished block (mid-paragraph, mid-table, unclosed fence)
        // during streaming polls; the complete final remainder is flushed once on readyToClose.
        const safePrefix = isConnectingBanner
          ? ""
          : stableMarkdownPrefix(snap.text, true);
        if (safePrefix.length > emittedText.length && safePrefix.startsWith(emittedText)) {
          const delta = safePrefix.slice(emittedText.length);
          emittedText = safePrefix;
          progressed = true;
          params.onChunk(delta);
        }
        // A turn is complete only when Gemini Web itself is idle: no stop button, no modal,
        // no spinner/loading indicator, no in-flight MCP tools, and the composer send button
        // (or message action row) is back. Never close because of elapsed quiet time.
        const pageIdle =
          !toolsActive &&
          !isConnectingBanner &&
          !snap.generating &&
          !snap.modalOpen &&
          !snap.pageBusy &&
          (snap.sendReady || snap.hasCompletedActions);
        if (pageIdle && snap.text === lastText) {
          stableTicks += 1;
          const readyToClose = snap.hasCompletedActions ? stableTicks >= 2 : stableTicks >= 3;
          if (readyToClose) {
            const remainder = computeStreamDelta(emittedText, snap.text);
            if (remainder.length > 0) {
              params.onChunk(remainder);
            }
            return { text: snap.text, check: alertCheck, cancelled: false, hasArtifacts };
          }
        } else {
          stableTicks = 0;
          lastText = isConnectingBanner ? "" : snap.text;
        }
      }
    }
  }

  private noticeThrottle = new Map<string, number>();

  /** Emits a notice at most once per minute per session to avoid duplicate spam. */
  private notifyOnce(
    session: SessionContext,
    onNotice: (notice: string | NoticePayload) => void,
    notice: string | NoticePayload,
  ): void {
    const key =
      typeof notice === "string"
        ? `${session.sessionId}:${notice}`
        : `${session.sessionId}:${notice.severity ?? "info"}:${notice.title}:${notice.description ?? ""}`;
    const now = Date.now();
    const last = this.noticeThrottle.get(key) ?? 0;
    if (now - last < 60_000) return;
    this.noticeThrottle.set(key, now);
    if (this.noticeThrottle.size > 256) {
      for (const [k, ts] of this.noticeThrottle) {
        if (now - ts > 300_000) this.noticeThrottle.delete(k);
      }
    }
    onNotice(notice);
  }

  private static fileKey(path: string): string {
    return hashFileContent(path)?.slice(0, 24) ?? `path:${path}`;
  }

  private async composerAttachmentState(tabId: string): Promise<{ count: number; uploading: number }> {
    try {
      return await this.client.evalInTab<{ count: number; uploading: number }>(
        tabId,
        `(() => {
          const wrappers = [...document.querySelectorAll('.attachment-preview-wrapper, [data-test-id*="attachment" i], .file-preview-container, uploader-file-preview, .image-preview-container')];
          let uploading = 0;
          for (const w of wrappers) {
            if (w.querySelector('mat-spinner, mat-progress-spinner, mat-progress-bar, [role="progressbar"], [aria-busy="true"], .loading-indicator, .uploading, .spinner')) {
              uploading += 1;
            }
          }
          return { count: wrappers.length, uploading };
        })()`,
        { timeoutMs: 5000 },
      );
    } catch {
      return { count: 0, uploading: 0 };
    }
  }

  private async waitForComposerAttachments(
    tabId: string,
    minCount: number,
    timeoutMs = 12_000,
    signal?: AbortSignal,
  ): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let state = await this.composerAttachmentState(tabId);
    while ((state.count < minCount || state.uploading > 0) && Date.now() < deadline) {
      if (signal?.aborted) break;
      await sleepAbortable(200, signal);
      state = await this.composerAttachmentState(tabId);
    }
    return state.count;
  }

  async runTurn(params: {
    session: SessionContext;
    promptText: string;
    systemContext?: string;
    imagePaths?: string[];
    docPaths?: string[];
    getHandoffContext?: () => SessionHistoryMessage[];
    onChunk: (delta: string) => void;
    onThought?: (delta: string) => void;
    onNotice: (notice: string | NoticePayload) => void;
    onStateChange?: () => void;
    signal: AbortSignal;
  }): Promise<PromptTurnResult> {
    const {
      session,
      promptText,
      systemContext,
      imagePaths,
      docPaths,
      getHandoffContext,
      onChunk,
      onThought,
      onNotice,
      onStateChange,
      signal,
    } = params;
    const tried = new Set<string>();
    const preferredAccountId = session.assignedAccountId;
    let uploadedTabId: string | null = null;
    const uploadedKeys = new Set<string>();
    const uploadPathsOnce = async (
      tabId: string,
      paths: string[] | undefined,
      kind: "image" | "doc",
    ): Promise<boolean> => {
      if (!this.client.uploadFiles) return false;
      if (!paths || paths.length === 0) return false;
      if (uploadedTabId !== tabId) {
        uploadedTabId = tabId;
        uploadedKeys.clear();
      }
      const fresh: string[] = [];
      for (const p of paths) {
        const key = `${kind}:${DevmodeDriver.fileKey(p)}`;
        if (uploadedKeys.has(key)) continue;
        uploadedKeys.add(key);
        fresh.push(p);
      }
      if (fresh.length === 0) return true;
      const before = (await this.composerAttachmentState(tabId)).count;
      const ok = await this.client.uploadFiles(tabId, fresh, kind);
      logStderr("driver", `Uploaded ${fresh.length} ${kind}(s): ok=${ok}`);
      if (ok) {
        const waitMs = Math.min(45_000, 12_000 + 4_000 * fresh.length);
        await this.waitForComposerAttachments(tabId, before + fresh.length, waitMs, signal);
      }
      return ok;
    };
    const candidates = this.pool.selectCandidates(session.model, new Set(), preferredAccountId);
    if (candidates.length === 0) {
      const msg = session.model.pinnedAccountId
        ? `Pinned account '${session.model.pinnedAccountId}' is unavailable or in cooldown.`
        : `No healthy accounts available for model '${session.model.id}'.`;
      return {
        text: msg,
        accountId: session.model.pinnedAccountId ?? "none",
        accountTier: session.model.tier,
        status: "rate_limited",
        errorMessage: msg,
      };
    }

    this.pool.markSessionBusy(session.sessionId, true);
    try {
      // Consume any pending mode/fork handoff once for this turn (kept across
      // account-failover retries so every retry still receives the right handoff).
      const modeHandoff = session.consumePendingModeHandoff();
      const explicitReason = session.consumePendingHandoffReason();
      while (true) {
        const next = this.pool.selectCandidates(session.model, tried, preferredAccountId)[0];
        if (!next) {
          return {
            text: "All eligible Gemini Web accounts hit quota limits or are in cooldown.",
            accountId: [...tried].at(-1) ?? "none",
            accountTier: session.model.tier,
            status: "rate_limited",
          };
        }
        tried.add(next.id);

        const sameAccount = preferredAccountId === next.id;
        const previousAccountId = session.assignedAccountId;
        // Per-(account, mode) slot lookup:
        // - If we already have a Gemini Web conversation for (next.id, interactionMode),
        //   REUSE it for a warm server-side KV cache hit and inject ONLY the missed delta!
        // - Otherwise open a fresh Gemini chat (new chat / fork / first mode switch / failover).
        const existingSlot = session.getSlot(next.id, session.interactionMode);
        const resumeUrl =
          existingSlot?.conversationUrl ??
          (sameAccount && !modeHandoff ? session.conversationUrl : null);
        const isFirstTurn = !resumeUrl;
        const pooled = await this.pool.acquireTab(next, {
          sessionId: session.sessionId,
          conversationUrl: resumeUrl,
          forceFresh: isFirstTurn && session.hasSentFirstTurn,
        });
        session.assignedAccountId = next.id;
        session.assignedTabId = pooled.tabId;

        // ALWAYS clear any lingering cancel modal / active generation before touching mode,
        // text, or attachments (even if isFirstTurn on a reused or resumed tab).
        await this.ensureIdleBeforeSubmit(pooled.tabId, signal);

        const prevApplied = session.appliedTabState;
        const canFastReuse =
          !isFirstTurn &&
          prevApplied !== null &&
          prevApplied.tabId === pooled.tabId &&
          prevApplied.accountId === next.id &&
          prevApplied.mode === session.interactionMode &&
          prevApplied.expectedBadge === session.model.observedBadge &&
          prevApplied.thinking === session.thinkingLevel;

        const activeMention = canFastReuse
          ? prevApplied.mention
          : await this.selectAppIfNeeded(pooled.tabId);
        const observed = canFastReuse
          ? prevApplied.observedBadge
          : await this.ensureModeAndReadBadge(
              pooled.tabId,
              session.interactionMode,
              session.model.observedBadge,
              session.thinkingLevel,
            );
        const badgeVerified =
          observed !== null &&
          new RegExp(`\\b${session.model.observedBadge}\\b`, "i").test(observed);
        session.appliedTabState = badgeVerified
          ? {
              tabId: pooled.tabId,
              accountId: next.id,
              mode: session.interactionMode,
              expectedBadge: session.model.observedBadge,
              observedBadge: observed,
              thinking: session.thinkingLevel,
              mention: activeMention,
            }
          : null;

        if (isFirstTurn || !canFastReuse) {
          await this.syncSchemasIfNeeded(pooled.tabId, session.getTools().length);
          await this.waitForDevModeActive(pooled.tabId, 6000);
        }
        const effectiveSystemContext = isFirstTurn
          ? (systemContext ??
              buildTurn1ContextBlock({
                cwd: session.cwd,
                userMcpConfigs: session.getUserMcpConfigs(),
                skills: discoverSkills(session.cwd),
              }))
          : undefined;

        // Seamless context handoff:
        // 1) Resuming an existing (account, mode) slot -> inject ONLY missed delta messages
        //    since `existingSlot.lastSyncedMessageId` (e.g. chat -> task -> chat returns to
        //    the warm cached Chat conversation with only the Task turns it missed!).
        // 2) Opening a fresh Gemini chat on an existing session -> inject full history
        //    (fork, account failover, first chat <-> task switch, or session resume).
        let effectivePromptText = promptText;
        if (existingSlot && session.hasSentFirstTurn) {
          const history = getHandoffContext?.() ?? [];
          const missedDelta = history.filter((m) => (m.id ?? 0) > existingSlot.lastSyncedMessageId);
          if (missedDelta.length > 0) {
            const reason = !sameAccount ? "account_return" : "mode_return";
            const handoffBlock = buildContextHandoffBlock({
              reason,
              cwd: session.cwd,
              title: session.title,
              fromAccount: !sameAccount ? previousAccountId : null,
              toAccount: !sameAccount ? next.id : null,
              fromMode: modeHandoff?.fromMode ?? null,
              toMode: modeHandoff?.toMode ?? session.interactionMode,
              history: missedDelta,
            });
            if (handoffBlock) {
              effectivePromptText = `${handoffBlock}\n\n${promptText}`;
              logStderr(
                "driver",
                `Injected ${reason} delta handoff (${missedDelta.length} missed msg(s), ${handoffBlock.length} chars) into cached chat ${existingSlot.conversationUrl}`,
              );
            }
          }
        } else if (isFirstTurn && session.hasSentFirstTurn) {
          const history = getHandoffContext?.() ?? [];
          if (history.length > 0) {
            const reason = !sameAccount
              ? "account_failover"
              : explicitReason
                ? explicitReason
                : modeHandoff
                  ? "mode_switch"
                  : "session_resume";
            const handoffBlock = buildContextHandoffBlock({
              reason,
              cwd: session.cwd,
              title: session.title,
              fromAccount: !sameAccount ? previousAccountId : null,
              toAccount: !sameAccount ? next.id : null,
              fromMode: modeHandoff?.fromMode ?? null,
              toMode: modeHandoff?.toMode ?? session.interactionMode,
              history,
            });
            if (handoffBlock) {
              effectivePromptText = `${handoffBlock}\n\n${promptText}`;
              logStderr(
                "driver",
                `Injected ${reason} context handoff (${history.length} msg(s), ${handoffBlock.length} chars)`,
              );
            }
          }
        }

        const formatted = buildDevmodePrompt({
          promptText: effectivePromptText,
          systemContext: effectiveSystemContext,
          sessionId: session.sessionId,
          appMention: activeMention,
          interactionMode: session.interactionMode,
          thinkingLevel: session.thinkingLevel,
          isFirstTurn,
          includeTaskGuardrail: this.config.browser.task_mode_system_guardrail,
        });

        const hasAttachments =
          Boolean(this.client.uploadFiles) &&
          ((imagePaths && imagePaths.length > 0) || (docPaths && docPaths.length > 0));
        // Inject text BEFORE uploading images/docs so the prompt is immediately visible in the
        // composer while attachments finish uploading (never pasted late after images).
        if (hasAttachments) {
          await this.injectEditorText(pooled.tabId, formatted).catch(() => false);
        }

        if (this.client.uploadFiles) {
          for (const [kind, paths] of [["image", imagePaths], ["doc", docPaths]] as const) {
            if (!paths || paths.length === 0) continue;
            try {
              const ok = await uploadPathsOnce(pooled.tabId, paths, kind);
              if (!ok) {
                this.notifyOnce(session, onNotice, {
                  severity: "warning",
                  title: `${kind} upload failed`,
                  description: `Could not attach ${paths.length} ${kind}(s) — proceeding with text prompt.`,
                });
              }
            } catch (err) {
              logStderr("driver", `${kind} upload warning: ${String(err)}`);
              this.notifyOnce(session, onNotice, {
                severity: "warning",
                title: `${kind} upload failed`,
                description: `${String(err)} — proceeding with text prompt.`,
              });
            }
          }
        }
        const submitMeta = await this.submitPrompt(pooled.tabId, formatted, {
          skipHydrationWait: canFastReuse,
          skipIdleGuard: true,
          signal,
        });
        uploadedKeys.clear();
        let turnEmittedText = false;
        const emitChunk = (delta: string) => {
          if (delta.length > 0) turnEmittedText = true;
          onChunk(delta);
        };
        const emitThought = onThought
          ? (delta: string) => {
              if (turnEmittedText) return;
              onThought(delta);
            }
          : undefined;
        let streamed = await this.streamResponse({
          tabId: pooled.tabId,
          prevCount: submitMeta.prevCount,
          prevUserQueryCount: submitMeta.prevUserQueryCount,
          prevLastUserQuerySig: submitMeta.prevLastUserQuerySig,
          prevLastTextLen: submitMeta.prevLastTextLen,
          prevLastSig: submitMeta.prevLastSig,
          expectedBadge: session.model.observedBadge,
          interactionMode: session.interactionMode,
          hasInFlightTools: () => session.inFlightToolCalls > 0,
          getLastToolFinishedAt: () => session.lastToolFinishedAt,
          onChunk: emitChunk,
          onThought: emitThought,
          signal,
        });

        // Workaround for Google DevMode stripping MCP ImageContent pixels:
        // attach queued tool-returned images directly via CDP on an automatic same-turn follow-up.
        if (this.config.browser.relay_tool_images && this.client.uploadFiles) {
          let relayRounds = 0;
          while (!streamed.cancelled && !streamed.stalledNoFreshNode && relayRounds < 2) {
            const queued = session.drainToolImages();
            if (queued.length === 0) break;
            relayRounds += 1;
            const imgPaths = queued.map((q) => q.path);
            const tools = [...new Set(queued.map((q) => q.toolName))].join(", ");
            try {
              await this.ensureIdleBeforeSubmit(pooled.tabId, signal);
              const ok = await uploadPathsOnce(pooled.tabId, imgPaths, "image");
              logStderr("driver", `Relayed ${imgPaths.length} tool image(s) from [${tools}]: ok=${ok}`);
              if (!ok) break;
              await Bun.sleep(600);
              if (turnEmittedText) emitChunk("\n\n");
              const relayPrompt = `[acp_session_id=${session.sessionId}] Attached above are the ${imgPaths.length} image(s) returned by your previous tool call(s) (${tools}). Inspect the attached image(s) visually now and finish answering the user's request directly.`;
              const nextMeta = await this.submitPrompt(pooled.tabId, relayPrompt, {
                skipHydrationWait: true,
                skipIdleGuard: true,
                signal,
              });
              uploadedKeys.clear();
              streamed = await this.streamResponse({
                tabId: pooled.tabId,
                prevCount: nextMeta.prevCount,
                prevUserQueryCount: nextMeta.prevUserQueryCount,
                prevLastUserQuerySig: nextMeta.prevLastUserQuerySig,
                prevLastTextLen: nextMeta.prevLastTextLen,
                prevLastSig: nextMeta.prevLastSig,
                expectedBadge: session.model.observedBadge,
                interactionMode: session.interactionMode,
                hasInFlightTools: () => session.inFlightToolCalls > 0,
                getLastToolFinishedAt: () => session.lastToolFinishedAt,
                onChunk: emitChunk,
                onThought: emitThought,
                signal,
              });
            } finally {
              for (const p of imgPaths) {
                try {
                  unlinkSync(p);
                } catch {
                  // Ignore temp cleanup error.
                }
              }
            }
          }
        }

        if (streamed.cancelled) {
          // ALWAYS capture the Gemini conversation URL even when cancelled mid-turn so
          // the very next prompt stays in the SAME Gemini chat instead of opening a new one!
          const cancelledUrl =
            resumeUrl ?? (await this.captureConversationUrl(pooled.tabId, next.user_index).catch(() => null));
          if (cancelledUrl) {
            this.pool.updateTabConversationUrl(session.sessionId, cancelledUrl);
            logStderr("driver", `Persisted conversation URL on cancel for ${session.sessionId}: ${cancelledUrl}`);
          }
          return {
            text: streamed.text,
            observedModel: streamed.check.observedBadge ?? observed,
            accountId: next.id,
            accountTier: next.tier,
            status: "cancelled",
            conversationUrl: cancelledUrl,
            submittedToGemini: true,
          };
        }

        if (streamed.stalledNoFreshNode) {
          session.appliedTabState = null;
          return {
            text: "Gemini Web did not mount a new response within 35s (prompt may have failed to submit in the tab). Please retry.",
            observedModel: streamed.check.observedBadge ?? observed,
            accountId: next.id,
            accountTier: next.tier,
            status: "error",
            errorMessage: "No fresh model-response mounted within 35s",
          };
        }

        if (streamed.check.sandboxFull && session.interactionMode === "task") {
          this.notifyOnce(session, onNotice, {
            severity: "warning",
            title: "Task mode sandbox storage full",
            description: "Clear execution data in Gemini Settings → Task settings.",
          });
          if (this.config.browser.task_mode_fallback_to_chat && session.interactionMode === "task") {
            this.notifyOnce(session, onNotice, {
              severity: "info",
              title: "Falling back to Chat mode (gemini-neon-pool)",
            });
            tried.delete(next.id);
            session.appliedTabState = null;
            // Preserve the Task slot and switch to Chat mode (reuses existing Chat slot if one exists,
            // otherwise opens a fresh Chat with full <context_handoff>).
            session.setModel("gemini-neon-pool");
            session.setMode("chat");
            onStateChange?.();
            continue;
          }
          return {
            text: streamed.text || "Task mode sandbox storage is full.",
            observedModel: streamed.check.observedBadge ?? observed,
            accountId: next.id,
            accountTier: next.tier,
            status: "sandbox_full",
          };
        }

        if (streamed.check.mcpTransportError) {
          this.notifyOnce(session, onNotice, {
            severity: "error",
            title: "Gemini DevMode MCP transport error",
            description: "Verify cloudflared tunnel and DevMode app URL.",
          });
          return {
            text: streamed.text || "Gemini DevMode MCP transport error.",
            observedModel: streamed.check.observedBadge ?? observed,
            accountId: next.id,
            accountTier: next.tier,
            status: "error",
          };
        }

        if (streamed.check.rateLimited || streamed.check.downgraded) {
          if (!streamed.check.rateLimited && streamed.check.downgraded) {
            const recheck = await this.ensureModeAndReadBadge(
              pooled.tabId,
              session.interactionMode,
              session.model.observedBadge,
              session.thinkingLevel,
            );
            if (recheck && new RegExp(`\\b${session.model.observedBadge}\\b`, "i").test(recheck)) {
              streamed.check.observedBadge = recheck;
              streamed.check.downgraded = false;
            }
          }
        }
        if (streamed.check.rateLimited || streamed.check.downgraded) {
          const windows = await captureUsageSnapshot(
            this.client,
            pooled.tabId,
            next.id,
            "rate_limit",
            this.telemetry,
            next.user_index,
          );
          const resetIso = windows.find((w) => w.windowType === "5h")?.resetsAt ?? null;
          this.pool.markCooldown(next.id, resetIso);
          session.appliedTabState = null;
          if (!session.model.pinnedAccountId && this.pool.selectCandidates(session.model, tried).length > 0) {
            this.notifyOnce(session, onNotice, {
              severity: "warning",
              title: `Account ${next.id} hit ${streamed.check.rateLimited ? "quota limit" : "model downgrade"}`,
              description: "Rotating automatically to the next healthy Pro/Free account.",
            });
            continue;
          }
          return {
            text: streamed.text || `Account ${next.id} hit rate limit or downgraded model.`,
            observedModel: streamed.check.observedBadge ?? observed,
            accountId: next.id,
            accountTier: next.tier,
            status: streamed.check.rateLimited ? "rate_limited" : "downgraded",
          };
        }

        const capturedUrl =
          resumeUrl ?? (await this.captureConversationUrl(pooled.tabId, next.user_index));
        if (capturedUrl) {
          this.pool.updateTabConversationUrl(session.sessionId, capturedUrl);
          logStderr("driver", `Persisted conversation URL for ${session.sessionId}: ${capturedUrl}`);
        }

        const artifacts = streamed.hasArtifacts
          ? await captureArtifacts(
              this.client,
              pooled.tabId,
              session.cwd,
              this.config.browser.artifact_dir,
              session.activeTurnUuid ?? String(Date.now()),
            )
          : [];

        const capturedTitle = await this.captureConversationTitle(pooled.tabId);

        return {
          text: streamed.text,
          observedModel: streamed.check.observedBadge ?? observed,
          accountId: next.id,
          accountTier: next.tier,
          status: "ok",
          conversationUrl: capturedUrl,
          conversationTitle: capturedTitle,
          artifacts,
          submittedToGemini: true,
        };
      }
    } finally {
      this.pool.markSessionBusy(session.sessionId, false);
    }
  }

  async cancelTurn(session: SessionContext): Promise<void> {
    if (session.assignedTabId) {
      await this.clickStop(session.assignedTabId);
    }
  }

  async releaseTab(session: SessionContext): Promise<void> {
    await this.pool.releaseSessionTab(session.sessionId);
  }

  async scrapeUsage(accountId?: string): Promise<number> {
    const accounts = accountId
      ? this.pool.getAllAccounts().filter((a) => a.id === accountId)
      : this.pool.getAllAccounts();
    let captured = 0;
    for (const acc of accounts) {
      let tempTab: string | null = null;
      try {
        tempTab = await this.client.openTabInGroup(
          `https://gemini.google.com/u/${acc.user_index}/usage`,
          "Quota Check",
          acc.profile,
        );
        const windows = await captureUsageSnapshot(
          this.client,
          tempTab,
          acc.id,
          "manual",
          this.telemetry,
          acc.user_index,
        );
        const w5 = windows.find((w) => w.windowType === "5h");
        if (w5?.remainingPercent !== null && w5?.remainingPercent !== undefined && w5.remainingPercent > 5) {
          this.pool.clearCooldown(acc.id);
        }
        captured += windows.length;
      } catch (err) {
        logStderr("usage", `Live /usage check failed for ${acc.id}: ${String(err)}`);
      } finally {
        if (tempTab) await this.client.closeTab(tempTab).catch(() => {});
      }
    }
    return captured;
  }

  async onSessionClosed(session: SessionContext): Promise<void> {
    if (
      this.config.telemetry.capture_usage_on_session_end &&
      session.assignedTabId &&
      session.assignedAccountId
    ) {
      const account = this.pool.getAccountById(session.assignedAccountId);
      await captureUsageSnapshot(
        this.client,
        session.assignedTabId,
        session.assignedAccountId,
        "session_end",
        this.telemetry,
        account?.user_index ?? 0,
      );
    }
    await this.pool.releaseSessionTab(session.sessionId);
  }
}

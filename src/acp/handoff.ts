import type { InteractionMode } from "../config.ts";

export interface SessionHistoryMessage {
  id?: number;
  session_id: string;
  turn_uuid?: string | null;
  role: "user" | "assistant";
  content: string;
  tool_summary?: string | null;
  model_id?: string | null;
  account_id?: string | null;
  interaction_mode?: InteractionMode | null;
  created_at?: string;
}

export interface ParsedInboundHandoff {
  hasHandoff: boolean;
  handoffKind: string | null;
  handoffBody: string | null;
  userMessage: string;
}

const INBOUND_HANDOFF_RE =
  /^\s*Context handoff\s*\(([^)]+)\)\s*:?\s*\n([\s\S]*)\n+\s*(?:(?:Current|Latest)\s+)?User message\s*:\s*([\s\S]*)$/i;

const INBOUND_HANDOFF_ONLY_RE =
  /^\s*Context handoff\s*\(([^)]+)\)\s*:?\s*\n([\s\S]+)$/i;

const INBOUND_HANDOFF_TAG_RE =
  /^\s*<context_handoff[^>]*>([\s\S]*?)<\/context_handoff>\s*([\s\S]*)$/i;

/**
 * Strips T3 Code turn-1 instruction/context wrappers and unwraps `<user_request>`
 * so inbound handoffs wrapped inside `<t3_code_instructions>...\n<user_request>Context handoff (...)</user_request>`
 * are detected on Turn 1 as well as follow-up turns.
 */
function unwrapForHandoffDetection(rawPrompt: string): string {
  const stripped = rawPrompt
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    .replace(/<t3_context[^>]*>[\s\S]*?<\/t3_context>/gi, "")
    .replace(/<external_[a-z0-9_-]+\b[^>]*>[\s\S]*?<\/external_[a-z0-9_-]+>/gi, "")
    .replace(/<workspace_folders\b[^>]*>[\s\S]*?<\/workspace_folders>/gi, "")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
    .replace(/<pull_request_linking>[\s\S]*?<\/pull_request_linking>/gi, "")
    .trim();
  const userReqMatch =
    /^\s*<(?:user_request|user_message|latest_user_request)\b[^>]*>([\s\S]*?)<\/(?:user_request|user_message|latest_user_request)>(?:\s*(?:\[Attached [^\]]+\]\s*)*)$/i.exec(
      stripped,
    );
  return userReqMatch ? userReqMatch[1]!.trim() : stripped;
}

/**
 * Parses inbound context handoffs from T3 Code (e.g. `Context handoff (full_thread_summary): ... User message: ...`)
 * or other ACP harnesses so session titles and history extraction use the actual user request while preserving
 * the full handoff body for Gemini Web.
 */
export function parseInboundHandoff(rawPrompt: string): ParsedInboundHandoff {
  const candidate = unwrapForHandoffDetection(rawPrompt);
  const m = INBOUND_HANDOFF_RE.exec(candidate);
  if (m) {
    return {
      hasHandoff: true,
      handoffKind: m[1]!.trim(),
      handoffBody: m[2]!.trim(),
      userMessage: m[3]!.trim(),
    };
  }
  const tag = INBOUND_HANDOFF_TAG_RE.exec(candidate);
  if (tag) {
    return {
      hasHandoff: true,
      handoffKind: "context_handoff",
      handoffBody: tag[1]!.trim(),
      userMessage: tag[2]!.trim(),
    };
  }
  const only = INBOUND_HANDOFF_ONLY_RE.exec(candidate);
  if (only) {
    return {
      hasHandoff: true,
      handoffKind: only[1]!.trim(),
      handoffBody: only[2]!.trim(),
      userMessage: "",
    };
  }
  return {
    hasHandoff: false,
    handoffKind: null,
    handoffBody: null,
    userMessage: rawPrompt.trim(),
  };
}

/**
 * Strips T3 Code / ACP wrappers, attachment markers, and system blocks from a user prompt,
 * returning clean user text suitable for session title derivation or history recording.
 */
export function extractCleanUserText(rawPrompt: string): string {
  const unwrapped = parseInboundHandoff(rawPrompt).userMessage;
  let s = unwrapped
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, " ")
    .replace(/<t3_context[^>]*>[\s\S]*?<\/t3_context>/gi, " ")
    .replace(/<external_[a-z0-9_-]+\b[^>]*>[\s\S]*?<\/external_[a-z0-9_-]+>/gi, " ")
    .replace(/<workspace_folders\b[^>]*>[\s\S]*?<\/workspace_folders>/gi, " ")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, " ")
    .replace(/<pull_request_linking>[\s\S]*?<\/pull_request_linking>/gi, " ")
    .replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/gi, " ")
    // T3 Code wraps the actual human message in <user_request>...</user_request>
    // (and some harnesses use <user_message>). Keep the body, drop the tag itself.
    .replace(/<\/?(?:user_request|user_message|latest_user_request)\b[^>]*>/gi, " ")
    .replace(/\[Attached (?:image|file|video|audio) "[^"]*" is saved at:[^\]]+\]/gi, " ")
    .replace(/\[Image:[^\]]*\]/gi, " ")
    .replace(/@GeminiACP\b/gi, " ")
    .replace(/\[acp_session_id=[^\]]+\]/gi, " ")
    .replace(/SYSTEM RULE\s*\([^)]*\):[^\n]*/gi, " ");

  // Collapse whitespace
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

const LEADING_FILLER_RE =
  /^(?:(?:hey|hi|hello|yo|ok|okay|go|please|pls|plz|bro|can you|could you|would you|i want you to|i need you to)\b[\s,.:;-]*)+/i;

/**
 * Derives a crisp, readable ACP session title (<= maxLen chars) from the first user prompt.
 * Never returns raw system wrappers, `[acp_session_id=...]`, or `Context handoff (...)`.
 */
export function deriveSessionTitle(rawPrompt: string, maxLen = 60): string | null {
  let clean = extractCleanUserText(rawPrompt);
  if (!clean) return null;

  // Strip leading conversational filler only if meaningful text remains.
  const stripped = clean.replace(LEADING_FILLER_RE, "").trim();
  if (stripped.length >= 8) {
    clean = stripped;
  }

  // Prefer the first sentence/clause if it's already descriptive.
  const firstBreak = clean.search(/[.!?\n]/);
  if (firstBreak >= 14 && firstBreak <= maxLen) {
    clean = clean.slice(0, firstBreak).trim();
  }

  if (clean.length > maxLen) {
    const cut = clean.slice(0, maxLen - 1);
    const lastSpace = cut.lastIndexOf(" ");
    clean = (lastSpace >= 20 ? cut.slice(0, lastSpace) : cut).trim() + "…";
  }

  // Remove trailing punctuation clutter.
  clean = clean.replace(/[,;:\-]+$/, "").trim();
  if (!clean) return null;

  return clean[0]!.toUpperCase() + clean.slice(1);
}

/**
 * Returns true if a Gemini Web page/sidebar title is a real conversation title
 * (not a generic placeholder like "Gemini", "New chat", or "Developer Mode").
 */
export function isMeaningfulGeminiTitle(title: string | null | undefined): title is string {
  if (!title) return false;
  const t = title.replace(/\s+/g, " ").trim();
  if (t.length < 3 || t.length > 140) return false;
  if (/^(?:google\s+)?gemini(?:\s+web|\s+advanced|\s+devmode)?$/i.test(t)) return false;
  if (/^(?:new\s+chat|untitled(?:\s+chat)?|developer\s+mode|loading\.{0,3}|chat)$/i.test(t)) return false;
  if (/(?:@Gemini|\[acp_session_id=|<t3_code_instructions|<user_request|^Context handoff\b)/i.test(t)) return false;
  if (/\.{3}$|…$/.test(t)) return false;
  return true;
}

export type HandoffReason =
  | "account_failover"
  | "account_return"
  | "mode_switch"
  | "mode_return"
  | "fork"
  | "harness_return"
  | "session_resume"
  | "manual";

export interface BuildHandoffParams {
  reason: HandoffReason;
  cwd: string;
  title?: string | null;
  fromAccount?: string | null;
  toAccount?: string | null;
  fromMode?: InteractionMode | null;
  toMode?: InteractionMode | null;
  history: SessionHistoryMessage[];
  maxChars?: number;
}

const ROLLBACK_KIND_RE = /\b(?:rewind|rollback|revert|undo|truncate|branch_reset|checkpoint_summary)\b/i;

/**
 * Returns true when an inbound T3 Code / harness handoff explicitly signals a
 * rewind/rollback/revert. Reusing an older Gemini Web chat in that case would
 * leak rolled-back future turns from Gemini's server-side history, so we MUST
 * open a fresh Gemini conversation instead.
 */
export function isRollbackOrRewindHandoff(rawPrompt: string): boolean {
  const parsed = parseInboundHandoff(rawPrompt);
  if (parsed.hasHandoff && parsed.handoffKind && ROLLBACK_KIND_RE.test(parsed.handoffKind)) {
    return true;
  }
  if (
    parsed.hasHandoff &&
    parsed.handoffBody &&
    /(?:^|\n)\s*(?:rolled\s+back|rewound\s+to|reverted\s+to\s+turn)\b/i.test(parsed.handoffBody)
  ) {
    return true;
  }
  return false;
}

/**
 * Wraps an inbound cross-harness handoff when resuming an existing Gemini Web
 * conversation on the same T3 thread (e.g. `pi -> gemini-acp -> pi -> gemini-acp`),
 * telling Gemini to absorb only what happened while the user was on the other
 * harness without repeating work already in this chat.
 */
export function formatHarnessReturnPrompt(parsed: ParsedInboundHandoff): string {
  if (!parsed.hasHandoff || !parsed.handoffBody) return parsed.userMessage;
  const kindAttr = parsed.handoffKind ? ` kind="${parsed.handoffKind}"` : "";
  const body = clipMiddle(parsed.handoffBody, 8_000);
  const block = [
    `<context_handoff reason="harness_return"${kindAttr}>`,
    "The user briefly switched to another model/harness in this same T3 Code thread and has now returned to this Gemini chat.",
    "Earlier turns before the switch are already in this conversation above. Absorb any new work/decisions from the summary below without repeating already-completed work:",
    "",
    body,
    "</context_handoff>",
  ].join("\n");
  return parsed.userMessage ? `${block}\n\n${parsed.userMessage}` : block;
}

function clipMiddle(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const markerBudget = 40;
  if (maxChars <= markerBudget + 16) {
    return maxChars === 1 ? "…" : `${text.slice(0, maxChars - 1)}…`;
  }
  const available = maxChars - markerBudget;
  const head = Math.max(8, Math.floor(available * 0.65));
  const tail = Math.max(8, available - head);
  const omitted = Math.max(0, text.length - head - tail);
  const marker = `\n...[truncated ${omitted} chars]...\n`;
  const excess = head + tail + marker.length - maxChars;
  const adjHead = excess > 0 ? Math.max(4, head - Math.ceil(excess / 2)) : head;
  const adjTail = excess > 0 ? Math.max(4, tail - Math.floor(excess / 2)) : tail;
  const finalOmitted = Math.max(0, text.length - adjHead - adjTail);
  const finalMarker = `\n...[truncated ${finalOmitted} chars]...\n`;
  const result = `${text.slice(0, adjHead).trimEnd()}${finalMarker}${text.slice(-adjTail).trimStart()}`;
  return result.length <= maxChars ? result : `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Builds a bounded, high-signal `<context_handoff>` block from recorded session history
 * for seamless continuation across pool account rotations, chat <-> task mode switches,
 * or cross-harness handoffs.
 */
export function buildContextHandoffBlock(params: BuildHandoffParams): string {
  const maxChars = params.maxChars ?? 10_000;
  const history = params.history;
  if (history.length === 0) return "";

  const headerLines: string[] = [
    `<context_handoff reason="${params.reason}"${params.fromAccount ? ` from_account="${params.fromAccount}"` : ""}${params.toAccount ? ` to_account="${params.toAccount}"` : ""}${params.fromMode ? ` from_mode="${params.fromMode}"` : ""}${params.toMode ? ` to_mode="${params.toMode}"` : ""}>`,
    `Session workspace: ${params.cwd}`,
  ];
  if (params.title) headerLines.push(`Session title: ${params.title}`);
  if (params.reason === "account_failover") {
    headerLines.push(
      `This conversation rotated from account "${params.fromAccount ?? "previous"}" to "${params.toAccount ?? "current"}" due to quota/rate limits. Continue seamlessly without repeating already-completed work.`,
    );
  } else if (params.reason === "account_return") {
    headerLines.push(
      `Returning to this existing Gemini chat on account "${params.toAccount ?? "current"}" after temporary turns on "${params.fromAccount ?? "another account"}". Earlier turns are already in this chat; below is ONLY the missed delta that happened while away.`,
    );
  } else if (params.reason === "mode_switch") {
    headerLines.push(
      `This conversation switched from "${params.fromMode ?? "previous"}" mode to "${params.toMode ?? "current"}" mode. Continue seamlessly with all prior context below.`,
    );
  } else if (params.reason === "mode_return") {
    headerLines.push(
      `Returning to this existing "${params.toMode ?? "current"}" mode Gemini chat after running turns in "${params.fromMode ?? "previous"}" mode. Earlier turns are already in this chat; below is ONLY the missed delta from "${params.fromMode ?? "previous"}" mode.`,
    );
  } else if (params.reason === "fork") {
    headerLines.push(
      "This is a newly forked independent conversation branched from an existing thread. Continue from the prior context below without assuming access to the parent tab.",
    );
  } else if (params.reason === "harness_return") {
    headerLines.push(
      "Returning to this existing Gemini chat after turns on another model/harness in the same thread. Absorb the updates below without repeating earlier work.",
    );
  } else if (params.reason === "session_resume") {
    headerLines.push("Continuing a previously active session from recorded history.");
  }
  if (params.fromAccount && params.toAccount && params.fromAccount !== params.toAccount) {
    headerLines.push(
      `Cloud VM note: /working_dir is isolated per Google account; files from ${params.fromAccount}'s VM are not mounted here — re-fetch or use local .gemini-artifacts/.`,
    );
  }

  const footer = "</context_handoff>";
  const header = headerLines.join("\n") + "\n\nConversation history (oldest -> newest):\n";
  const budget = Math.max(200, maxChars - header.length - footer.length - 64);

  // Format each message, giving the most recent 4 messages more budget than older ones.
  const formattedEntries: string[] = [];
  const total = history.length;
  for (let i = 0; i < total; i++) {
    const msg = history[i]!;
    const fromEnd = total - 1 - i;
    const perMsgCap = Math.min(fromEnd < 4 ? 1_800 : 500, Math.max(120, budget - 64));
    const roleLabel = msg.role === "user" ? "USER" : "ASSISTANT";
    const body = clipMiddle(msg.content.trim(), perMsgCap);
    const toolsLine = msg.tool_summary ? `\n[Tools used: ${clipMiddle(msg.tool_summary, 400)}]` : "";
    formattedEntries.push(`### ${roleLabel}${msg.interaction_mode ? ` (${msg.interaction_mode})` : ""}\n${body}${toolsLine}`);
  }

  // Pack from newest backwards so the most recent turns are always preserved.
  const kept: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let i = formattedEntries.length - 1; i >= 0; i--) {
    const entry = formattedEntries[i]!;
    const cost = entry.length + 2;
    if (used + cost > budget && kept.length > 0) {
      omitted = i + 1;
      break;
    }
    kept.push(entry);
    used += cost;
  }
  kept.reverse();

  const omittedNote = omitted > 0 ? `[...${omitted} earlier message(s) omitted for brevity...]\n\n` : "";
  return `${header}${omittedNote}${kept.join("\n\n")}\n${footer}`;
}

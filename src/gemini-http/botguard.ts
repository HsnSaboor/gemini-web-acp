import { JSDOM } from "jsdom";
import { BotGuardClient, parseChallengeData } from "bgutils-js/botguard";

const BOTGUARD_REQUEST_KEY = "br1aemAN9owlYRs9NnsA";
const BOTGUARD_API_KEY = "AIzaSyBGb5fGAyC-pRcRU6MUHb__b_vKha71HRE";
const WAA_CREATE_URL = "https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa/Create";
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

let domGlobalsInstalled = false;

function installDomGlobals(): void {
  if (domGlobalsInstalled) return;
  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
    url: "https://gemini.google.com/",
    referrer: "https://gemini.google.com/",
    pretendToBeVisual: true,
    runScripts: "dangerously",
    resources: "usable",
  });
  const g = globalThis as any;
  g.window = dom.window;
  g.document = dom.window.document;
  g.location = dom.window.location;
  g.origin = dom.window.origin;
  try {
    Object.defineProperty(g, "navigator", { value: dom.window.navigator, configurable: true });
  } catch {
    // ignore
  }
  domGlobalsInstalled = true;
}

interface BotGuardChallenge {
  messageId?: string;
  interpreterHash?: string;
  globalName?: string;
  program?: string;
  interpreterJavascript?: { privateDoNotAccessOrElseSafeScriptWrappedValue?: string };
  interpreterUrl?: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string };
  clientExperimentsStateBlob?: string;
}

export interface BotGuardToken {
  response: string;
  salt: string;
}

export class BotGuardSolver {
  private clientPromise: Promise<BotGuardClient> | null = null;
  private queue: Promise<void> = Promise.resolve();

  private async fetchChallenge(): Promise<BotGuardChallenge> {
    const res = await fetch(WAA_CREATE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json+protobuf",
        "X-User-Agent": "grpc-web-javascript/0.1",
        "X-Goog-Api-Key": BOTGUARD_API_KEY,
        Origin: "https://gemini.google.com",
        Referer: "https://gemini.google.com/",
        "User-Agent": BROWSER_UA,
      },
      body: JSON.stringify([BOTGUARD_REQUEST_KEY]),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`BotGuard challenge failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const raw = await res.json();
    return parseChallengeData(raw as any) as BotGuardChallenge;
  }

  private async loadInterpreter(challenge: BotGuardChallenge): Promise<string> {
    const inline = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (inline) return inline;
    const rawUrl = challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
    if (!rawUrl) throw new Error("BotGuard challenge missing interpreter URL");
    const url = rawUrl.startsWith("http") ? rawUrl : `https:${rawUrl}`;
    const res = await fetch(url, { headers: { "User-Agent": BROWSER_UA } });
    if (!res.ok) throw new Error(`BotGuard interpreter fetch failed: HTTP ${res.status}`);
    return await res.text();
  }

  private async initClient(): Promise<BotGuardClient> {
    installDomGlobals();
    const challenge = await this.fetchChallenge();
    if (!challenge.program || !challenge.globalName) {
      throw new Error("BotGuard challenge missing program/globalName");
    }
    const js = await this.loadInterpreter(challenge);
    new Function(js)();
    const g = globalThis as any;
    const client = await BotGuardClient.create({
      globalObject: g,
      globalName: challenge.globalName,
      program: challenge.program,
    });
    return client;
  }

  private async getClient(): Promise<BotGuardClient> {
    if (!this.clientPromise) this.clientPromise = this.initClient();
    try {
      return await this.clientPromise;
    } catch (err) {
      this.clientPromise = null;
      throw err;
    }
  }

  async getToken(timeoutMs = 15000): Promise<BotGuardToken> {
    let release!: () => void;
    const previous = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const client = await this.getClient();
          const response = await (client as any).snapshot({}, timeoutMs);
          if (typeof response !== "string" || response.length < 100 || response.startsWith("FNL")) {
            throw new Error(`BotGuard returned an invalid token (${String(response).slice(0, 80)})`);
          }
          const bytes = new Uint8Array(16);
          const c = (globalThis as any).crypto;
          if (c?.getRandomValues) c.getRandomValues(bytes);
          else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
          const salt = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
          return { response, salt };
        } catch (err) {
          this.clientPromise = null;
          if (attempt === 1) throw err;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      throw new Error("BotGuard unavailable");
    } finally {
      release();
    }
  }
}

let sharedSolver: BotGuardSolver | null = null;
export function getBotGuardSolver(): BotGuardSolver {
  if (!sharedSolver) sharedSolver = new BotGuardSolver();
  return sharedSolver;
}

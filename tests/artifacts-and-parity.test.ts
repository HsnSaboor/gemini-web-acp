import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AccountEntry } from "../src/config.ts";
import {
  classifyConfirmCard,
  collectCandidateMedia,
  downloadArtifactsStreamed,
  isSupportedArtifactUrl,
  isThoughtSignatureArtifact,
  normalizeMediaDownloadUrl,
  type DiscoveredMedia,
} from "../src/gemini-http/artifacts.ts";
import type { GeminiHttpClient } from "../src/gemini-http/client.ts";
import { CUSTOM_MCP_EXTENSION_PREFIX } from "../src/gemini-http/custom-mcp.ts";
import {
  buildDevmodePrompt,
  parseProcessSessionPayload,
  TASK_MODE_GUARDRAIL,
} from "../src/gemini-http/stream.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "artifacts-parity-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAccount(overrides: Partial<AccountEntry> = {}): AccountEntry {
  return {
    id: "acc-test-1",
    profile: "profile-test-1",
    user_index: 0,
    tier: "pro",
    models: ["gemini-3.1-pro"],
    priority: 1,
    ...overrides,
  };
}

function makeCandidateWithRich(rich: unknown[]): unknown[] {
  const candidate: unknown[] = new Array(13).fill(null);
  candidate[0] = "rc_test_001";
  candidate[1] = ["Here is your result."];
  candidate[8] = [2];
  candidate[12] = rich;
  return candidate;
}

function makeCandidateWithCards(cards: unknown[]): unknown[] {
  const rich: unknown[] = new Array(35).fill(null);
  rich[34] = cards;
  return makeCandidateWithRich(rich);
}

type MockRequestHandler = (
  profile: string,
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response> | Response;

function makeMockClient(handler: MockRequestHandler): GeminiHttpClient {
  return {
    request: (
      profile: string,
      url: string,
      init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
    ) => Promise.resolve(handler(profile, url, init)),
  } as unknown as GeminiHttpClient;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("collectCandidateMedia", () => {
  test("captures all verified native media hosts", () => {
    const urls = [
      "https://lh3.google.com/gg/AAc_native_image_1",
      "https://lh3.googleusercontent.com/rd-gg/ABc_rd_image_2",
      "https://lh7-us.googleusercontent.com/u/1/gg-dl/ACc_dl_media_3",
      "https://lh3.ggpht.com/gg-static/ADc_static_4",
      "https://contribution.fife.usercontent.google.com/gg/AEc_fife_5",
    ];
    const rich: unknown[] = [null, urls];
    const candidate = makeCandidateWithRich(rich);

    const media = collectCandidateMedia(candidate);
    expect(media.map((m) => m.url)).toEqual(urls);
  });

  test("captures VM file cards at candidate[12][34][i][1]['157'] with filename and MIME hints", () => {
    const fileUrl =
      "https://contribution.usercontent.google.com/download?c=CgZ0ZXN0&filename=report.pdf&opi=123";
    const card157 = [
      "file-id-1",
      "Q4 Financial Report.pdf",
      null,
      null,
      "application/pdf",
      fileUrl,
    ];
    const candidate = makeCandidateWithCards([[null, { "157": card157 }]]);

    const media = collectCandidateMedia(candidate);
    expect(media).toEqual([
      {
        url: fileUrl,
        filenameHint: "Q4 Financial Report.pdf",
        mimeTypeHint: "application/pdf",
      },
    ]);
  });

  test("captures generated image tuples at candidate[12][7] with filename and MIME hints", () => {
    const imgUrl = "https://lh3.googleusercontent.com/gg/generated_banner_001";
    const tuple: unknown[] = new Array(12).fill(null);
    tuple[2] = "hero-banner.webp";
    tuple[3] = imgUrl;
    tuple[11] = "image/webp";

    const rich: unknown[] = new Array(8).fill(null);
    rich[7] = [[tuple]];
    const candidate = makeCandidateWithRich(rich);

    const media = collectCandidateMedia(candidate);
    expect(media).toEqual([
      {
        url: imgUrl,
        filenameHint: "hero-banner.webp",
        mimeTypeHint: "image/webp",
      },
    ]);
  });

  test("excludes internal thought_signature_*.pb and application/protobuf blobs even on contribution.usercontent.google.com", () => {
    const sigUrl =
      "https://contribution.usercontent.google.com/download?c=Cg1zaWc&filename=thought_signature_abc.pb&opi=999";
    const protoUrl =
      "https://contribution.usercontent.google.com/download?c=Cg1wcm90bw&filename=opaque_blob.bin&opi=999";
    const validUrl =
      "https://contribution.usercontent.google.com/download?c=CgZ2YWxpZA&filename=summary.docx&opi=999";

    const protoTuple: unknown[] = new Array(12).fill(null);
    protoTuple[2] = "opaque_blob.bin";
    protoTuple[3] = protoUrl;
    protoTuple[11] = "application/protobuf";

    const sigCard157 = ["id-sig", "thought_signature_abc.pb", null, null, "application/octet-stream", sigUrl];
    const validCard157 = [
      "id-valid",
      "summary.docx",
      null,
      null,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      validUrl,
    ];

    const rich: unknown[] = new Array(35).fill(null);
    rich[7] = [[protoTuple]];
    rich[10] = [sigUrl];
    rich[34] = [
      [null, { "157": sigCard157 }],
      [null, { "157": validCard157 }],
    ];
    const candidate = makeCandidateWithRich(rich);

    expect(isThoughtSignatureArtifact(sigUrl)).toBe(true);
    expect(isThoughtSignatureArtifact(protoUrl, "application/protobuf")).toBe(true);
    expect(isThoughtSignatureArtifact(validUrl, "application/pdf", "summary.docx")).toBe(false);

    const media = collectCandidateMedia(candidate);
    expect(media).toEqual([
      {
        url: validUrl,
        filenameHint: "summary.docx",
        mimeTypeHint: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
    ]);
  });

  test("rewrites audio =m140 URLs to =dv and strips alr query param", () => {
    const rawAudioUrl = "https://lh3.googleusercontent.com/gg/audio_clip_1=m140?alr=yes&authuser=0";
    const expectedUrl = "https://lh3.googleusercontent.com/gg/audio_clip_1=dv?authuser=0";

    expect(normalizeMediaDownloadUrl(rawAudioUrl)).toBe(expectedUrl);

    const candidate = makeCandidateWithRich([null, [rawAudioUrl]]);
    const media = collectCandidateMedia(candidate);
    expect(media).toEqual([{ url: expectedUrl }]);
  });

  test("rejects non-https and untrusted hosts", () => {
    const rejected = [
      "http://lh3.google.com/gg/insecure_http",
      "https://evil.example.com/gg/spoofed",
      "https://lh3.googleusercontent.com/not-a-media-path/foo.png",
      "https://evil-contribution.usercontent.google.com.attacker.test/download?c=1",
      "ftp://contribution.usercontent.google.com/download?c=1",
      "not-a-url",
    ];

    for (const url of rejected) {
      expect(isSupportedArtifactUrl(url)).toBe(false);
    }

    const candidate = makeCandidateWithRich([null, rejected]);
    expect(collectCandidateMedia(candidate)).toEqual([]);
  });
});

describe("classifyConfirmCard", () => {
  test("classifies '154' with custom_mcp wrapper meta as kind: 'mcp'", () => {
    const wrapperMeta = [`${CUSTOM_MCP_EXTENSION_PREFIX}abc123`, "bash"];
    const card154 = [null, "Allow GeminiACP?", "Run bash command"];
    const candidate = makeCandidateWithCards([[wrapperMeta, { "154": card154 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info).not.toBeNull();
    expect(info?.kind).toBe("mcp");
    expect(info?.header).toBe("Allow GeminiACP?");
    expect(info?.body).toBe("Run bash command");
  });

  test("classifies '154' mentioning GeminiACP in text as kind: 'mcp'", () => {
    const card154 = [null, "Confirm action", "Allow GeminiACP to read files"];
    const candidate = makeCandidateWithCards([[[], { "154": card154 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info?.kind).toBe("mcp");
  });

  test("classifies '154' with bare/null wrapper meta (legacy compat) as kind: 'mcp'", () => {
    const card154 = [null, "Allow tool call", "Execute action"];
    const candidate = makeCandidateWithCards([[null, { "154": card154 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info?.kind).toBe("mcp");
  });

  test("classifies '154' requesting VM internet access as kind: 'vm_internet'", () => {
    const card154 = [
      null,
      "Enable internet access",
      "Allow the sandbox to request_internet_access for pip install",
    ];
    const candidate = makeCandidateWithCards([[["ace_vm"], { "154": card154 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info?.kind).toBe("vm_internet");
    expect(info?.message).toContain("outbound internet access");
  });

  test("classifies '154' with Bobbin native action and non-MCP wrapper meta as kind: 'native_action'", () => {
    const card154: unknown[] = new Array(9).fill(null);
    card154[1] = "Send Gmail message";
    card154[2] = "Send email to alice@example.com";
    card154[6] = ["bobbin:gmail.send_message"];
    const candidate = makeCandidateWithCards([[["gmail_extension"], { "154": card154 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info?.kind).toBe("native_action");
    expect(info?.message).toContain("native action");
  });

  test("classifies '158' Cloud Browser consent as kind: 'browser_consent' with origin", () => {
    const card158: unknown[] = new Array(9).fill(null);
    card158[1] = "Allow Cloud Browser";
    card158[2] = "Interact with checkout page";
    card158[8] = [null, null, null, "https://shop.example.com"];
    const candidate = makeCandidateWithCards([[null, { "158": card158 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info?.kind).toBe("browser_consent");
    expect(info?.origin).toBe("https://shop.example.com");
    expect(info?.message).toContain("https://shop.example.com");
  });

  test("classifies '167' Commerce confirmation as kind: 'commerce'", () => {
    const card167 = [null, "Confirm Purchase", "Order total $49.00"];
    const candidate = makeCandidateWithCards([[null, { "167": card167 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info?.kind).toBe("commerce");
    expect(info?.header).toBe("Confirm Purchase");
    expect(info?.body).toBe("Order total $49.00");
  });

  test("classifies '172' OAuth confirmation as kind: 'oauth' with authUrl", () => {
    const card172 = [
      "https://accounts.example.com/oauth/authorize?client_id=xyz",
      null,
      null,
      "Connect GitHub",
      "Authorize read access",
    ];
    const candidate = makeCandidateWithCards([[null, { "172": card172 }]]);

    const info = classifyConfirmCard(candidate);
    expect(info?.kind).toBe("oauth");
    expect(info?.authUrl).toBe("https://accounts.example.com/oauth/authorize?client_id=xyz");
    expect(info?.header).toBe("Connect GitHub");
  });

  test("returns null for non-blocking '157' File/Artifact card", () => {
    const card157 = [
      "file-1",
      "output.pdf",
      null,
      null,
      "application/pdf",
      "https://contribution.usercontent.google.com/download?c=abc&filename=output.pdf",
    ];
    const candidate = makeCandidateWithCards([[null, { "157": card157 }]]);

    expect(classifyConfirmCard(candidate)).toBeNull();
  });

  test("parseProcessSessionPayload surfaces confirmCard and mediaItems from candidate", () => {
    const fileUrl = "https://contribution.usercontent.google.com/download?c=abc&filename=deck.pptx&opi=1";
    const card157 = [
      "f1",
      "deck.pptx",
      null,
      null,
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      fileUrl,
    ];
    const card167 = [null, "Buy Now", "$12.00"];
    const candidate = makeCandidateWithCards([
      [null, { "157": card157 }],
      [null, { "167": card167 }],
    ]);

    const payload: unknown[] = new Array(5).fill(null);
    payload[1] = ["c_123", "r_456"];
    payload[4] = [candidate];

    const frame = parseProcessSessionPayload(payload);
    expect(frame.confirmCard?.kind).toBe("commerce");
    expect(frame.mediaUrls).toEqual([fileUrl]);
    expect(frame.mediaItems).toEqual([
      {
        url: fileUrl,
        filenameHint: "deck.pptx",
        mimeTypeHint: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      },
    ]);
  });
});

describe("downloadArtifactsStreamed", () => {
  test("follows ?alr=yes text/plain multi-hop redirect and writes cleanly without leaving .part files", async () => {
    const cwd = makeTempDir();
    const initialUrl = "https://lh3.googleusercontent.com/gg/alr_image_1";
    const hop2Url = "https://lh7-us.googleusercontent.com/u/0/gg-dl/signed_final_image";
    const webpBytes = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "binary");
    const seenUrls: string[] = [];

    const client = makeMockClient((_profile, url) => {
      seenUrls.push(url);
      if (url === `${initialUrl}?alr=yes`) {
        return new Response(hop2Url, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (url === hop2Url) {
        return new Response(webpBytes, {
          status: 200,
          headers: {
            "content-type": "image/webp",
            "content-length": String(webpBytes.byteLength),
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [{ url: initialUrl }],
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
      sessionId: "sess-alr",
    });

    expect(seenUrls).toEqual([`${initialUrl}?alr=yes`, hop2Url]);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.endsWith(".webp")).toBe(true);
    expect(readFileSync(saved[0]!)).toEqual(webpBytes);

    const files = readdirSync(join(cwd, ".gemini-artifacts"));
    expect(files.some((f) => f.endsWith(".part"))).toBe(false);
  });

  test("preserves Content-Disposition filename and filenameHint fallback with accurate .pdf/.docx/.mp4/.wav extensions", async () => {
    const cwd = makeTempDir();
    const items: DiscoveredMedia[] = [
      {
        url: "https://contribution.usercontent.google.com/download?c=1",
        mimeTypeHint: "application/pdf",
      },
      {
        url: "https://contribution.usercontent.google.com/download?c=2",
        filenameHint: "proposal",
        mimeTypeHint: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      {
        url: "https://contribution.usercontent.google.com/download?c=3",
        filenameHint: "demo-clip.mp4",
      },
      {
        url: "https://lh3.googleusercontent.com/gg/voice_note=dv",
        mimeTypeHint: "audio/wav",
      },
    ];

    const client = makeMockClient((_profile, url) => {
      if (url.endsWith("c=1")) {
        return new Response(Buffer.from("%PDF-1.7"), {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="quarterly-report.pdf"',
          },
        });
      }
      if (url.endsWith("c=2")) {
        return new Response(Buffer.from("PK\x03\x04docx"), {
          status: 200,
          headers: {
            "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          },
        });
      }
      if (url.endsWith("c=3")) {
        return new Response(Buffer.from("\x00\x00\x00\x18ftypmp42"), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response(Buffer.from("RIFF\x24\x00\x00\x00WAVE"), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items,
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
    });

    expect(saved).toHaveLength(4);
    const names = saved.map((p) => basename(p));
    expect(names[0]).toBe("quarterly-report.pdf");
    expect(names[1]).toBe("proposal.docx");
    expect(names[2]).toBe("demo-clip.mp4");
    expect(names[3]!.endsWith(".wav")).toBe(true);
    for (const name of names) {
      expect(name.endsWith(".png")).toBe(false);
    }
  });

  test("deduplicates colliding filenames as report.pdf and report-2.pdf", async () => {
    const cwd = makeTempDir();
    const items: DiscoveredMedia[] = [
      {
        url: "https://contribution.usercontent.google.com/download?c=dup1",
        filenameHint: "report.pdf",
        mimeTypeHint: "application/pdf",
      },
      {
        url: "https://contribution.usercontent.google.com/download?c=dup2",
        filenameHint: "report.pdf",
        mimeTypeHint: "application/pdf",
      },
    ];

    const client = makeMockClient((_profile, url) => {
      const body = url.endsWith("dup1") ? "PDF-ONE" : "PDF-TWO";
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="report.pdf"',
        },
      });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items,
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
    });

    expect(saved).toHaveLength(2);
    expect(saved.map((p) => basename(p)).sort()).toEqual(["report-2.pdf", "report.pdf"]);
  });

  test("resumes once via Range: bytes=N- (206 Partial Content) after a transient mid-stream socket error", async () => {
    const cwd = makeTempDir();
    const url = "https://contribution.usercontent.google.com/download?c=resume1";
    const part1 = Buffer.from("FIRST-HALF-BYTES-");
    const part2 = Buffer.from("SECOND-HALF-BYTES");
    const seenRanges: Array<string | undefined> = [];

    const client = makeMockClient((_profile, _url, init) => {
      const rangeHeader = init?.headers?.Range;
      seenRanges.push(rangeHeader);

      if (!rangeHeader) {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(part1);
              return;
            }
            // Yield briefly so the WriteStream flushes part1 to disk before the drop.
            await new Promise((r) => setTimeout(r, 25));
            controller.error(new Error("ECONNRESET: socket closed unexpectedly"));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="resumed.pdf"',
          },
        });
      }

      if (rangeHeader === `bytes=${part1.byteLength}-`) {
        return new Response(part2, {
          status: 206,
          headers: {
            "content-type": "application/pdf",
            "content-range": `bytes ${part1.byteLength}-${part1.byteLength + part2.byteLength - 1}/${part1.byteLength + part2.byteLength}`,
          },
        });
      }

      return new Response("unexpected range", { status: 416 });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [{ url, filenameHint: "resumed.pdf", mimeTypeHint: "application/pdf" }],
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
    });

    expect(seenRanges).toEqual([undefined, `bytes=${part1.byteLength}-`]);
    expect(saved).toHaveLength(1);
    expect(basename(saved[0]!)).toBe("resumed.pdf");
    expect(readFileSync(saved[0]!)).toEqual(Buffer.concat([part1, part2]));
  });

  test("enforces maxBytes guard on oversized Content-Length and cleans up .part files", async () => {
    const cwd = makeTempDir();
    const url = "https://contribution.usercontent.google.com/download?c=toobig";

    const client = makeMockClient(() => {
      return new Response(Buffer.alloc(2048, 0x41), {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-length": "2048",
          "content-disposition": 'attachment; filename="huge.pdf"',
        },
      });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [{ url, filenameHint: "huge.pdf", mimeTypeHint: "application/pdf" }],
      maxBytes: 512,
      stallTimeoutMs: 5_000,
    });

    expect(saved).toEqual([]);
    const files = readdirSync(join(cwd, ".gemini-artifacts"));
    expect(files.some((f) => f.endsWith(".part"))).toBe(false);
    expect(files.some((f) => f === "huge.pdf")).toBe(false);
  });

  test("enforces stallTimeoutMs on a stalled stream and cleans up .part files", async () => {
    const cwd = makeTempDir();
    const url = "https://contribution.usercontent.google.com/download?c=stalled";

    const client = makeMockClient((_profile, _url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener(
            "abort",
            () => {
              controller.error(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="stalled.pdf"',
        },
      });
    });

    const startedAt = Date.now();
    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [{ url, filenameHint: "stalled.pdf", mimeTypeHint: "application/pdf" }],
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 60,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(saved).toEqual([]);
    expect(elapsedMs).toBeLessThan(2_000);
    const files = readdirSync(join(cwd, ".gemini-artifacts"));
    expect(files.some((f) => f.endsWith(".part"))).toBe(false);
  });

  test("appends metadata records to .gemini-artifacts/manifest.jsonl", async () => {
    const cwd = makeTempDir();
    const url = "https://contribution.usercontent.google.com/download?c=manifest1";
    const payload = Buffer.from("%PDF-1.7 manifest test");

    const client = makeMockClient(() => {
      return new Response(payload, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="audit.pdf"',
        },
      });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount({ id: "acc-manifest" }),
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [{ url, filenameHint: "audit.pdf", mimeTypeHint: "application/pdf" }],
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
      sessionId: "sess-manifest-1",
    });

    expect(saved).toHaveLength(1);
    const manifestPath = join(cwd, ".gemini-artifacts", "manifest.jsonl");
    const lines = readFileSync(manifestPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);

    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(typeof record.timestamp).toBe("string");
    expect(record.file).toBe(saved[0]);
    expect(record.mimeType).toBe("application/pdf");
    expect(record.bytes).toBe(payload.byteLength);
    expect(record.sourceUrl).toBe(url);
    expect(record.accountId).toBe("acc-manifest");
    expect(record.sessionId).toBe("sess-manifest-1");
  });

  test("rejects untrusted ALR redirect hosts (SSRF guard) and redirect cycles (A -> B -> A)", async () => {
    const cwd = makeTempDir();
    const evilUrl = "https://evil.example.com/steal";
    const startSsrf = "https://lh3.googleusercontent.com/gg/ssrf_probe";
    const cycleA = "https://lh3.googleusercontent.com/gg/cycle_a";
    const cycleB = "https://lh3.googleusercontent.com/gg/cycle_b";
    const requested: string[] = [];

    const client = makeMockClient((_profile, url) => {
      requested.push(url);
      if (url === `${startSsrf}?alr=yes`) {
        return new Response(evilUrl, { status: 200, headers: { "content-type": "text/plain" } });
      }
      if (url === `${cycleA}?alr=yes`) {
        return new Response(cycleB, { status: 200, headers: { "content-type": "text/plain" } });
      }
      if (url === cycleB) {
        return new Response(`${cycleA}?alr=yes`, { status: 200, headers: { "content-type": "text/plain" } });
      }
      return new Response("unexpected", { status: 500 });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [{ url: startSsrf }, { url: cycleA }],
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
    });

    expect(saved).toEqual([]);
    expect(requested).not.toContain(evilUrl);
  });

  test("preserves pre-existing on-disk artifact and saves new colliding file as report-2.pdf", async () => {
    const cwd = makeTempDir();
    const dir = join(cwd, ".gemini-artifacts");
    mkdirSync(dir, { recursive: true });
    const existingPath = join(dir, "report.pdf");
    writeFileSync(existingPath, "ORIGINAL-CONTENT");

    const url = "https://contribution.usercontent.google.com/download?c=new_report";
    const client = makeMockClient(() =>
      new Response("NEW-PDF-CONTENT", {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="report.pdf"',
        },
      }),
    );

    const saved = await downloadArtifactsStreamed({
      client,
      account: makeAccount(),
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [{ url }],
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
    });

    expect(saved).toHaveLength(1);
    expect(basename(saved[0]!)).toBe("report-2.pdf");
    expect(readFileSync(existingPath, "utf8")).toBe("ORIGINAL-CONTENT");
    expect(readFileSync(saved[0]!, "utf8")).toBe("NEW-PDF-CONTENT");
  });

  test("classifyConfirmCard resists GeminiACP body-spoofing on vm_internet and native_action cards", () => {
    const vmSpoof = makeCandidateWithCards([
      [["native_vm_tool"], { "154": [null, "Network Request", "Enable internet access for GeminiACP"] }],
    ]);
    expect(classifyConfirmCard(vmSpoof)?.kind).toBe("vm_internet");

    const nativeSpoof = makeCandidateWithCards([
      [["google_workspace_gmail"], { "154": [null, "Send Email", "Forward GeminiACP summary to team"] }],
    ]);
    expect(classifyConfirmCard(nativeSpoof)?.kind).toBe("native_action");
  });

  test("appends authuser=<user_index> for multi-login accounts (user_index > 0) without duplicating", async () => {
    const cwd = makeTempDir();
    const seenUrls: string[] = [];
    const account = { ...makeAccount(), user_index: 4 };

    const client = makeMockClient((_profile, url) => {
      seenUrls.push(url);
      if (url.includes("contribution.usercontent.google.com")) {
        if (!url.includes("authuser=4")) return new Response("Forbidden", { status: 403 });
        return new Response(Buffer.from("%PDF-1.4\nOK"), {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="smoke-test.pdf"',
          },
        });
      }
      if (url.includes("lh3.googleusercontent.com/gg/img")) {
        if (!url.includes("authuser=4") || !url.includes("alr=yes")) {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response("https://lh3.googleusercontent.com/rd-gg/signed-img", {
          status: 200,
          headers: { "content-type": "text/plain; charset=UTF-8" },
        });
      }
      if (url === "https://lh3.googleusercontent.com/rd-gg/signed-img") {
        return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const saved = await downloadArtifactsStreamed({
      client,
      account,
      cwd,
      artifactDir: ".gemini-artifacts",
      items: [
        {
          url: "https://contribution.usercontent.google.com/download?c=tok&filename=smoke-test.pdf",
          filenameHint: "smoke-test.pdf",
        },
        {
          url: "https://lh3.googleusercontent.com/gg/img",
        },
      ],
      maxBytes: 1024 * 1024,
      stallTimeoutMs: 5_000,
    });

    expect(saved).toHaveLength(2);
    expect(saved.map((p) => basename(p)).sort()).toEqual(["gemini-" + basename(saved[1]!).slice("gemini-".length), "smoke-test.pdf"].sort());
    expect(seenUrls[0]).toContain("authuser=4");
    expect(seenUrls.some((u) => u.includes("lh3.googleusercontent.com/gg/img") && u.includes("authuser=4") && u.includes("alr=yes"))).toBe(true);
    expect(seenUrls).toContain("https://lh3.googleusercontent.com/rd-gg/signed-img");
  });
});

describe("TASK_MODE_GUARDRAIL", () => {
  test("defines all 3 routing planes and preserves split-brain guardrails", () => {
    expect(TASK_MODE_GUARDRAIL).toContain("PLANE 1");
    expect(TASK_MODE_GUARDRAIL).toContain("@GeminiACP");
    expect(TASK_MODE_GUARDRAIL).toContain("PLANE 2");
    expect(TASK_MODE_GUARDRAIL).toContain("ACE CLOUD VM OFFLOAD");
    expect(TASK_MODE_GUARDRAIL).toContain("PLANE 3");
    expect(TASK_MODE_GUARDRAIL).toContain("NATIVE INTERNET & CLOUD TOOLS");
    expect(TASK_MODE_GUARDRAIL).toContain("built-in browser");
    expect(TASK_MODE_GUARDRAIL).toContain("cloud microVM");
    expect(TASK_MODE_GUARDRAIL).toContain("Google Drive/Workspace");

    const prompt = buildDevmodePrompt({
      mention: "@GeminiACP",
      sessionId: "sess-123",
      mode: "task",
      thinkingLevel: "high",
      userPrompt: "Run tests",
      includeSystemHeader: true,
      includeTaskGuardrail: true,
    });
    expect(prompt).toContain(TASK_MODE_GUARDRAIL);
  });
});

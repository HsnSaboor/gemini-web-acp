import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatArtifactsMarkdown, isInlineMediaExt } from "../src/acp/artifact-format.ts";
import { stripFileTagMarkers } from "../src/acp/markdown.ts";
import { classifyConfirmCard, collectCandidateMedia } from "../src/gemini-http/artifacts.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "wave-artifacts-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCandidateWithRich(rich: unknown[]): unknown[] {
  const candidate: unknown[] = new Array(13).fill(null);
  candidate[0] = "rc_wave1a_001";
  candidate[1] = ["Here is your output."];
  candidate[8] = [2];
  candidate[12] = rich;
  return candidate;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("cand[12]['59'] VM file parser (collectCandidateMedia)", () => {
  test("extracts url, filenameHint, and mimeTypeHint from live extension key '59' and deduplicates against sweep", () => {
    const downloadUrl =
      "https://contribution.usercontent.google.com/download?c=CgZjbGlwcw&filename=clips.jsonl.gz&opi=103135050";
    const rich: unknown[] = [
      {
        "8": [],
        "59": [
          [
            [
              "[file-tag: clips.jsonl.gz]",
              null,
              [
                null,
                9,
                "clips.jsonl.gz",
                null,
                null,
                "$AdJ2_token",
                null,
                ["", downloadUrl, ""],
                null,
                [1798492132, 417197707],
                null,
                "application/gzip",
              ],
            ],
          ],
        ],
      },
    ];

    const media = collectCandidateMedia(makeCandidateWithRich(rich));
    expect(media).toEqual([
      {
        url: downloadUrl,
        filenameHint: "clips.jsonl.gz",
        mimeTypeHint: "application/gzip",
      },
    ]);
  });

  test("extracts multiple VM files in '59' and supports dense JSPB array placement at index 58", () => {
    const url1 = "https://contribution.usercontent.google.com/download?c=CgEx&filename=demo.mp4&opi=1";
    const url2 = "https://contribution.usercontent.google.com/download?c=CgEy&filename=narration.wav&opi=1";
    const rich: unknown[] = new Array(59).fill(null);
    rich[58] = [
      [
        [
          "[file-tag: demo.mp4]",
          null,
          [null, 9, "demo.mp4", null, null, "$tok1", null, ["", url1, ""], null, [1, 2], null, "video/mp4"],
        ],
        [
          "[file-tag: narration.wav]",
          null,
          [null, 9, "narration.wav", null, null, "$tok2", null, ["", url2, ""], null, [1, 2], null, "audio/wav"],
        ],
      ],
    ];

    const media = collectCandidateMedia(makeCandidateWithRich(rich));
    expect(media).toEqual([
      { url: url1, filenameHint: "demo.mp4", mimeTypeHint: "video/mp4" },
      { url: url2, filenameHint: "narration.wav", mimeTypeHint: "audio/wav" },
    ]);
  });

  test("filters thought_signature / protobuf and untrusted URLs inside '59'", () => {
    const protoUrl =
      "https://contribution.usercontent.google.com/download?c=CgNwYg&filename=thought_signature_xyz.pb&opi=1";
    const untrustedUrl = "https://evil.example.com/download?filename=bad.zip";
    const goodUrl = "https://contribution.usercontent.google.com/download?c=CgRnb29k&filename=report.pdf&opi=1";
    const rich: unknown[] = [
      {
        "59": [
          [
            [
              "[file-tag: thought_signature_xyz.pb]",
              null,
              [null, 9, "thought_signature_xyz.pb", null, null, "$s", null, ["", protoUrl, ""], null, null, null, "application/protobuf"],
            ],
            [
              "[file-tag: bad.zip]",
              null,
              [null, 9, "bad.zip", null, null, "$b", null, ["", untrustedUrl, ""], null, null, null, "application/zip"],
            ],
            [
              "[file-tag: report.pdf]",
              null,
              [null, 9, "report.pdf", null, null, "$g", null, ["", goodUrl, ""], null, null, null, "application/pdf"],
            ],
          ],
        ],
      },
    ];

    const media = collectCandidateMedia(makeCandidateWithRich(rich));
    expect(media).toEqual([
      { url: goodUrl, filenameHint: "report.pdf", mimeTypeHint: "application/pdf" },
    ]);
  });
});

describe("stripFileTagMarkers", () => {
  test("strips standalone, bulleted, and inline [file-tag: ...] placeholders cleanly", () => {
    expect(stripFileTagMarkers("[file-tag: clips.jsonl.gz]")).toBe("");
    expect(
      stripFileTagMarkers("Here is your export.\n\n[file-tag: clips.jsonl.gz]\n\nLet me know if you need more."),
    ).toBe("Here is your export.\n\nLet me know if you need more.");
    expect(
      stripFileTagMarkers("Created files:\n- [file-tag: report.pdf]\n- [file-tag: chart.png]"),
    ).toBe("Created files:");
    expect(
      stripFileTagMarkers("Download [file-tag: report.pdf] for the full numbers."),
    ).toBe("Download for the full numbers.");
  });

  test("preserves fenced code blocks, tilde fences, unclosed fences, and inline code verbatim", () => {
    const input = [
      "Example usage:",
      "",
      "```text",
      "[file-tag: inside-backtick-fence.pdf]",
      "```",
      "",
      "~~~md",
      "[file-tag: inside-tilde-fence.csv]",
      "~~~",
      "",
      "Inline code `[file-tag: inline.txt]` stays intact.",
      "",
      "[file-tag: leaked-outside.jsonl.gz]",
      "",
      "```",
      "[file-tag: unclosed-streaming-fence.zip]",
    ].join("\n");

    const expected = [
      "Example usage:",
      "",
      "```text",
      "[file-tag: inside-backtick-fence.pdf]",
      "```",
      "",
      "~~~md",
      "[file-tag: inside-tilde-fence.csv]",
      "~~~",
      "",
      "Inline code `[file-tag: inline.txt]` stays intact.",
      "",
      "```",
      "[file-tag: unclosed-streaming-fence.zip]",
    ].join("\n");

    expect(stripFileTagMarkers(input)).toBe(expected);
  });

  test("does not break legitimate Markdown links or reference links", () => {
    const input =
      "Open [report.pdf](/abs/path/report.pdf) or [file-tag: spec.md](https://example.com/spec.md) and [file-tag: ref.md][1].";
    expect(stripFileTagMarkers(input)).toBe(input);
  });
});

describe("inline media detection & formatting (artifact-format)", () => {
  test("isInlineMediaExt matches images, video, and audio extensions and rejects docs/archives/code", () => {
    const videoExts = [".mp4", ".webm", ".mov", ".mkv", ".m4v", ".ogv", ".avi", ".m2t", ".m2ts"];
    const audioExts = [".mp3", ".wav", ".ogg", ".oga", ".flac", ".aac", ".m4a", ".opus", ".aiff", ".weba"];
    const imageExts = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"];
    const nonMediaExts = [".pdf", ".docx", ".zip", ".gz", ".jsonl.gz", ".ts", ".json", ".csv", ""];

    for (const ext of [...imageExts, ...videoExts, ...audioExts]) {
      expect(isInlineMediaExt(ext)).toBe(true);
      expect(isInlineMediaExt(`/tmp/media/file${ext.toUpperCase()}`)).toBe(true);
    }
    for (const ext of nonMediaExts) {
      expect(isInlineMediaExt(ext)).toBe(false);
    }
  });

  test("formatArtifactsMarkdown renders image, video, and audio inline with ![name](href) and other files as links", () => {
    const cwd = makeTempDir("cwd-");
    const outside = makeTempDir("outside-");
    const img = join(outside, "frame.png");
    const vid = join(outside, "demo.mp4");
    const vidMkv = join(outside, "clip.mkv");
    const aud = join(outside, "voice.wav");
    const audOpus = join(outside, "note.opus");
    const archive = join(outside, "clips.jsonl.gz");
    const doc = join(outside, "summary.pdf");
    const code = join(outside, "script.ts");

    writeFileSync(archive, Buffer.alloc(2048));
    writeFileSync(doc, Buffer.alloc(1536));
    writeFileSync(code, Buffer.alloc(512));

    const out = formatArtifactsMarkdown(cwd, [img, vid, vidMkv, aud, audOpus, archive, doc, code]);

    expect(out).toBe(
      "\n\nSaved artifacts:\n" +
        `![frame.png](${img})\n` +
        `![demo.mp4](${vid})\n` +
        `![clip.mkv](${vidMkv})\n` +
        `![voice.wav](${aud})\n` +
        `![note.opus](${audOpus})\n` +
        `- [clips.jsonl.gz](${archive}) (2 KB)\n` +
        `- [summary.pdf](${doc}) (1.5 KB)\n` +
        `- [script.ts](${code}) (512 B)\n`,
    );
  });
});

describe("classifyConfirmCard supportsTextConfirm metadata", () => {
  function makeConfirmCandidate(wrapperMeta: unknown, cardKey: string, cardPayload: unknown[]): unknown[] {
    const rich: unknown[] = new Array(35).fill(null);
    rich[34] = [[wrapperMeta, { [cardKey]: cardPayload }]];
    return makeCandidateWithRich(rich);
  }

  test("sets supportsTextConfirm=true for plain text-reply 154 mcp and vm_internet cards", () => {
    const mcpCard: unknown[] = new Array(9).fill(null);
    mcpCard[1] = "Allow GeminiACP";
    mcpCard[2] = "Run bash in local workspace";
    mcpCard[6] = [null, null, null, "Allow"];
    const mcpInfo = classifyConfirmCard(makeConfirmCandidate(["custom_mcp__app-1"], "154", mcpCard));
    expect(mcpInfo?.kind).toBe("mcp");
    expect(mcpInfo?.supportsTextConfirm).toBe(true);

    const vmCard: unknown[] = new Array(9).fill(null);
    vmCard[1] = "Allow outbound internet access";
    vmCard[2] = "Connect to the internet to fetch packages";
    vmCard[6] = [null, null, null, "Allow"];
    const vmInfo = classifyConfirmCard(makeConfirmCandidate([], "154", vmCard));
    expect(vmInfo?.kind).toBe("vm_internet");
    expect(vmInfo?.supportsTextConfirm).toBe(true);
  });

  test("sets supportsTextConfirm=false for bobbin native_action, 158 browser_consent, 167 commerce, and 172 oauth cards", () => {
    const nativeCard: unknown[] = new Array(9).fill(null);
    nativeCard[1] = "Send Gmail";
    nativeCard[2] = "Send email to team@example.com";
    nativeCard[8] = ["bobbin:gmail.send"];
    const nativeInfo = classifyConfirmCard(makeConfirmCandidate(["gmail"], "154", nativeCard));
    expect(nativeInfo?.kind).toBe("native_action");
    expect(nativeInfo?.supportsTextConfirm).toBe(false);

    const browserCard: unknown[] = new Array(9).fill(null);
    browserCard[1] = "Continue on example.com";
    browserCard[2] = "Submit checkout form";
    browserCard[8] = [null, null, null, "https://example.com"];
    const browserInfo = classifyConfirmCard(makeConfirmCandidate(null, "158", browserCard));
    expect(browserInfo?.kind).toBe("browser_consent");
    expect(browserInfo?.supportsTextConfirm).toBe(false);

    const commerceCard: unknown[] = new Array(4).fill(null);
    commerceCard[1] = "Confirm purchase";
    commerceCard[2] = "$19.99";
    const commerceInfo = classifyConfirmCard(makeConfirmCandidate(null, "167", commerceCard));
    expect(commerceInfo?.kind).toBe("commerce");
    expect(commerceInfo?.supportsTextConfirm).toBe(false);

    const oauthCard: unknown[] = new Array(5).fill(null);
    oauthCard[0] = "https://accounts.example.com/oauth";
    oauthCard[3] = "Connect GitHub";
    oauthCard[4] = "Authorize repository access";
    const oauthInfo = classifyConfirmCard(makeConfirmCandidate(null, "172", oauthCard));
    expect(oauthInfo?.kind).toBe("oauth");
    expect(oauthInfo?.supportsTextConfirm).toBe(false);
  });
});

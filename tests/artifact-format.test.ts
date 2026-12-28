import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendArtifactManifest,
  formatArtifactsMarkdown,
  formatBytes,
} from "../src/acp/artifact-format.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "artifact-format-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("formatBytes", () => {
  test("formats B, KB, MB, and GB compactly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-10)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2 MB");
    expect(formatBytes(1.25 * 1024 * 1024 * 1024)).toBe("1.3 GB");
  });
});

describe("formatArtifactsMarkdown", () => {
  test("returns empty string for empty list", () => {
    expect(formatArtifactsMarkdown("/tmp", [])).toBe("");
  });

  test("renders inline image markdown for workspace-relative .png, .webp, and .gif", () => {
    const cwd = makeTempDir();
    const png = join(cwd, "artifacts", "chart.png");
    const webp = join(cwd, "artifacts", "hero.webp");
    const gif = join(cwd, "artifacts", "anim.GIF");

    const out = formatArtifactsMarkdown(cwd, [png, webp, gif]);

    expect(out).toBe(
      "\n\nSaved artifacts:\n" +
        "![chart.png](artifacts/chart.png)\n" +
        "![hero.webp](artifacts/hero.webp)\n" +
        "![anim.GIF](artifacts/anim.GIF)\n",
    );
  });

  test("renders clickable relative markdown links with formatted sizes for non-image files", () => {
    const cwd = makeTempDir();
    const pdf = join(cwd, "report.pdf");
    const docx = join(cwd, "brief.docx");
    const mp4 = join(cwd, "clip.mp4");
    const wav = join(cwd, "voice.wav");
    const missing = join(cwd, "missing.zip");

    writeFileSync(pdf, Buffer.alloc(1536));
    writeFileSync(docx, Buffer.alloc(512));
    writeFileSync(mp4, Buffer.alloc(2 * 1024 * 1024));
    writeFileSync(wav, Buffer.alloc(1024));

    const out = formatArtifactsMarkdown(cwd, [pdf, docx, mp4, wav, missing]);

    expect(out).toBe(
      "\n\nSaved artifacts:\n" +
        "- [report.pdf](report.pdf) (1.5 KB)\n" +
        "- [brief.docx](brief.docx) (512 B)\n" +
        "- [clip.mp4](clip.mp4) (2 MB)\n" +
        "- [voice.wav](voice.wav) (1 KB)\n" +
        "- [missing.zip](missing.zip)\n",
    );
  });

  test("falls back to absolute paths for artifacts outside cwd", () => {
    const cwd = makeTempDir("cwd-");
    const outside = makeTempDir("outside-");
    const img = join(outside, "shot.png");
    const doc = join(outside, "notes.pdf");
    writeFileSync(doc, Buffer.alloc(2048));

    const out = formatArtifactsMarkdown(cwd, [img, doc]);

    expect(out).toBe(
      "\n\nSaved artifacts:\n" +
        `![shot.png](${img})\n` +
        `- [notes.pdf](${doc}) (2 KB)\n`,
    );
  });

  test("escapes Markdown metacharacters in labels and percent-encodes href delimiters", () => {
    const cwd = makeTempDir("cwd-");
    const dir = join(cwd, ".gemini-artifacts");
    mkdirSync(dir, { recursive: true });
    const img = join(dir, "shot (2) [v1].png");
    const doc = join(dir, "my [final] (1) <draft>.pdf");
    writeFileSync(img, Buffer.alloc(64));
    writeFileSync(doc, Buffer.alloc(1024));

    const out = formatArtifactsMarkdown(cwd, [img, doc]);

    expect(out).toBe(
      "\n\nSaved artifacts:\n" +
        "![shot (2) \\[v1\\].png](.gemini-artifacts/shot%20%282%29%20[v1].png)\n" +
        "- [my \\[final\\] (1) <draft>.pdf](.gemini-artifacts/my%20[final]%20%281%29%20%3Cdraft%3E.pdf) (1 KB)\n",
    );
  });
});

describe("appendArtifactManifest", () => {
  test("appends timestamped JSONL entries", () => {
    const dir = makeTempDir();

    appendArtifactManifest(dir, [
      {
        file: "artifacts/chart.png",
        mimeType: "image/png",
        bytes: 4096,
        sourceUrl: "https://example.com/chart.png",
        accountId: "acct-1",
        sessionId: "sess-1",
      },
      {
        file: "artifacts/report.pdf",
        bytes: 8192,
      },
    ]);

    const raw = readFileSync(join(dir, "manifest.jsonl"), "utf8").trim();
    const lines = raw.split("\n");
    expect(lines).toHaveLength(2);

    const first = JSON.parse(lines[0]!);
    expect(typeof first.timestamp).toBe("string");
    expect(first.file).toBe("artifacts/chart.png");
    expect(first.mimeType).toBe("image/png");
    expect(first.bytes).toBe(4096);
    expect(first.sourceUrl).toBe("https://example.com/chart.png");
    expect(first.accountId).toBe("acct-1");
    expect(first.sessionId).toBe("sess-1");

    const second = JSON.parse(lines[1]!);
    expect(typeof second.timestamp).toBe("string");
    expect(second.file).toBe("artifacts/report.pdf");
    expect(second.bytes).toBe(8192);
  });

  test("does not throw when target directory is unwritable", () => {
    const dir = makeTempDir();
    const blockingFile = join(dir, "not-a-dir");
    writeFileSync(blockingFile, "block");

    expect(() =>
      appendArtifactManifest(blockingFile, [{ file: "artifacts/a.png" }]),
    ).not.toThrow();
  });
});

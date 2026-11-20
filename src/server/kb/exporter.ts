import zlib from "node:zlib";
import type { KbArticleRecord, KbSectionRecord } from "../db/types.js";

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function renderTopicArticleMarkdown(params: {
  article: KbArticleRecord;
  sections: KbSectionRecord[];
}): string {
  const { article, sections } = params;
  const lines: string[] = [
    "---",
    `title: ${yamlString(article.title)}`,
    `slug: ${yamlString(article.slug)}`,
    `updated_at: ${yamlString(article.updatedAt)}`,
    `sections_count: ${sections.length}`,
    "---",
    "",
    `# ${article.title}`,
    "",
  ];

  if (article.overviewMarkdown.trim()) {
    lines.push("## Overview", "", article.overviewMarkdown.trim(), "");
  }

  for (const sec of sections) {
    lines.push(`## ${sec.title}`, "");
    if (sec.bodyMarkdown.trim()) {
      lines.push(sec.bodyMarkdown.trim(), "");
    }
    if (sec.pitfallsMarkdown.trim()) {
      lines.push("### Pitfalls & Edge Cases", "", sec.pitfallsMarkdown.trim(), "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

// Standard CRC-32 table for ZIP archive creation without extra dependencies
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  content: Buffer | string;
}

export function createZipBuffer(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const filename = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const compressed = zlib.deflateRawSync(raw);
    const checksum = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(filename.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, filename, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(filename.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, filename);
    offset += localHeader.length + filename.length + compressed.length;
  }

  const centralSize = centralParts.reduce((acc, p) => acc + p.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export function buildKnowledgebaseZipBuffer(
  articles: Array<{ article: KbArticleRecord; sections: KbSectionRecord[] }>
): Buffer {
  const indexLines = [
    "# Skilling Knowledgebase Export",
    "",
    `Exported ${articles.length} topic article${articles.length === 1 ? "" : "s"}:`,
    "",
    ...articles.map(
      ({ article, sections }) =>
        `- [${article.title}](./topics/${article.slug}.md) (${sections.length} sections)`
    ),
    "",
  ];

  const entries: ZipEntryInput[] = [
    { name: "INDEX.md", content: indexLines.join("\n") },
    ...articles.map((item) => ({
      name: `topics/${item.article.slug}.md`,
      content: renderTopicArticleMarkdown(item),
    })),
  ];

  return createZipBuffer(entries);
}

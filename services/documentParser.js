const fs = require("fs");
const path = require("path");
const yauzl = require("yauzl");
const { extractPdfText } = require("./documentProcessor");

const MAX_TEXT_CHARS = 120000;
const MAX_FILE_BYTES = 30 * 1024 * 1024;

function decodeXml(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function xmlToText(xml) {
  return decodeXml(
    String(xml || "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function truncateText(text, limit = MAX_TEXT_CHARS) {
  const cleaned = String(text || "").replace(/\s+\n/g, "\n").trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}\n\n[Content truncated]` : cleaned;
}

function ensureReadable(filePath) {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);

  if (!stat.isFile()) {
    throw new Error("Path is not a file");
  }

  if (stat.size > MAX_FILE_BYTES) {
    throw new Error("File is too large for on-demand reading");
  }

  return resolved;
}

function readZipEntries(filePath, predicate) {
  return new Promise((resolve, reject) => {
    const entries = {};

    yauzl.open(filePath, { lazyEntries: true }, (openErr, zipfile) => {
      if (openErr) return reject(openErr);

      zipfile.readEntry();

      zipfile.on("entry", (entry) => {
        if (!predicate(entry.fileName)) {
          zipfile.readEntry();
          return;
        }

        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return reject(streamErr);

          const chunks = [];
          stream.on("data", chunk => chunks.push(chunk));
          stream.on("end", () => {
            entries[entry.fileName] = Buffer.concat(chunks).toString("utf8");
            zipfile.readEntry();
          });
          stream.on("error", reject);
        });
      });

      zipfile.on("end", () => resolve(entries));
      zipfile.on("error", reject);
    });
  });
}

async function readDocx(filePath) {
  const entries = await readZipEntries(filePath, name => name === "word/document.xml");
  return xmlToText(entries["word/document.xml"] || "");
}

function extractSharedStrings(xml) {
  const values = [];
  const matches = String(xml || "").match(/<si[\s\S]*?<\/si>/g) || [];

  for (const item of matches) {
    const textMatches = item.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || [];
    values.push(textMatches.map(xmlToText).join(""));
  }

  return values;
}

async function readXlsx(filePath) {
  const entries = await readZipEntries(filePath, name =>
    name === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
  );
  const sharedStrings = extractSharedStrings(entries["xl/sharedStrings.xml"]);
  const parts = [];

  for (const [name, xml] of Object.entries(entries)) {
    if (!name.startsWith("xl/worksheets/")) continue;

    const cells = [];
    const cellMatches = xml.match(/<c\b[\s\S]*?<\/c>/g) || [];

    for (const cell of cellMatches) {
      const valueMatch = cell.match(/<v>([\s\S]*?)<\/v>/);
      if (!valueMatch) continue;

      const raw = xmlToText(valueMatch[1]);
      if (/\bt=["']s["']/.test(cell)) {
        cells.push(sharedStrings[Number(raw)] || raw);
      } else {
        cells.push(raw);
      }
    }

    if (cells.length) {
      parts.push(`${path.basename(name, ".xml")}: ${cells.join(" | ")}`);
    }
  }

  return parts.join("\n");
}

async function readPptx(filePath) {
  const entries = await readZipEntries(filePath, name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  return Object.entries(entries)
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([name, xml]) => `${path.basename(name, ".xml")}: ${xmlToText(xml)}`)
    .join("\n\n");
}

async function readDocument(filePath) {
  const resolved = ensureReadable(filePath);
  const extension = path.extname(resolved).slice(1).toLowerCase();

  if (extension === "pdf") {
    console.log("[FILES] Reading PDF");
    return {
      path: resolved,
      extension,
      text: truncateText(await extractPdfText(resolved)),
    };
  }

  if (extension === "txt" || extension === "md") {
    return {
      path: resolved,
      extension,
      text: truncateText(fs.readFileSync(resolved, "utf8")),
    };
  }

  if (extension === "docx") {
    return {
      path: resolved,
      extension,
      text: truncateText(await readDocx(resolved)),
    };
  }

  if (extension === "xlsx") {
    return {
      path: resolved,
      extension,
      text: truncateText(await readXlsx(resolved)),
    };
  }

  if (extension === "pptx") {
    return {
      path: resolved,
      extension,
      text: truncateText(await readPptx(resolved)),
    };
  }

  throw new Error(`Unsupported file type: ${extension}`);
}

function extractiveSummary(text, maxSentences = 6) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "No readable text was found.";

  const sentences = cleaned.match(/[^.!?]+[.!?]+|\S[\s\S]{0,180}(?=\s|$)/g) || [cleaned];
  return sentences.slice(0, maxSentences).join(" ").trim();
}

module.exports = {
  MAX_TEXT_CHARS,
  extractiveSummary,
  readDocument,
};

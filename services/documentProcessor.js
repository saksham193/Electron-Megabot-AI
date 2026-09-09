// ===================== SERVICES =====================
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const pdf = require("pdf-parse");
const { execFile } = require("child_process");
const { createWorker } = require("tesseract.js");
const { getOcrRoot } = require("./runtimePaths");

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_CHARS = 150000;
const MAX_OCR_PAGES = 25;
const OCR_TIMEOUT_MS = 90000;
const OCR_MAX_BUFFER = 1024 * 1024;
const OCR_ROOT = getOcrRoot();
const OCR_DIR_PREFIX = "ocr-";
const STALE_OCR_DIR_AGE_MS = 6 * 60 * 60 * 1000;

function makeError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sanitizeName(filePath) {
  return path.basename(String(filePath || "")) || "document.pdf";
}

function truncateText(text, reason = "text_limit") {
  const cleaned = String(text || "").trim();
  if (cleaned.length <= MAX_EXTRACTED_TEXT_CHARS) {
    return {
      text: cleaned,
      wasTruncated: false,
      truncationReason: null,
    };
  }

  return {
    text: `${cleaned.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n\n[Content truncated]`,
    wasTruncated: true,
    truncationReason: reason,
  };
}

async function validateInputPdf(pdfPath) {
  const stat = await fs.promises.stat(pdfPath);
  if (!stat.isFile()) throw makeError("FILE_NOT_REGULAR", "PDF path is not a regular file.");
  if (stat.size <= 0 || stat.size > MAX_PDF_BYTES) {
    throw makeError("FILE_TOO_LARGE", "PDF is too large to process safely.");
  }
  return stat;
}

function decodePdfEscapedText(value) {
  return String(value || "")
    .replace(/\\([nrtbf()\\])/g, (_, char) => {
      const escapes = {
        n: "\n",
        r: "\r",
        t: "\t",
        b: "\b",
        f: "\f",
        "(": "(",
        ")": ")",
        "\\": "\\"
      };
      return escapes[char] || char;
    })
    .replace(/\\([0-7]{1,3})/g, (_, octal) =>
      String.fromCharCode(parseInt(octal, 8))
    );
}

function extractLiteralPdfText(buffer) {
  const raw = buffer.toString("latin1");
  const matches = [];
  const pattern = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let match;

  while ((match = pattern.exec(raw)) !== null) {
    const text = decodePdfEscapedText(match[1]).trim();
    if (text) matches.push(text);
  }

  return matches.join("\n").trim();
}

async function createOcrRequestDir() {
  await fs.promises.mkdir(OCR_ROOT, { recursive: true, mode: 0o700 });
  const requestId = crypto.randomUUID();
  const requestDir = path.join(OCR_ROOT, `${OCR_DIR_PREFIX}${requestId}`);
  await fs.promises.mkdir(requestDir, { mode: 0o700 });
  return { requestId, requestDir };
}

async function removeDirectoryIfSafe(dirPath) {
  const parent = path.dirname(dirPath);
  if (path.resolve(parent) !== path.resolve(OCR_ROOT)) return false;
  if (!path.basename(dirPath).startsWith(OCR_DIR_PREFIX)) return false;

  await fs.promises.rm(dirPath, { recursive: true, force: true });
  return true;
}

async function cleanupStaleOcrDirs(options = {}) {
  const now = typeof options.now === "function" ? Number(options.now()) : Date.now();
  const maxAgeMs = Number(options.maxAgeMs) > 0 ? Number(options.maxAgeMs) : STALE_OCR_DIR_AGE_MS;
  let scanned = 0;
  let removed = 0;

  try {
    const entries = await fs.promises.readdir(OCR_ROOT, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(OCR_DIR_PREFIX)) continue;
      if (!/^ocr-[0-9a-f-]{36}$/i.test(entry.name)) continue;

      const child = path.join(OCR_ROOT, entry.name);
      let stat;
      try {
        stat = await fs.promises.lstat(child);
      } catch {
        continue;
      }

      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      scanned += 1;
      if (now - Number(stat.mtimeMs) > maxAgeMs) {
        await removeDirectoryIfSafe(child);
        removed += 1;
      }
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.warn("[OCR] Stale cleanup skipped", { code: err?.code || "OCR_CLEANUP_FAILED" });
    }
  }

  if (scanned || removed) {
    console.log("[OCR] Stale cleanup complete", { scanned, removed });
  }

  return { scanned, removed, root: OCR_ROOT };
}

function candidatePdfToPpmPaths() {
  const candidates = [];

  if (process.env.MEGABOT_PDFTOPPM_PATH) {
    candidates.push(process.env.MEGABOT_PDFTOPPM_PATH);
  }

  if (process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, "bin", process.platform === "win32" ? "pdftoppm.exe" : "pdftoppm")
    );
  }

  // Development builds do not have process.resourcesPath. Keep the checked-in
  // architecture and discover a project-local converter or a PATH install.
  const projectRoot = path.resolve(__dirname, "..");
  candidates.push(
    path.join(projectRoot, "ocr", process.platform === "win32" ? "pdftoppm.exe" : "pdftoppm"),
    path.join(projectRoot, "bin", process.platform === "win32" ? "pdftoppm.exe" : "pdftoppm")
  );

  if (process.env.PATH) {
    for (const directory of process.env.PATH.split(path.delimiter)) {
      if (!directory) continue;
      candidates.push(path.join(directory, process.platform === "win32" ? "pdftoppm.exe" : "pdftoppm"));
    }
  }

  return candidates;
}

function resolvePdfToPpmPath() {
  for (const candidate of candidatePdfToPpmPaths()) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {}
  }

  return null;
}

function isOcrAvailable() {
  return Boolean(resolvePdfToPpmPath());
}

function getOcrDiagnostics() {
  const converterPath = resolvePdfToPpmPath();
  return {
    available: Boolean(converterPath),
    converter: converterPath || null,
    engine: "tesseract.js",
    renderer: "pdftoppm",
    message: converterPath
      ? "Scanned PDF OCR dependencies detected."
      : "Scanned PDF OCR unavailable: pdftoppm executable was not found.",
  };
}

function convertPdfToImagesWithExecFile(pdfPath, outputPrefix, options = {}) {
  const converterPath = resolvePdfToPpmPath();
  if (!converterPath) {
    return Promise.reject(makeError("OCR_UNAVAILABLE", "OCR converter is not available."));
  }

  const args = [
    "-png",
    "-f",
    "1",
    "-l",
    String(MAX_OCR_PAGES + 1),
    pdfPath,
    outputPrefix,
  ];

  return new Promise((resolve, reject) => {
    const child = execFile(converterPath, args, {
      shell: false,
      timeout: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : OCR_TIMEOUT_MS,
      maxBuffer: OCR_MAX_BUFFER,
      windowsHide: true,
    }, (err) => {
      if (!err) return resolve();
      const code = err.killed ? "OCR_TIMEOUT" : "OCR_CONVERSION_FAILED";
      reject(makeError(code, "PDF image conversion failed."));
    });

    child.on("error", () => {
      reject(makeError("OCR_CONVERSION_FAILED", "PDF image conversion failed."));
    });

    if (options.signal) {
      options.signal.addEventListener("abort", () => {
        try {
          child.kill();
        } catch {}
        reject(makeError("OCR_CANCELLED", "OCR request was cancelled."));
      }, { once: true });
    }
  });
}

async function listOcrImages(requestDir) {
  const images = (await fs.promises.readdir(requestDir))
    .filter(file => file.toLowerCase().endsWith(".png"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (images.length > MAX_OCR_PAGES) {
    throw makeError("OCR_PAGE_LIMIT_EXCEEDED", "PDF exceeds the OCR page limit.");
  }

  return images.map(file => path.join(requestDir, file));
}

// ===================== OFFLINE OCR (Tesseract v5+) =====================
async function runOfflineOCR(pdfPath, options = {}) {
  let requestDir = null;
  let worker = null;

  const { requestId, requestDir: createdDir } = await createOcrRequestDir();
  requestDir = createdDir;
  options.onOcrDirectory?.({ requestId, requestDir });

  try {
    console.log("[OCR] Request started", {
      requestId,
      source: sanitizeName(pdfPath),
      maxPages: MAX_OCR_PAGES,
    });

    const outputPrefix = path.join(requestDir, "page");
    const convert = options.convertPdfToImages || convertPdfToImagesWithExecFile;
    await convert(pdfPath, outputPrefix, {
      timeoutMs: options.timeoutMs || OCR_TIMEOUT_MS,
      signal: options.signal,
    });

    const images = await listOcrImages(requestDir);
    const workerFactory = options.createWorker || createWorker;
    worker = await workerFactory("eng");

    let fullText = "";
    for (const imagePath of images) {
      const { data } = await worker.recognize(imagePath);
      fullText += `${data?.text || ""}\n`;
    }

    console.log("[OCR] Request completed", {
      requestId,
      pageCount: images.length,
    });

    return {
      text: fullText.trim(),
      pageCount: images.length,
      wasOcrUsed: true,
    };
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {}
    }

    if (requestDir) {
      try {
        await removeDirectoryIfSafe(requestDir);
      } catch (err) {
        console.warn("[OCR] Request cleanup failed", {
          requestId,
          code: err?.code || "OCR_CLEANUP_FAILED",
        });
      }
    }
  }
}

// ===================== PDF TEXT EXTRACTION =====================
async function extractPdfContent(pdfPath, options = {}) {
  const stat = await validateInputPdf(pdfPath);
  const buffer = await fs.promises.readFile(pdfPath);
  const source = sanitizeName(pdfPath);

  try {
    console.log("[PDF] Extraction started", { source, size: stat.size });

    const data = await pdf(buffer);
    const embeddedText = data.text || "";

    if (embeddedText.trim().length > 30) {
      const limited = truncateText(embeddedText, "embedded_text_limit");
      console.log("[PDF] Extraction completed", {
        source,
        textLength: limited.text.length,
        pageCount: data.numpages || null,
        wasOcrUsed: false,
        wasTruncated: limited.wasTruncated,
      });

      return {
        text: limited.text,
        textLength: limited.text.length,
        pageCount: data.numpages || null,
        wasOcrUsed: false,
        wasTruncated: limited.wasTruncated,
        truncationReason: limited.truncationReason,
      };
    }

    const literalText = extractLiteralPdfText(buffer);
    if (literalText.trim().length > 30) {
      const limited = truncateText(literalText, "literal_text_limit");
      return {
        text: limited.text,
        textLength: limited.text.length,
        pageCount: data.numpages || null,
        wasOcrUsed: false,
        wasTruncated: limited.wasTruncated,
        truncationReason: limited.truncationReason,
      };
    }

    const ocrResult = await runOfflineOCR(pdfPath, options);
    const limited = truncateText(ocrResult.text, "ocr_text_limit");
    return {
      text: limited.text,
      textLength: limited.text.length,
      pageCount: ocrResult.pageCount,
      wasOcrUsed: true,
      wasTruncated: limited.wasTruncated,
      truncationReason: limited.truncationReason,
    };
  } catch (err) {
    const fallbackText = extractLiteralPdfText(buffer);
    if (fallbackText) {
      const limited = truncateText(fallbackText, "literal_text_limit");
      return {
        text: limited.text,
        textLength: limited.text.length,
        pageCount: null,
        wasOcrUsed: false,
        wasTruncated: limited.wasTruncated,
        truncationReason: limited.truncationReason,
      };
    }

    if (err?.code) throw err;
    throw makeError("EXTRACTION_FAILED", "PDF extraction failed.");
  }
}

async function extractPdfText(pdfPath, options = {}) {
  try {
    const result = await extractPdfContent(pdfPath, options);
    return result.text;
  } catch (err) {
    console.error("[PDF] Extraction failed", {
      source: sanitizeName(pdfPath),
      code: err?.code || "EXTRACTION_FAILED",
    });
    return "";
  }
}

// ===================== EXPORT =====================
module.exports = {
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_OCR_PAGES,
  MAX_PDF_BYTES,
  OCR_ROOT,
  cleanupStaleOcrDirs,
  extractPdfContent,
  extractPdfText,
  isOcrAvailable,
  getOcrDiagnostics,
  resolvePdfToPpmPath,
  runOfflineOCR,
};

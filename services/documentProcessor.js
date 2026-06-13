// ===================== SERVICES =====================
const fs = require("fs");
const path = require("path");
const pdf = require("pdf-parse");
const { exec } = require("child_process");
const { createWorker } = require("tesseract.js");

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

// ===================== PDF TEXT EXTRACTION =====================
async function extractPdfText(pdfPath) {
  const buffer = fs.readFileSync(pdfPath);

  try {
    console.log("📄 Attempting normal PDF text extraction...");

    const data = await pdf(buffer);

    console.log("📄 Extracted chars:", data.text.length);

    if (data.text && data.text.trim().length > 30) {
      return data.text;
    }

    console.log("🧠 No embedded text found. Running OFFLINE OCR...");
    return await runOfflineOCR(pdfPath);
  } catch (err) {
    const fallbackText = extractLiteralPdfText(buffer);
    if (fallbackText) return fallbackText;
    console.error("PDF extraction failed:", err);
    return "";
  }
}

// ===================== OFFLINE OCR (Tesseract v5+) =====================
async function runOfflineOCR(pdfPath) {
  console.log("🧠 Running OCR (offline, Electron-safe)...");

  const outputDir = path.join(__dirname, "..", "temp_ocr");

  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // Convert PDF → PNG using Poppler
  await new Promise((resolve, reject) => {
    exec(
      `pdftoppm "${pdfPath}" "${outputDir}/page" -png`,
      err => (err ? reject(err) : resolve())
    );
  });

  // ✅ Tesseract v5+ CORRECT USAGE
  const worker = await createWorker("eng"); // ← THIS IS THE FIX

  let fullText = "";

  const images = fs
    .readdirSync(outputDir)
    .filter(f => f.endsWith(".png"));

  for (const img of images) {
    const { data } = await worker.recognize(
      path.join(outputDir, img)
    );
    fullText += data.text + "\n";
  }

  await worker.terminate();

  return fullText.trim();
}

// ===================== EXPORT =====================
module.exports = { extractPdfText };

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { searchFiles, listFolder } = require("./services/fileSearch");
const { readDocument } = require("./services/documentParser");
const fileAssistant = require("./services/fileAssistant");

const root = path.join(process.cwd(), "phase12_verify_tmp");

function ignoreBrokenPipe(stream) {
  stream.on("error", (err) => {
    if (err.code !== "EPIPE") throw err;
  });
}

ignoreBrokenPipe(process.stdout);
ignoreBrokenPipe(process.stderr);

function write(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function zipFolder(source, destination) {
  const zipDestination = `${destination}.zip`;
  fs.rmSync(zipDestination, { force: true });
  execFileSync("powershell.exe", [
    "-NoProfile",
    "-Command",
    `Compress-Archive -Path '${source}\\*' -DestinationPath '${zipDestination}' -Force`,
  ]);
  fs.renameSync(zipDestination, destination);
}

function makeDocx(destination) {
  const src = path.join(root, "docx_src");
  write(path.join(src, "[Content_Types].xml"), "<Types></Types>");
  write(path.join(src, "word", "document.xml"), "<w:document><w:body><w:p><w:r><w:t>Phase12 DOCX report deadline is March 20.</w:t></w:r></w:p></w:body></w:document>");
  zipFolder(src, destination);
}

function makeXlsx(destination) {
  const src = path.join(root, "xlsx_src");
  write(path.join(src, "[Content_Types].xml"), "<Types></Types>");
  write(path.join(src, "xl", "sharedStrings.xml"), "<sst><si><t>Python</t></si><si><t>Notes</t></si></sst>");
  write(path.join(src, "xl", "worksheets", "sheet1.xml"), "<worksheet><sheetData><row><c t=\"s\"><v>0</v></c><c t=\"s\"><v>1</v></c><c><v>42</v></c></row></sheetData></worksheet>");
  zipFolder(src, destination);
}

function makePptx(destination) {
  const src = path.join(root, "pptx_src");
  write(path.join(src, "[Content_Types].xml"), "<Types></Types>");
  write(path.join(src, "ppt", "slides", "slide1.xml"), "<p:sld><a:t>Phase12 presentation overview</a:t></p:sld>");
  zipFolder(src, destination);
}

function makePdf(destination) {
  const content = "BT /F1 24 Tf 72 720 Td (Phase12 PDF summary content about Python.) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content, "utf8")} >>\nstream\n${content}\nendstream`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];

  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += "xref\n";
  pdf += `0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  offsets.slice(1).forEach(offset => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  write(destination, pdf);
}

async function main() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });

  write(path.join(root, "phase12_resume.txt"), "Phase12 resume says JavaScript, Python, and AI assistant experience.");
  write(path.join(root, "phase12_notes.md"), "# Python Notes\nMegabot can search notes for Python.");
  makePdf(path.join(root, "phase12_report.pdf"));
  makeDocx(path.join(root, "phase12_report.docx"));
  makeXlsx(path.join(root, "phase12_sheet.xlsx"));
  makePptx(path.join(root, "phase12_deck.pptx"));

  const results = {};

  results.fileSearch = searchFiles("phase12 resume", { roots: [root] }).some(file => file.name === "phase12_resume.txt");
  results.folderSearch = listFolder(root, { extension: "pdf" }).some(file => file.name === "phase12_report.pdf");
  results.txtRead = (await readDocument(path.join(root, "phase12_resume.txt"))).text.includes("Python");
  results.mdRead = (await readDocument(path.join(root, "phase12_notes.md"))).text.includes("Megabot");
  results.pdfRead = (await readDocument(path.join(root, "phase12_report.pdf"))).text.includes("Phase12");
  results.docxRead = (await readDocument(path.join(root, "phase12_report.docx"))).text.includes("March 20");
  results.xlsxRead = (await readDocument(path.join(root, "phase12_sheet.xlsx"))).text.includes("Python");
  results.pptxRead = (await readDocument(path.join(root, "phase12_deck.pptx"))).text.includes("presentation");

  const opened = await fileAssistant.handle("Open phase12 resume", {
    openPath: async () => "",
  });
  results.openCommand = opened && opened.text.includes("Opened");

  const folderSummary = await fileAssistant.handle(`Summarize this folder "${root}"`, {
    askAI: async () => ({ text: "Folder summary from AI." }),
  });
  results.folderSummary = folderSummary && folderSummary.text.includes("Folder summary from AI");

  const qa = await fileAssistant.handle("What does phase12 resume say?", {
    askAI: async () => ({ text: "Resume mentions Python and AI assistant experience." }),
  });
  results.questionAnswering = qa && qa.text.includes("Python");

  const normalChat = await fileAssistant.handle("Hello, how are you today?");
  results.existingChat = normalChat === null;

  const mainSource = fs.readFileSync(path.join(process.cwd(), "main.js"), "utf8");
  results.existingVoiceSystem =
    mainSource.includes('ipcMain.handle("speech-start"') &&
    mainSource.includes('ipcMain.handle("speech-stop"') &&
    mainSource.includes("startSpeechRecognition") &&
    mainSource.includes("stopSpeechRecognition");
  results.wakeWord =
    mainSource.includes('ipcMain.handle("wake-word-start"') &&
    mainSource.includes('ipcMain.handle("wake-word-stop"') &&
    mainSource.includes("wakeWordService.start") &&
    mainSource.includes("wakeWordService.stop");
  results.uploadedPdfWorkflow =
    mainSource.includes('ipcMain.handle("extract-pdf"') &&
    mainSource.includes("extractPdfText(filePath)") &&
    mainSource.includes("documents.ingestPdf(filePath)");

  console.log(JSON.stringify(results, null, 2));

  const failed = Object.entries(results).filter(([, value]) => !value);
  fs.rmSync(root, { recursive: true, force: true });

  if (failed.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {}
  console.error(err);
  process.exitCode = 1;
});

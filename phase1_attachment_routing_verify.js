const assert = require("assert");
const fs = require("fs");
const path = require("path");

const fileAssistant = require("./services/fileAssistant");
const {
  buildAttachmentSystemMessage,
  getLatestUserMessage,
  getPrimaryUsableAttachment,
  hasAnyAttachment,
  hasUsableAttachment,
  isAttachmentRelativeMessage,
  isCurrentAttachmentRequest,
  normalizeQueryPayload,
} = require("./services/attachmentRouting");

function fixtureAttachment(name, text) {
  return {
    name,
    path: `C:\\megabot-test-fixtures\\${name}`,
    type: "application/pdf",
    size: text.length + 128,
    text,
    textLength: text.length,
  };
}

function payloadFor(message, attachments) {
  return normalizeQueryPayload({
    conversation: [
      { role: "system", content: "System prompt" },
      { role: "user", content: message },
    ],
    attachments,
  });
}

async function run() {
  const marine = fixtureAttachment("fixture-a.pdf", "MARINE_ONLY_TOKEN: quotations about tides and harbor logs.");
  const imaging = fixtureAttachment("fixture-b.pdf", "IMAGING_ONLY_TOKEN: digital imaging sensors and pixel sampling.");
  const agriculture = fixtureAttachment("fixture-c.pdf", "AGRICULTURE_ONLY_TOKEN: crop rotation and soil moisture.");

  const testA = payloadFor("Summarise this PDF.", [marine]);
  assert.strictEqual(getLatestUserMessage(testA.conversation), "Summarise this PDF.");
  assert.strictEqual(isCurrentAttachmentRequest(getLatestUserMessage(testA.conversation), testA.attachments), true);
  const contextA = buildAttachmentSystemMessage(getPrimaryUsableAttachment(testA.attachments)).content;
  assert(contextA.includes("fixture-a.pdf"));
  assert(contextA.includes("MARINE_ONLY_TOKEN"));
  assert(!contextA.includes("IMAGING_ONLY_TOKEN"));
  assert(!contextA.includes("AGRICULTURE_ONLY_TOKEN"));
  assert.strictEqual(
    await fileAssistant.handle("Summarise this PDF.", { isCurrentAttachmentRequest: true }),
    null
  );
  console.log("PASS Test A - Current PDF summary routes to current attachment");

  const testB = payloadFor("Summarise this PDF.", [imaging]);
  assert.strictEqual(testB.attachments.length, 1);
  assert.strictEqual(testB.attachments[0].name, "fixture-b.pdf");
  const contextB = buildAttachmentSystemMessage(getPrimaryUsableAttachment(testB.attachments)).content;
  assert(contextB.includes("fixture-b.pdf"));
  assert(contextB.includes("IMAGING_ONLY_TOKEN"));
  assert(!contextB.includes("MARINE_ONLY_TOKEN"));
  console.log("PASS Test B - Sequential replacement uses only latest attachment");

  [
    [marine, "MARINE_ONLY_TOKEN"],
    [imaging, "IMAGING_ONLY_TOKEN"],
    [agriculture, "AGRICULTURE_ONLY_TOKEN"],
  ].forEach(([attachment, expectedToken]) => {
    const payload = payloadFor("What does this PDF say?", [attachment]);
    const context = buildAttachmentSystemMessage(getPrimaryUsableAttachment(payload.attachments)).content;
    assert(context.includes(attachment.name));
    assert(context.includes(expectedToken));
  });
  console.log("PASS Test C - Three-document sequence keeps each request scoped");

  assert.strictEqual(
    isAttachmentRelativeMessage("Find annual-report.pdf in my Downloads folder"),
    false
  );
  assert.strictEqual(
    fileAssistant.isFileAssistantCommand("Find annual-report.pdf in my Downloads folder"),
    true
  );
  console.log("PASS Test D - Explicit filesystem request remains File Assistant eligible");

  assert.strictEqual(
    isAttachmentRelativeMessage("Find me a PDF about machine learning"),
    false
  );
  console.log("PASS Test E - Generic PDF request is not current-attachment intent");

  const emptyPayload = payloadFor("Summarise this PDF", [
    fixtureAttachment("empty.pdf", ""),
  ]);
  assert.strictEqual(hasAnyAttachment(emptyPayload.attachments), true);
  assert.strictEqual(hasUsableAttachment(emptyPayload.attachments), false);
  assert.strictEqual(isAttachmentRelativeMessage("Summarise this PDF"), true);
  assert.strictEqual(isCurrentAttachmentRequest("Summarise this PDF", emptyPayload.attachments), false);
  console.log("PASS Test F - Empty extraction does not become usable current attachment");

  assert.strictEqual(isAttachmentRelativeMessage("Summarise this PDF"), true);
  assert.strictEqual(isCurrentAttachmentRequest("Summarise this PDF", []), false);
  console.log("PASS Test G - No attachment is not treated as current attachment");

  assert.strictEqual(
    isAttachmentRelativeMessage("Summarise the file named quarterly-results.pdf from my Documents folder"),
    false
  );
  assert.strictEqual(
    fileAssistant.isFileAssistantCommand("Summarise the file named quarterly-results.pdf from my Documents folder"),
    true
  );
  console.log("PASS Test H - Filename-specific local request remains File Assistant eligible");

  const metadataPayload = payloadFor("Explain this file", [agriculture]);
  assert.deepStrictEqual(metadataPayload.attachments.map((attachment) => ({
    name: attachment.name,
    path: attachment.path,
    type: attachment.type,
    size: attachment.size,
    textLength: attachment.textLength,
  })), [{
    name: "fixture-c.pdf",
    path: "C:\\megabot-test-fixtures\\fixture-c.pdf",
    type: "application/pdf",
    size: agriculture.size,
    textLength: agriculture.text.length,
  }]);
  assert.strictEqual(metadataPayload.attachments[0].text, agriculture.text);
  console.log("PASS Test I - Attachment metadata and text survive normalization");

  const rendererSource = fs.readFileSync(path.join(__dirname, "ui", "renderer.js"), "utf8");
  const mainSource = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert(!rendererSource.includes("attachedDocuments.push({"));
  assert(rendererSource.includes("attachedDocuments = [{"));
  assert(!mainSource.includes("primaryAttachment.textLength,\n        text:"));
  assert(!mainSource.includes("console.log(primaryAttachment.text"));
  console.log("PASS Test J - No obvious current-attachment content logging");
}

run().catch((err) => {
  console.error("FAIL phase1_attachment_routing_verify.js");
  console.error(err);
  process.exit(1);
});

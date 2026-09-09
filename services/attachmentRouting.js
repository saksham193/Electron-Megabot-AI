const MAX_METADATA_CHARS = 500;

const ALLOWED_ROLES = new Set(["system", "user", "assistant", "tool"]);

function limitMetadata(value) {
  return String(value || "").slice(0, MAX_METADATA_CHARS);
}

function normalizeConversation(conversation) {
  if (!Array.isArray(conversation)) return [];

  return conversation
    .map((message) => {
      if (!message || typeof message !== "object") return null;

      const role = ALLOWED_ROLES.has(message.role) ? message.role : "user";
      const content = typeof message.content === "string"
        ? message.content
        : String(message.content || "");

      return { role, content };
    })
    .filter(Boolean);
}

function normalizeAttachment(attachment) {
  if (!attachment || typeof attachment !== "object") return null;

  const name = limitMetadata(attachment.name);
  const path = limitMetadata(attachment.path);
  const type = limitMetadata(attachment.type);
  const size = Number.isFinite(Number(attachment.size)) && Number(attachment.size) >= 0
    ? Number(attachment.size)
    : null;
  const text = typeof attachment.text === "string"
    ? attachment.text
    : String(attachment.text || "");

  const looksLikePdf = type.toLowerCase() === "application/pdf" || name.toLowerCase().endsWith(".pdf");
  if (!looksLikePdf) return null;

  return {
    name,
    path,
    type,
    size,
    text,
    textLength: text.length,
    pageCount: Number.isFinite(Number(attachment.pageCount)) ? Number(attachment.pageCount) : null,
    wasOcrUsed: Boolean(attachment.wasOcrUsed),
    wasTruncated: Boolean(attachment.wasTruncated),
    truncationReason: limitMetadata(attachment.truncationReason),
  };
}

function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];

  return attachments
    .map(normalizeAttachment)
    .filter(Boolean);
}

function normalizeQueryPayload(payload) {
  if (Array.isArray(payload)) {
    return {
      conversation: normalizeConversation(payload),
      attachments: [],
    };
  }

  if (!payload || typeof payload !== "object") {
    return {
      conversation: [],
      attachments: [],
    };
  }

  return {
    conversation: normalizeConversation(payload.conversation),
    attachments: normalizeAttachments(payload.attachments),
  };
}

function getLatestUserMessage(conversation) {
  if (!Array.isArray(conversation)) return "";

  for (let index = conversation.length - 1; index >= 0; index -= 1) {
    const message = conversation[index];
    if (message?.role === "user") return String(message.content || "");
  }

  const latest = conversation[conversation.length - 1];
  return latest ? String(latest.content || "") : "";
}

function hasAnyAttachment(attachments) {
  return Array.isArray(attachments) && attachments.length > 0;
}

function hasUsableAttachment(attachments) {
  return getPrimaryUsableAttachment(attachments) !== null;
}

function getPrimaryUsableAttachment(attachments) {
  if (!Array.isArray(attachments)) return null;

  return attachments.find((attachment) => String(attachment?.text || "").trim().length > 0) || null;
}

function isAttachmentRelativeMessage(message) {
  const text = String(message || "")
    .toLowerCase()
    .replace(/[^\w\s.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return false;

  return [
    /\b(this|attached|uploaded|current)\s+(pdf|document|file)\b/,
    /\bthe\s+(attached|uploaded|current)\s+(pdf|document|file)\b/,
    /\b(pdf|document|file)\s+(i\s+)?(just\s+)?(uploaded|attached)\b/,
    /\b(file|document)\s+i\s+(just\s+)?uploaded\b/,
    /\bsummari[sz]e\s+(this|the\s+attached|the\s+uploaded|the\s+current)\s+(pdf|document|file)\b/,
    /\bexplain\s+(this|the\s+attached|the\s+uploaded|the\s+current)\s+(pdf|document|file)\b/,
    /\bwhat\s+does\s+this\s+(pdf|document|file)\s+(say|contain|include)\b/,
  ].some((pattern) => pattern.test(text));
}

function isCurrentAttachmentRequest(message, attachments) {
  return hasUsableAttachment(attachments) && isAttachmentRelativeMessage(message);
}

function buildAttachmentSystemMessage(attachment) {
  if (!attachment || typeof attachment.text !== "string" || !attachment.text.trim()) {
    return null;
  }

  const filename = attachment.name || "attached document";
  const truncationNote = attachment.wasTruncated
    ? `\nThe extracted document content was truncated before reaching the AI backend. Truncation reason: ${attachment.truncationReason || "content limit"}.\n`
    : "\n";

  return {
    role: "system",
    content: `The user has attached the document "${filename}".

Use the attached document content below as the authoritative source for this request.
Do not substitute another local file or a historically indexed document.
If the requested answer is not supported by the attached document, state that clearly.
${truncationNote}
ATTACHED DOCUMENT CONTENT:
BEGIN ATTACHED DOCUMENT TEXT
${attachment.text}
END ATTACHED DOCUMENT TEXT`,
  };
}

module.exports = {
  buildAttachmentSystemMessage,
  getLatestUserMessage,
  getPrimaryUsableAttachment,
  hasAnyAttachment,
  hasUsableAttachment,
  isAttachmentRelativeMessage,
  isCurrentAttachmentRequest,
  normalizeAttachments,
  normalizeConversation,
  normalizeQueryPayload,
};

const fs = require("fs");
const path = require("path");
const {
  extensionFromText,
  listFolder,
  normalizeText,
  resolveKnownFolder,
  searchFiles,
} = require("./fileSearch");
const { extractiveSummary, readDocument } = require("./documentParser");

const MAX_FOLDER_FILES_TO_READ = 6;
const MAX_CONTEXT_CHARS = 45000;

function isFileAssistantCommand(message) {
  const text = normalizeText(message);
  if (!text) return false;

  const actionWords = /\b(find|open|list|show|read|summarize|summarise|search|overview|key points|deadlines|what)\b/;
  const fileWords = /\b(file|files|folder|pdf|pdfs|docx|word|document|documents|txt|text|md|markdown|xlsx|excel|pptx|powerpoint|presentation|resume|report|notes|invoice|invoices|downloads|desktop|projects)\b/;

  return actionWords.test(text) && fileWords.test(text);
}

function stripCommandWords(message) {
  return normalizeText(message)
    .replace(/\b(find|open|list|show|read|summarize|summarise|search|my|the|this|that|all|in|from|for|what|does|say|are|is|give|me|an|overview|of|key|points|mentioned|documents|document|files|file|folder)\b/g, " ")
    .replace(/\b(pdf|pdfs|docx|word|txt|text|md|markdown|xlsx|excel|pptx|powerpoint|presentation)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatFileList(files, emptyMessage = "No matching files found.") {
  if (!files.length) return emptyMessage;

  return files
    .map((file, index) => {
      const relevance = Number.isFinite(file.relevance) ? ` (${file.relevance}% match)` : "";
      return `${index + 1}. ${file.name}${relevance}\n${file.path}`;
    })
    .join("\n\n");
}

function findTargetFiles(message, options = {}) {
  const query = stripCommandWords(message) || message;
  return searchFiles(query, {
    extension: options.extension || extensionFromText(message),
    maxResults: options.maxResults ?? 8,
    maxDepth: options.maxDepth ?? 4,
  });
}

async function askWithContext(askAI, userMessage, context, fallbackSummary) {
  if (typeof askAI !== "function") return fallbackSummary;

  const limitedContext = String(context || "").slice(0, MAX_CONTEXT_CHARS);
  const result = await askAI([
    {
      role: "system",
      content: "You are Megabot's local file assistant. Answer using only the provided file context. Be concise and mention when context is incomplete.",
    },
    {
      role: "user",
      content: `User request: ${userMessage}\n\nFILE CONTEXT:\n${limitedContext}`,
    },
  ]);

  return result?.text || fallbackSummary;
}

async function readFirstMatch(message) {
  const files = findTargetFiles(message, { maxResults: 5 });
  if (!files.length) {
    return { error: "I couldn't find a matching supported file." };
  }

  const file = files[0];
  const parsed = await readDocument(file.path);

  if (!parsed.text) {
    return { error: `I found ${file.name}, but I could not extract readable text from it.` };
  }

  return { file, parsed };
}

function snippetsForQuery(text, query) {
  const terms = normalizeText(query).split(" ").filter(Boolean);
  const paragraphs = String(text || "")
    .split(/\n{2,}|(?<=[.!?])\s+/)
    .map(item => item.trim())
    .filter(Boolean);
  const matches = [];

  for (const paragraph of paragraphs) {
    const lowered = paragraph.toLowerCase();
    if (terms.some(term => lowered.includes(term))) {
      matches.push(paragraph.slice(0, 500));
    }
    if (matches.length >= 6) break;
  }

  return matches.length ? matches.join("\n\n") : extractiveSummary(text, 4);
}

function resolveFolderFromMessage(message) {
  const quoted = String(message).match(/["']([^"']+)["']/);
  if (quoted) {
    const resolved = path.resolve(quoted[1]);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) return resolved;
  }

  const known = resolveKnownFolder(message);
  if (known && fs.existsSync(known)) return known;

  return process.cwd();
}

async function handleOpen(message, openPath) {
  const files = findTargetFiles(message, { maxResults: 3 });
  if (!files.length) {
    return { text: "I couldn't find a matching supported file to open." };
  }

  const target = path.resolve(files[0].path);
  if (typeof openPath !== "function") {
    return { text: `I found the file, but opening is only available inside the desktop app.\n${target}` };
  }

  const error = await openPath(target);

  if (error) {
    return { text: `I found the file, but the operating system could not open it.\n${target}\n\n${error}` };
  }

  return { text: `Opened ${files[0].name}\n${target}` };
}

async function handleList(message) {
  const folder = resolveFolderFromMessage(message);
  const extension = extensionFromText(message);
  const files = listFolder(folder, {
    extension,
    maxResults: 30,
    recursive: false,
  });

  const label = extension ? `${extension.toUpperCase()} files` : "Supported files and folders";
  return {
    text: `${label} in ${folder}:\n\n${formatFileList(files, "No matching files found in that folder.")}`,
  };
}

async function handleFind(message) {
  const files = findTargetFiles(message, { maxResults: 10 });
  return {
    text: `Matching files:\n\n${formatFileList(files)}`,
  };
}

async function handleReadOrSummarize(message, askAI) {
  const result = await readFirstMatch(message);
  if (result.error) return { text: result.error };

  const { file, parsed } = result;
  const fallback = extractiveSummary(parsed.text);
  const shouldSummarize = /\b(summarize|summarise|overview|key points|what|deadlines|say|about)\b/i.test(message);

  if (!shouldSummarize) {
    return {
      text: `${file.name}\n${file.path}\n\n${parsed.text.slice(0, 4000)}`,
    };
  }

  const answer = await askWithContext(askAI, message, `${file.name}\n${file.path}\n\n${parsed.text}`, fallback);
  return {
    text: `${file.name}\n${file.path}\n\n${answer}`,
  };
}

async function handleContentSearch(message, askAI) {
  const parts = String(message).split(/\bfor\b/i);
  const searchNeedle = parts.length > 1 ? parts.slice(1).join(" for ").trim() : stripCommandWords(message);
  const files = findTargetFiles(parts[0] || message, { maxResults: 5 });

  if (!files.length) {
    return { text: "I couldn't find matching supported files to search inside." };
  }

  const contexts = [];

  for (const file of files) {
    try {
      const parsed = await readDocument(file.path);
      contexts.push(`${file.name}\n${file.path}\n${snippetsForQuery(parsed.text, searchNeedle)}`);
    } catch (err) {
      contexts.push(`${file.name}\n${file.path}\nCould not read: ${err.message}`);
    }
  }

  const fallback = contexts.join("\n\n---\n\n");
  const answer = await askWithContext(askAI, message, fallback, fallback);

  return { text: answer };
}

async function handleFolderSummary(message, askAI) {
  console.log("[FILES] Summarizing Folder");

  const folder = resolveFolderFromMessage(message);
  const extension = extensionFromText(message);
  const files = listFolder(folder, {
    extension,
    maxResults: MAX_FOLDER_FILES_TO_READ,
    recursive: true,
  }).filter(item => item.type === "file");

  if (!files.length) {
    return { text: "I couldn't find supported readable files in that folder." };
  }

  const contexts = [];

  for (const file of files.slice(0, MAX_FOLDER_FILES_TO_READ)) {
    try {
      const parsed = await readDocument(file.path);
      contexts.push(`${file.name}\n${file.path}\n${parsed.text.slice(0, 9000)}`);
    } catch (err) {
      contexts.push(`${file.name}\n${file.path}\nCould not read: ${err.message}`);
    }
  }

  const fallback = contexts
    .map(item => extractiveSummary(item, 3))
    .join("\n\n");
  const answer = await askWithContext(askAI, message, contexts.join("\n\n---\n\n"), fallback);

  return {
    text: `Folder overview for ${folder}\nFiles reviewed: ${files.length}\n\n${answer}`,
  };
}

async function handle(message, options = {}) {
  if (options.isCurrentAttachmentRequest) return null;

  if (!isFileAssistantCommand(message)) return null;

  const text = normalizeText(message);

  try {
    if (/^open\b/.test(text)) {
      return await handleOpen(message, options.openPath);
    }

    if (/\b(list|show|what files|what documents)\b/.test(text) && /\b(folder|downloads|desktop|documents|project|pdf|docx|word|xlsx|pptx|txt|md)\b/.test(text)) {
      return await handleList(message);
    }

    if (/\b(folder|all pdfs|all documents|project folder)\b/.test(text) && /\b(summarize|summarise|overview|what documents)\b/.test(text)) {
      return await handleFolderSummary(message, options.askAI);
    }

    if (/^search\b/.test(text) || /\bsearch .* for\b/.test(text)) {
      return await handleContentSearch(message, options.askAI);
    }

    if (/^find\b/.test(text) && !/\bwhat|say|key points|deadlines\b/.test(text)) {
      return await handleFind(message);
    }

    if (/\b(read|summarize|summarise|what|key points|deadlines|say|about)\b/.test(text)) {
      return await handleReadOrSummarize(message, options.askAI);
    }
  } catch (err) {
    console.error("[FILES] Error:", err?.message || err);
    return { text: `File Assistant error: ${err.message}` };
  }

  return null;
}

module.exports = {
  handle,
  isFileAssistantCommand,
};

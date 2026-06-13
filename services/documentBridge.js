const { spawn } = require("child_process");
const path = require("path");

let docProcess = null;
let callbacks = [];
let pendingRequests = new Map();
let nextRequestId = 1;
let serviceReady = false;

const REQUEST_TIMEOUT_MS = 60000;

// Long-lived Python document/RAG-lite subprocess. Phase 10 adds request IDs
// and timeouts while keeping FIFO fallback for older/no-id responses.
function startDocumentService() {

  const pythonCmd =
    process.platform === "win32"
      ? path.join(process.cwd(), ".venv", "Scripts", "python.exe")
      : "python3";

  const scriptPath = path.join(__dirname, "documentService.py");

  docProcess = spawn(pythonCmd, [scriptPath]);

  console.log("Document service started");

  docProcess.stdout.on("data", (data) => {

    const lines = data.toString().split("\n");

    for (const line of lines) {

      if (!line.trim()) continue;

      try {

        const parsed = JSON.parse(line);

        if (parsed.status === "document_service_ready") {
          serviceReady = true;
          continue;
        }

        if (parsed.id && pendingRequests.has(parsed.id)) {
          const pending = pendingRequests.get(parsed.id);
          clearTimeout(pending.timeout);
          pendingRequests.delete(parsed.id);
          callbacks = callbacks.filter(item => item.id !== parsed.id);
          pending.resolve(parsed);
          continue;
        }

        if (callbacks.length > 0) {
          const pending = callbacks.shift();
          pending.resolve(parsed);
        }

      } catch (err) {
        // Ignore non-JSON startup/status output from the Python process.
      }

    }

  });

  docProcess.stderr.on("data", (data) => {
    console.error("Document service error:", data.toString());
  });

  docProcess.on("close", (code) => {
    console.log(`Document service exited with code ${code}`);
    docProcess = null;
    serviceReady = false;

    for (const [id, pending] of pendingRequests.entries()) {
      clearTimeout(pending.timeout);
      pending.resolve({ error: "service_closed", id });
    }

    pendingRequests.clear();
  });

}

function sendRequest(payload, fallbackValue) {

  return new Promise((resolve) => {

    if (!docProcess) {
      console.warn("Document service not running");
      return resolve(fallbackValue);
    }

    const id = nextRequestId++;
    const timeout = setTimeout(() => {
      if (!pendingRequests.has(id)) return;
      pendingRequests.delete(id);
      callbacks = callbacks.filter(item => item.id !== id);
      resolve({ ...fallbackValue, error: "timeout", id });
    }, REQUEST_TIMEOUT_MS);

    pendingRequests.set(id, { resolve, timeout });
    callbacks.push({ id, resolve });

    docProcess.stdin.write(
      JSON.stringify({
        id,
        ...payload
      }) + "\n"
    );

  });

}

function ingestPdf(path) {
  return sendRequest(
    {
      type: "ingest",
      path: path
    },
    { error: "service_not_running" }
  );
}

function searchDocs(text) {
  return sendRequest(
    {
      type: "search",
      text: text
    },
    { results: [] }
  );
}

function stopDocumentService() {

  if (docProcess) {
    console.log("Stopping document service...");
    docProcess.kill();
    docProcess = null;
    serviceReady = false;
  }

}

function health() {
  return {
    running: Boolean(docProcess),
    ready: serviceReady,
    pending: pendingRequests.size
  };
}

async function getDocumentOverview() {

  return new Promise((resolve, reject) => {

    // Existing helper kept for compatibility. It launches a separate Python
    // process and does not inspect the already-running document service state.
    const py = spawn("python", ["services/documentService.py", "overview"]);

    let data = "";

    py.stdout.on("data", (chunk) => {
      data += chunk.toString();
    });

    py.on("close", () => {
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({ results: [] });
      }
    });

    py.on("error", reject);

  });

}

module.exports = {
  startDocumentService,
  stopDocumentService,
  ingestPdf,
  searchDocs,
  getDocumentOverview,
  health
};

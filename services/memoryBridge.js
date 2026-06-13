const { spawn } = require("child_process");
const path = require("path");

let memoryProcess = null;
let callbacks = [];
let pendingRequests = new Map();
let nextRequestId = 1;
let serviceReady = false;

const REQUEST_TIMEOUT_MS = 30000;

// Long-lived Python subprocess bridge. Phase 10 adds request IDs and timeouts
// while keeping FIFO fallback for older/no-id responses.
function startMemoryService() {

  const pythonCmd =
    process.platform === "win32"
      ? path.join(process.cwd(), ".venv", "Scripts", "python.exe")
      : "python3";

  const scriptPath = path.join(__dirname, "memoryService.py");

  memoryProcess = spawn(pythonCmd, [scriptPath]);

  console.log("Memory service started");

  memoryProcess.stdout.on("data", (data) => {

    const lines = data.toString().split("\n");

    for (const line of lines) {

      if (!line.trim()) continue;

      try {

        const parsed = JSON.parse(line);

        if (parsed.status === "memory_service_ready") {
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
        console.log("Memory service JSON parse error:", err);
      }

    }

  });

  memoryProcess.stderr.on("data", (data) => {
    console.error("Memory service error:", data.toString());
  });

  memoryProcess.on("close", (code) => {
    console.log(`Memory service exited with code ${code}`);
    memoryProcess = null;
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

    if (!memoryProcess) {
      console.warn("Memory service not running");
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

    memoryProcess.stdin.write(
      JSON.stringify({
        id,
        ...payload
      }) + "\n"
    );

  });

}

function addMemory(text) {
  return sendRequest(
    {
      type: "add",
      text: text
    },
    { error: "service_not_running" }
  );
}

function searchMemory(text) {
  return sendRequest(
    {
      type: "search",
      text: text
    },
    { results: [] }
  );
}

function health() {
  return {
    running: Boolean(memoryProcess),
    ready: serviceReady,
    pending: pendingRequests.size
  };
}

function stopMemoryService() {

  if (!memoryProcess) return;

  try {

    console.log("Stopping memory service...");

    memoryProcess.kill();

    memoryProcess = null;
    serviceReady = false;

  } catch (err) {

    console.log("Memory service shutdown error:", err);

  }

}

module.exports = {
  startMemoryService,
  stopMemoryService,
  addMemory,
  searchMemory,
  health
};

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");

const PRIVATE_PROMPT_MARKER = "PRIVATE_PROMPT_MARKER_7B2D";
const PRIVATE_RESPONSE_MARKER = "PRIVATE_RESPONSE_MARKER_91AC";
const PRIVATE_ERROR_MARKER = "PRIVATE_ERROR_MARKER_44EF";

function makeServer(queue) {
  return http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const next = queue.shift();
      if (!next) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("unexpected mock request");
        return;
      }

      next({ req, res, body });
    });
  });
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function captureConsole(fn) {
  const captured = [];
  const original = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    debug: console.debug,
  };

  for (const level of Object.keys(original)) {
    console[level] = (...args) => {
      captured.push({ level, args });
    };
  }

  try {
    const result = await fn();
    return { result, captured };
  } finally {
    Object.assign(console, original);
  }
}

function logsContain(captured, marker) {
  return JSON.stringify(captured).includes(marker);
}

function findLog(captured, label) {
  return captured.find((entry) => entry.args[0] === label);
}

function assertNoMarker(captured, marker, label) {
  assert.strictEqual(logsContain(captured, marker), false, `${label} leaked`);
}

function successResponder(text) {
  return ({ res }) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ response: text }));
  };
}

function errorResponder(status, text) {
  return ({ res }) => {
    res.writeHead(status, { "Content-Type": "text/plain" });
    res.end(text);
  };
}

function readServiceSource() {
  return fs.readFileSync(path.join(__dirname, "services", "ollamaService.js"), "utf8");
}

async function run() {
  const queue = [];
  const server = makeServer(queue);
  const port = await listen(server);

  process.env.OLLAMA_URL = `http://127.0.0.1:${port}`;
  const { queryOllama } = require("./services/ollamaService");

  try {
    queue.push(successResponder("safe prompt confidentiality response"));
    const promptCapture = await captureConsole(() => queryOllama(
      [{ role: "user", content: `Please process ${PRIVATE_PROMPT_MARKER}` }],
      "phase1-log-model",
      { timeoutMs: 5000 }
    ));
    assertNoMarker(promptCapture.captured, PRIVATE_PROMPT_MARKER, "prompt marker");
    console.log("PASS Test 1 - Prompt confidentiality");

    queue.push(successResponder(`Model output ${PRIVATE_RESPONSE_MARKER}`));
    const responseCapture = await captureConsole(() => queryOllama(
      [{ role: "user", content: "Return a private response marker." }],
      "phase1-log-model",
      { timeoutMs: 5000 }
    ));
    assert(responseCapture.result.text.includes(PRIVATE_RESPONSE_MARKER));
    assertNoMarker(responseCapture.captured, PRIVATE_RESPONSE_MARKER, "response marker");
    console.log("PASS Test 2 - Response confidentiality");

    queue.push(errorResponder(503, `Upstream failure ${PRIVATE_ERROR_MARKER}`));
    const errorCapture = await captureConsole(() => queryOllama(
      [{ role: "user", content: "Trigger a sanitized upstream error." }],
      "phase1-log-model",
      { timeoutMs: 5000 }
    ));
    assert.strictEqual(errorCapture.result, null);
    assertNoMarker(errorCapture.captured, PRIVATE_ERROR_MARKER, "error marker");
    const failureLog = findLog(errorCapture.captured, "[Ollama] Request failed");
    assert(failureLog, "missing sanitized failure log");
    assert.strictEqual(failureLog.args[1].model, "phase1-log-model");
    assert.strictEqual(failureLog.args[1].status, 503);
    assert.strictEqual(failureLog.args[1].code, "OLLAMA_HTTP_ERROR");
    assert(failureLog.args[1].message.length <= 240);
    console.log("PASS Test 3 - Error-body confidentiality");

    assert.strictEqual(findLog(responseCapture.captured, "[Ollama] Request started"), undefined);
    assert.strictEqual(findLog(responseCapture.captured, "[Ollama] Request completed"), undefined);
    assert.strictEqual(typeof failureLog.args[1].durationMs, "number");
    console.log("PASS Test 4 - Temporary request tracing removed");

    const source = readServiceSource();
    const forbiddenFragments = [
      "prompt preview",
      "raw response body",
      "error payload",
      "prompt.slice",
      "console.log(prompt",
      "console.log(rawBody",
      "console.error(rawBody",
      "console.error(`${logPrefix} error:`, err",
    ];
    for (const fragment of forbiddenFragments) {
      assert(!source.includes(fragment), `legacy sensitive log remains: ${fragment}`);
    }
    assert(!/console\.(?:log|error|warn|debug)\([^;\n]*,\s*err\s*\)/.test(source), "raw exception object is logged directly");

    const consoleLines = source
      .split(/\r?\n/)
      .filter((line) => line.includes("console."));
    for (const line of consoleLines) {
      assert(!/\brawBody\b/.test(line), "raw body appears in console logging");
      assert(!/\bprompt\b(?!Length)/.test(line), "prompt content appears in console logging");
    }
    console.log("PASS Test 5 - No legacy sensitive log statements");
  } finally {
    await close(server);
  }
}

run().catch((err) => {
  console.error("FAIL phase1_ollama_logging_verify.js");
  console.error(err.message || String(err));
  process.exit(1);
});

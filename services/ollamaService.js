const fetch = (...args) =>
  import('node-fetch').then(({ default: fetch }) => fetch(...args));

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const net = require('net');
const { URL } = require('url');

function parseHostPort(urlStr) {
  try {
    const u = new URL(urlStr);
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
  } catch (e) {
    return { host: '127.0.0.1', port: 11434 };
  }
}

function checkOllama(timeout = 2000) {
  const { host, port } = parseHostPort(OLLAMA_URL);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.end();
      resolve(true);
    });

    socket.on('error', () => {
      resolve(false);
    });

    socket.setTimeout(timeout, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function makeTimeoutError(message) {
  const err = new Error(message);
  err.code = 'QUERY_TIMEOUT';
  return err;
}

async function queryOllama(conversation, model = 'llama3', options = {}) {
  const requestId = options.requestId || 'OLLAMA';
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;
  const logPrefix = `[${requestId}] [Ollama]`;
  const controller = timeoutMs > 0 ? new AbortController() : null;
  let timeout = null;

  try {
    const prompt = conversation
      .map(m => `${m.role}: ${m.content}`)
      .join('\n');

    console.log(`${logPrefix} model:`, model);
    console.log(`${logPrefix} prompt length:`, prompt.length);
    console.log(`${logPrefix} prompt preview:`, prompt.slice(0, 300));

    if (controller) {
      timeout = setTimeout(() => controller.abort(), timeoutMs);
    }

    const res = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller ? controller.signal : undefined,
      body: JSON.stringify({
        model,
        prompt,
        stream: false
      })
    });

    const rawBody = await res.clone().text();

    console.log(`${logPrefix} HTTP status:`, res.status);
    console.log(`${logPrefix} raw response body:`, rawBody);

    if (!res.ok) {
      console.error(`${logPrefix} error payload:`, rawBody);
      return null;
    }

    const data = await res.json();

    return {
      text: data.response || ''
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      console.error(`${logPrefix} timeout after ${timeoutMs}ms`);
      throw makeTimeoutError('Ollama query timed out');
    }

    console.error(`${logPrefix} error:`, err);
    return null;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

module.exports = { queryOllama, checkOllama };

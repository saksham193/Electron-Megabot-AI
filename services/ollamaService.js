const fetch = (...args) =>
  import('node-fetch').then(({ default: fetch }) => fetch(...args));

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const net = require('net');
const { URL } = require('url');

const MAX_SAFE_ERROR_MESSAGE_CHARS = 240;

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

function sanitizeText(value, maxLength = MAX_SAFE_ERROR_MESSAGE_CHARS) {
  const text = typeof value === 'string' ? value : String(value || '');
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .trim()
    .slice(0, maxLength);
}

function sanitizeError(err, metadata = {}) {
  const name = sanitizeText(metadata.name || err?.name || 'Error', 80) || 'Error';
  const code = sanitizeText(metadata.code || err?.code || '', 80) || undefined;
  const status = Number.isFinite(Number(metadata.status)) ? Number(metadata.status) : undefined;

  let message = metadata.message;
  if (!message) {
    if (err?.name === 'AbortError') {
      message = 'Ollama request timed out.';
    } else if (err instanceof SyntaxError) {
      message = 'Ollama returned malformed JSON.';
    } else if (typeof err?.message === 'string' && err.message) {
      message = err.message;
    } else if (err?.code) {
      message = `Ollama request failed with code ${err.code}.`;
    } else {
      message = 'Ollama request failed.';
    }
  }

  const safe = {
    model: metadata.model,
    name,
    message: sanitizeText(message),
  };

  if (code) safe.code = code;
  if (status !== undefined) safe.status = status;
  if (Number.isFinite(Number(metadata.durationMs))) safe.durationMs = Number(metadata.durationMs);

  return safe;
}

async function queryOllama(conversation, model = 'llama3', options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;
  const controller = timeoutMs > 0 ? new AbortController() : null;
  let timeout = null;
  const startedAt = Date.now();

  try {
    const prompt = conversation
      .map(m => `${m.role}: ${m.content}`)
      .join('\n');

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

    if (!res.ok) {
      console.error('[Ollama] Request failed', sanitizeError(null, {
        model,
        name: 'OllamaHttpError',
        code: 'OLLAMA_HTTP_ERROR',
        status: res.status,
        message: 'Ollama returned a non-2xx HTTP status.',
        durationMs: Date.now() - startedAt,
      }));
      return null;
    }

    const data = JSON.parse(rawBody);
    const generatedText = data.response || '';

    return {
      text: generatedText
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      console.error('[Ollama] Request failed', sanitizeError(err, {
        model,
        code: 'QUERY_TIMEOUT',
        message: `Ollama query timed out after ${timeoutMs}ms.`,
        durationMs: Date.now() - startedAt,
      }));
      throw makeTimeoutError('Ollama query timed out');
    }

    console.error('[Ollama] Request failed', sanitizeError(err, {
      model,
      durationMs: Date.now() - startedAt,
    }));
    return null;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

module.exports = { queryOllama, checkOllama };

const fetch = (...args) =>
  import('node-fetch').then(({ default: fetch }) => fetch(...args));
const OPENAI_CHAT_COMPLETIONS_URL = process.env.OPENAI_CHAT_COMPLETIONS_URL || 'https://api.openai.com/v1/chat/completions';

function makeTimeoutError(message) {
  const err = new Error(message);
  err.code = 'QUERY_TIMEOUT';
  return err;
}

async function queryOpenAI(conversation, apiKey, options = {}) {
  const requestId = options.requestId || 'OPENAI';
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;
  const logPrefix = `[${requestId}] [OpenAI]`;
  const controller = timeoutMs > 0 ? new AbortController() : null;
  let timeout = null;

  try {
    if (controller) {
      timeout = setTimeout(() => controller.abort(), timeoutMs);
    }

    const res = await fetch(OPENAI_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      signal: controller ? controller.signal : undefined,
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: conversation,
        temperature: 0.3,
        max_tokens: 800
      })
    });

    if (!res.ok) {
      const err = await res.text();
      return { error: err };
    }

    const data = await res.json();
    return { text: data.choices[0].message.content };

  } catch (err) {
    if (err?.name === 'AbortError') {
      console.error(`${logPrefix} timeout after ${timeoutMs}ms`);
      throw makeTimeoutError('OpenAI query timed out');
    }

    console.error(`${logPrefix} error:`, err);
    return { error: String(err) };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

module.exports = { queryOpenAI };

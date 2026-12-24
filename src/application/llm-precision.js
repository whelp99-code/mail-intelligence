import {
  PRECISION_LLM_PROMPT_VERSION,
  buildPrecisionLlmPrompt,
  parsePrecisionLlmResponse,
} from '../domain/precision-llm.js';

function chunks(values, size) {
  const output = [];
  for (let index = 0; index < values.length; index += size) {
    output.push(values.slice(index, index + size));
  }
  return output;
}

// The provider itself is unavailable, so asking about each mail separately would fail the same way.
const UNAVAILABLE = new Set([
  'OAUTH_PROVIDER_NOT_INSTALLED', 'OAUTH_PROVIDER_NOT_AUTHENTICATED', 'OAUTH_RELOGIN_REQUIRED',
]);

function failure(message, error) {
  return {
    messageId: String(message?.id || ''),
    code: String(error?.code || 'LLM_PROVIDER_FAILED').slice(0, 80),
    message: String(error?.message || 'LLM provider failed.').slice(0, 300),
  };
}

export async function classifyPrecisionBatch({
  messages = [],
  runProvider,
  provider = 'unknown',
  model = '',
  promptVersion = PRECISION_LLM_PROMPT_VERSION,
  batchSize = 5,
  projects = [],
  mailboxAddress = '',
  guidance,
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof runProvider !== 'function') throw new Error('runProvider is required.');
  const safeBatch = Number.isInteger(batchSize) && batchSize > 0 ? Math.min(batchSize, 8) : 5;
  const accepted = [];
  const rejected = [];
  const queue = chunks(messages.filter((message) => message?.id), safeBatch);
  let interrupted = '';
  while (queue.length) {
    const batch = queue.shift();
    let execution;
    try {
      execution = await runProvider(buildPrecisionLlmPrompt(batch, { promptVersion, projects, mailboxAddress, guidance }), batch);
    } catch (error) {
      if (error?.code === 'AI_CIRCUIT_OPEN') {
        // Nobody was asked about the remaining mail, so nothing is recorded against it.
        interrupted = error.code;
        break;
      }
      if (batch.length > 1 && !UNAVAILABLE.has(error?.code)) {
        // One mail can sink the whole answer. Ask about each alone so only that one is held responsible.
        queue.unshift(...chunks(batch, 1));
        continue;
      }
      const analyzedAt = now();
      rejected.push(...batch.map((message) => ({ ...failure(message, error), analyzedAt })));
      continue;
    }
    const raw = typeof execution === 'string' ? execution : execution?.text;
    const metadata = { provider, model: execution?.model || model, promptVersion, analyzedAt: now() };
    const parsed = parsePrecisionLlmResponse(raw, batch, { projects });
    if (batch.length > 1 && !parsed.accepted.length && parsed.rejected.every((item) => ['LLM_JSON_INVALID', 'LLM_SCHEMA_INVALID'].includes(item.code))) {
      queue.unshift(...chunks(batch, 1));
      continue;
    }
    accepted.push(...parsed.accepted.map((item) => ({ ...item, ...metadata })));
    rejected.push(...parsed.rejected.map((item) => ({ ...item, ...metadata })));
  }
  return {
    provider,
    model,
    promptVersion,
    analyzedAt: now(),
    accepted,
    rejected,
    interrupted,
  };
}

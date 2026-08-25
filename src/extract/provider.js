import config from '../config.js';
import log from '../logger.js';
import { recordLlmCall } from '../store/telemetry.js';

/**
 * Approximate list prices in USD per 1M tokens, used for cost accounting only.
 * Prices move; treat these as a budgeting aid and update them when they change.
 * An unknown model costs 0 here, which shows up as a suspiciously free model in
 * the metrics rather than as a crash.
 */
export const PRICING = {
  'gpt-4o-mini': { in: 0.15, out: 0.6 },
  'gpt-4o': { in: 2.5, out: 10 },
  'gpt-4.1-mini': { in: 0.4, out: 1.6 },
  'gpt-4.1-nano': { in: 0.1, out: 0.4 },
  'gpt-4.1': { in: 2, out: 8 },
  'claude-haiku-4-5-20251001': { in: 1, out: 5 },
};

export function estimateCost(model, promptTokens, completionTokens) {
  const price = PRICING[model];
  if (!price) return 0;
  return (promptTokens / 1e6) * price.in + (completionTokens / 1e6) * price.out;
}

class LlmError extends Error {
  constructor(message, { retryable = false, status = null } = {}) {
    super(message);
    this.name = 'LlmError';
    this.retryable = retryable;
    this.status = status;
  }
}

async function callOpenAI({ system, user, model, maxTokens, jsonMode }) {
  if (!config.llm.openaiKey) throw new LlmError('OPENAI_API_KEY is not set');

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.llm.openaiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0,
      max_tokens: maxTokens,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new LlmError(data?.error?.message || `OpenAI HTTP ${response.status}`, {
      retryable: response.status === 429 || response.status >= 500,
      status: response.status,
    });
  }

  return {
    text: data.choices?.[0]?.message?.content ?? '',
    promptTokens: data.usage?.prompt_tokens ?? 0,
    completionTokens: data.usage?.completion_tokens ?? 0,
  };
}

async function callAnthropic({ system, user, model, maxTokens }) {
  if (!config.llm.anthropicKey) throw new LlmError('ANTHROPIC_API_KEY is not set');

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.llm.anthropicKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      system,
      max_tokens: maxTokens,
      temperature: 0,
      messages: [{ role: 'user', content: user }],
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new LlmError(data?.error?.message || `Anthropic HTTP ${response.status}`, {
      retryable: response.status === 429 || response.status >= 500,
      status: response.status,
    });
  }

  const text = (data.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');

  return {
    text,
    promptTokens: data.usage?.input_tokens ?? 0,
    completionTokens: data.usage?.output_tokens ?? 0,
  };
}

/**
 * One model call, with cost and latency recorded. Retries are handled by the
 * job queue rather than here, except for the transient cases where an immediate
 * second attempt is obviously right.
 */
export async function complete({
  system,
  user,
  purpose = 'extract',
  companyId = null,
  maxTokens = 2000,
  jsonMode = true,
  retries = 2,
}) {
  if (config.llm.disabled) {
    throw new LlmError('LLM is disabled (DISABLE_LLM=1)');
  }

  const provider = config.llm.provider;
  const model = config.llm.model;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const started = Date.now();
    try {
      const impl = provider === 'anthropic' ? callAnthropic : callOpenAI;
      const result = await impl({ system, user, model, maxTokens, jsonMode });
      const durationMs = Date.now() - started;
      const costUsd = estimateCost(model, result.promptTokens, result.completionTokens);

      recordLlmCall({
        companyId,
        provider,
        model,
        purpose,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        costUsd,
        durationMs,
        ok: true,
      });

      return { ...result, costUsd, durationMs, model, provider };
    } catch (err) {
      lastError = err;
      recordLlmCall({
        companyId,
        provider,
        model,
        purpose,
        durationMs: Date.now() - started,
        ok: false,
        error: err.message,
      });
      if (!err.retryable || attempt === retries) break;
      const backoff = 1000 * 2 ** attempt;
      log.warn('llm call failed, retrying', { attempt, backoff, err: err.message });
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
  }

  throw lastError;
}

export function llmAvailable() {
  if (config.llm.disabled) return false;
  if (config.llm.provider === 'anthropic') return !!config.llm.anthropicKey;
  return !!config.llm.openaiKey;
}

export { LlmError };

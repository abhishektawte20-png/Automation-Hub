import config from '../config.js';
import { llmFields, allowedValues } from '../methodology/index.js';

/**
 * Build the extraction prompt.
 *
 * Three things make this prompt different from the naive version:
 *   1. The corpus is supplied and named. The model is told it has no other
 *      knowledge of the company.
 *   2. Every value must carry a verbatim `evidence` quote and the `source` doc
 *      id. Quotes are checked afterwards, so a fabricated one is discarded.
 *   3. Null is presented as a correct answer, repeatedly. Models default to
 *      being helpful; the whole game here is making silence acceptable.
 */
export function buildExtractionPrompt(methodology, corpus, { domain, knownName = null } = {}) {
  const fields = llmFields(methodology);

  const schemaLines = fields.map((field) => {
    const parts = [`  "${field.name}": ${typeHint(field.type)}`];
    const notes = [field.prompt || field.description];
    const values = allowedValues(methodology, field.name);
    if (values) notes.push(`Allowed values: ${values.join(' | ')}`);
    if (field.maxItems) notes.push(`At most ${field.maxItems} items.`);
    if (field.maxWords) notes.push(`At most ${field.maxWords} words.`);
    if (field.mustStartWith) notes.push(`Must start with "${field.mustStartWith}".`);
    if (field.mustNotStartWithCompanyName) notes.push('Must NOT start with the company name.');
    return `${parts.join('')}   // ${notes.filter(Boolean).join(' ')}`;
  });

  const documents = corpus.documents
    .map(
      (doc) =>
        `<document id="${doc.id}" url="${doc.url}" page="${doc.label}">\n${doc.text}\n</document>`,
    )
    .join('\n\n');

  const system = methodology.extractionPrompt.system;

  const user = `Company domain: ${domain}
${knownName ? `Name seen on the site: ${knownName}\n` : ''}
Below are the ONLY documents you may use. You have no other knowledge of this company. If these documents do not state something, the answer for that field is null.

${truncate(documents, config.llm.maxInputChars)}

Return a JSON object with exactly this shape:

{
  "fields": {
${schemaLines.join(',\n')}
  },
  "evidence": {
    "<field name>": { "quote": "<verbatim text copied from a document above>", "source": "<document id>" }
  }
}

Rules:
- Every non-null field in "fields" MUST have a matching entry in "evidence".
- The quote must be copied EXACTLY from a document above. Do not paraphrase, do not translate, do not fix typos. Quotes are verified automatically and a field whose quote cannot be found in the source text is discarded.
- The quote must actually support the value. A quote that merely mentions the company is not support.
- If the documents do not state something, set the field to null and omit its evidence. A null is a correct answer and costs you nothing.
- Never infer a person's name from an email address, a domain, or the company name.
- Never treat a copyright year as a founding date.
- ${methodology.extractionPrompt.reminder}`;

  return { system, user };
}

function typeHint(type) {
  switch (type) {
    case 'string[]':
      return 'string[] | null';
    case 'object':
      return 'object | null';
    case 'url':
      return 'string (url) | null';
    case 'date':
      return 'string (YYYY-MM-DD or YYYY) | null';
    case 'address':
      return '{ "formatted": string, "locality": string|null, "region": string|null, "postal_code": string|null, "country": string|null } | null';
    case 'enum':
      return 'string (one of the allowed values) | null';
    default:
      return 'string | null';
  }
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[... corpus truncated at ${max} characters ...]`;
}

/** Tolerate a model that wraps JSON in prose or fences despite instructions. */
export function parseJsonResponse(text) {
  if (!text || !text.trim()) return null;
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    /* fall through to brace scanning */
  }

  const start = cleaned.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const char = cleaned[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') inString = !inString;
    if (inString) continue;
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

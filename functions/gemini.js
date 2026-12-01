// ─────────────────────────────────────────────────────────────────────────────
//  Gemini HTTP layer (Phase B)
//
//  Every Gemini request (generateContent and embedContent) goes through
//  geminiPost(), which:
//    • sends the key only in the x-goog-api-key header;
//    • classifies failures — 402 → 'billing'; 401/403/404 → 'config';
//      429 → 'rate_limited'; 5xx → 'service'; timeout/DNS → 'network' — and
//      records them with the circuit breaker (protections.recordAiFailure);
//    • retries ONLY 429/5xx/network, at most `attempts` times in total with a
//      short backoff — never 402/401/403/404/400, which can't succeed on retry;
//    • logs the HTTP status and Google's error code only, never request or
//      response bodies (they can contain user content).
//  A failure that means "the AI service can't be used right now" throws
//  AiUnavailableError; a 400 for one specific request throws AiRequestError.
// ─────────────────────────────────────────────────────────────────────────────

const protections = require('./protections');

/** Total attempts per request (1 retry) — keeps every call inside its function timeout. */
const DEFAULT_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = 1500;

class AiUnavailableError extends Error {
  constructor(kind) {
    super(`AI service unavailable (${kind})`);
    this.name = 'AiUnavailableError';
    this.kind = kind;
  }
}

class AiRequestError extends Error {
  constructor(status) {
    super(`AI request rejected (HTTP ${status})`);
    this.name = 'AiRequestError';
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function failureKind(status) {
  if (status === 402) return 'billing';
  if (status === 401 || status === 403 || status === 404) return 'config';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'service';
  return null;
}

/**
 * POSTs [body] (an object) to a Gemini REST [url] and returns the parsed JSON.
 * Throws AiUnavailableError / AiRequestError as described above.
 */
async function geminiPost(url, key, body, { label, timeoutMs, attempts = DEFAULT_ATTEMPTS }) {
  const payload = JSON.stringify(body);
  let kind = 'network';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: protections.geminiHeaders(key),
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      kind = 'network';
      console.warn(`[Gemini] ${label}: request failed on attempt ${attempt}/${attempts}: ${protections.sanitize(err, 120)}`);
      if (attempt < attempts) { await sleep(RETRY_BACKOFF_MS * attempt); continue; }
      break;
    }

    if (res.ok) {
      let json;
      try {
        json = await res.json();
      } catch (_) {
        throw new AiRequestError(res.status);
      }
      await protections.recordAiSuccess();
      return json;
    }

    const errorCode = await res.json().then((j) => j?.error?.status || '').catch(() => '');
    console.warn(`[Gemini] ${label}: HTTP ${res.status} ${protections.sanitize(String(errorCode), 40)} (attempt ${attempt}/${attempts})`);
    kind = failureKind(res.status);
    if (!kind) throw new AiRequestError(res.status); // 400 etc.: this request, not the service
    if ((kind === 'rate_limited' || kind === 'service') && attempt < attempts) {
      await sleep(RETRY_BACKOFF_MS * attempt);
      continue;
    }
    break;
  }
  await protections.recordAiFailure(kind);
  throw new AiUnavailableError(kind);
}

/** The text of the first candidate, or null (blocked, empty, or cut off by the token cap). */
function responseText(json) {
  const candidate = json?.candidates?.[0];
  if (!candidate || candidate.finishReason === 'MAX_TOKENS') return null;
  const text = (candidate.content?.parts || []).map((p) => p.text || '').join('').trim();
  return text || null;
}

const MATCH_STATUSES = ['MATCH', 'MISMATCH', 'CANNOT_DETERMINE'];

/**
 * Validates a matching response. Returns `{ confidence, reason, comparisonTable }`
 * or null when the model's answer is missing, truncated, unparseable or off
 * schema — never a made-up or defaulted result.
 */
function parseMatchResult(json) {
  const text = responseText(json);
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const confidence = Number(parsed.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 100) return null;
  if (typeof parsed.reason !== 'string' || !parsed.reason.trim()) return null;
  if (!Array.isArray(parsed.comparisonTable)) return null;
  const table = parsed.comparisonTable.filter((row) =>
    row && typeof row.featureName === 'string' && typeof row.pet1Value === 'string' &&
    typeof row.pet2Value === 'string' && MATCH_STATUSES.includes(row.status));
  if (table.length !== parsed.comparisonTable.length) return null;
  return { confidence: Math.round(confidence), reason: parsed.reason.trim(), comparisonTable: table };
}

module.exports = {
  geminiPost,
  responseText,
  parseMatchResult,
  AiUnavailableError,
  AiRequestError,
  DEFAULT_ATTEMPTS,
};

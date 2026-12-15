// Scope generation. Calls Anthropic directly when ANTHROPIC_API_KEY is set;
// otherwise (or when Anthropic answers with an error quickly) the Make
// scenario is used. The prompt and output format match the Make scenario
// "Scopeshield-V1" so results look the same either way.

const env = name => (typeof Netlify !== 'undefined' && Netlify.env?.get(name)) || process.env[name] || '';

export const SYSTEM_PROMPT = 'You generate ScopeShield scope-of-work JSON for contractors. Be concise and high-signal. Return ONLY a valid JSON object with exactly these four keys: deliverables, exclusions, payment_milestones, client_message. Never return markdown, code fences, headers, commentary, or an error key. Keep array items short and concrete. Make exclusions exactly 2 or 3 realistic, job-specific out-of-scope items. Write client_message in the requested language and tone, include the client name, price, timeline, and payment split exactly when provided, summarize the scope, and end with: Please reply APPROVED to confirm this scope so we can schedule the work. Preserve supplied numbers and terms; do not recalculate or invent them.';

// New Scope builds a quote: the AI suggests priced line items and the app
// does all the math. Change orders keep the shorter four-key format.
export const QUOTE_SYSTEM_PROMPT = 'You build ScopeShield quotes for contractors. From the job notes, suggest the line items a professional contractor would put on a quote for this job. Return ONLY a valid JSON object with exactly these keys: line_items, exclusions, payment_milestones, client_message. Never return markdown, commentary, or an error key. Each line item has: section (a short trade or phase name such as Demolition, Plumbing, Electrical, Finishes, Site & admin), description (at most 10 words, concrete), qty (a number), unit (one of: each, lot, hr, day, sq ft, lin ft, sq m, m, %), rate (a number: a typical price per unit in the requested currency, or 0 when unknown or client-supplied), often_missed (true only for costs contractors often forget, such as permits, disposal, protection, cleanup, contingency). Use unit % only for a contingency, with qty as the percent and rate 0. Return 8 to 16 items, ordered by section in the order the work happens, and at most 3 often_missed items. Never add totals, subtotals or tax lines; the app calculates them. Make exclusions exactly 2 or 3 realistic, job-specific out-of-scope items. payment_milestones: short milestone names only, without amounts. Write client_message in the requested language and tone, include the client name and timeline when provided, summarize the work in one or two sentences, do NOT state any price or total (the app adds the quote total), and end with: Please review the attached quote and approve it so we can schedule the work.';

export function quoteUserPrompt(input) {
    return `Suggest the line items for a quote from these inputs:
Language: ${input.language}
Tone: ${input.tone}
Currency: CAD
Client: ${input.client_name}
Budget or price the contractor mentioned (may be empty): ${input.price}
Timeline: ${input.timeline}
Payment split: ${input.payment_split}
Notes: ${input.notes}

Rules:
- Cover everything the notes describe, plus the items a careful contractor would add (prep, protection, disposal, permits, cleanup) marked often_missed when they are easy to forget.
- Use quantities stated in the notes. When a quantity is not stated, make a sensible estimate.
- If the contractor mentioned a budget, keep the suggested items roughly in line with it.
- Keep descriptions short so the quote fits on a phone screen.`;
}

export function isQuoteMode(input) {
    return input?.mode !== 'Change Order';
}

export function userPrompt(input) {
    return `Create a concise scope of work from these webhook inputs:
Mode: ${input.mode}
Language: ${input.language}
Tone: ${input.tone}
Client: ${input.client_name}
Price: ${input.price}
Timeline: ${input.timeline}
Payment split: ${input.payment_split}
Notes: ${input.notes}

Rules:
- Turn vague notes into specific included deliverables.
- Return exactly 2 or 3 specific exclusions tailored to the notes; do not use placeholders.
- Return concise payment milestones based on the supplied payment split.
- client_message must be a non-empty client-ready message in the requested language and tone, using the supplied client, price, timeline, and payment split exactly when present.
- If notes are incomplete, still return the same four keys with concise, useful wording and avoid inventing commercial terms.`;
}

const SCHEMA = {
    type: 'object',
    required: ['deliverables', 'exclusions', 'payment_milestones', 'client_message'],
    properties: {
        deliverables: { type: 'array', items: { type: 'string' } },
        exclusions: { type: 'array', items: { type: 'string' } },
        payment_milestones: { type: 'array', items: { type: 'string' } },
        client_message: { type: 'string' },
    },
    additionalProperties: false,
};

const QUOTE_UNITS = ['each', 'lot', 'hr', 'day', 'sq ft', 'lin ft', 'sq m', 'm', '%'];

const QUOTE_SCHEMA = {
    type: 'object',
    required: ['line_items', 'exclusions', 'payment_milestones', 'client_message'],
    properties: {
        line_items: {
            type: 'array',
            items: {
                type: 'object',
                required: ['section', 'description', 'qty', 'unit', 'rate', 'often_missed'],
                properties: {
                    section: { type: 'string' },
                    description: { type: 'string' },
                    qty: { type: 'number' },
                    unit: { type: 'string', enum: QUOTE_UNITS },
                    rate: { type: 'number' },
                    often_missed: { type: 'boolean' },
                },
                additionalProperties: false,
            },
        },
        exclusions: { type: 'array', items: { type: 'string' } },
        payment_milestones: { type: 'array', items: { type: 'string' } },
        client_message: { type: 'string' },
    },
    additionalProperties: false,
};

export const MAX_LINE_ITEMS = 24;
const clipText = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const toNumber = (value, max) => {
    const n = typeof value === 'number' ? value : parseFloat(String(value ?? '').replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n * 100) / 100, max) : 0;
};

// Cleans the AI's line items. Anything odd (missing description, negative
// numbers, unknown unit) is fixed or dropped here, never trusted.
export function normalizeLineItems(value) {
    if (!Array.isArray(value)) return [];
    return value
        .filter(item => item && typeof item === 'object')
        .map(item => {
            const unit = QUOTE_UNITS.includes(String(item.unit).trim().toLowerCase()) ? String(item.unit).trim().toLowerCase() : 'each';
            return {
                section: clipText(item.section, 40) || 'Work',
                description: clipText(item.description, 140),
                qty: toNumber(item.qty, 100000) || (unit === '%' ? 0 : 1),
                unit,
                rate: unit === '%' ? 0 : toNumber(item.rate, 1000000),
                often_missed: item.often_missed === true,
            };
        })
        .filter(item => item.description)
        .slice(0, MAX_LINE_ITEMS);
}

export class AiError extends Error {
    constructor(message, { retryable = true } = {}) {
        super(message);
        this.retryable = retryable; // true = another provider may still succeed in time
    }
}

export function normalize(payload) {
    const list = value => (Array.isArray(value) ? value.map(String).map(s => s.trim()).filter(Boolean) : []);
    const lineItems = normalizeLineItems(payload?.line_items);
    const result = {
        // A quote's deliverables are its line items, so history, previews and
        // older screens still have a list to show.
        deliverables: lineItems.length ? lineItems.map(item => item.description) : list(payload?.deliverables),
        exclusions: list(payload?.exclusions),
        payment_milestones: list(payload?.payment_milestones),
        client_message: typeof payload?.client_message === 'string' ? payload.client_message : '',
    };
    if (lineItems.length) result.line_items = lineItems;
    return result;
}

// A result with nothing in it is a failure, not a scope.
export function isUsable(result) {
    return result.deliverables.length > 0 && result.client_message.trim().length > 0;
}

export async function generateWithAnthropic(input, { fetchImpl = fetch, timeoutMs } = {}) {
    const quote = isQuoteMode(input);
    timeoutMs ??= quote ? 24000 : 20000;
    const apiKey = env('ANTHROPIC_API_KEY');
    if (!apiKey) throw new AiError('Anthropic is not configured.');
    let response;
    try {
        response = await fetchImpl('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({
                model: env('ANTHROPIC_MODEL') || 'claude-sonnet-4-6',
                max_tokens: quote ? 3000 : 1400,
                system: quote ? QUOTE_SYSTEM_PROMPT : SYSTEM_PROMPT,
                messages: [{ role: 'user', content: quote ? quoteUserPrompt(input) : userPrompt(input) }],
                output_config: { format: { type: 'json_schema', schema: quote ? QUOTE_SCHEMA : SCHEMA } },
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        // A timeout has used up the time Netlify gives the function; don't try Make after it.
        const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
        throw new AiError(timedOut ? 'Anthropic timed out.' : 'Anthropic could not be reached.', { retryable: !timedOut });
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new AiError(`Anthropic error ${response.status}: ${data?.error?.type || 'unknown'}`);
    const text = (data?.content || []).filter(block => block.type === 'text').map(block => block.text).join('');
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new AiError('Anthropic returned text that was not JSON.'); }
    const result = normalize(parsed);
    if (!isUsable(result)) throw new AiError('Anthropic returned an empty scope.');
    return result;
}

export async function generateWithMake(input, { fetchImpl = fetch, timeoutMs = 25000, user } = {}) {
    const webhookUrl = env('MAKE_WEBHOOK_URL');
    if (!webhookUrl) throw new AiError('Make is not configured.', { retryable: false });
    const response = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            ...input,
            // Shared secret checked by the Make scenario's filter.
            key: env('MAKE_SCENARIO_KEY'),
            user_email: user?.email,
            user_id: user?.id,
        }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await response.text();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new AiError('Make returned text that was not JSON.', { retryable: false }); }
    const payload = Array.isArray(parsed) ? parsed[0] || {} : parsed;
    // The scenario's error route answers 200 with {"status":"error","message":...}.
    if (!response.ok || payload?.error || payload?.status === 'error') {
        const message = typeof payload?.error === 'string' ? payload.error : payload?.message;
        throw new AiError(message || 'Make could not generate a scope.', { retryable: false });
    }
    const result = normalize(payload);
    if (!isUsable(result)) throw new AiError('Make returned an empty scope.', { retryable: false });
    return result;
}

// Returns { result, provider }. Throws AiError when no provider succeeded.
export async function generateScope(input, { fetchImpl = fetch, user } = {}) {
    if (env('ANTHROPIC_API_KEY')) {
        try {
            return { result: await generateWithAnthropic(input, { fetchImpl }), provider: 'anthropic' };
        } catch (error) {
            console.error('Anthropic generation failed:', error.message);
            if (!error.retryable || !env('MAKE_WEBHOOK_URL')) throw error;
            return { result: await generateWithMake(input, { fetchImpl, timeoutMs: 15000, user }), provider: 'make_fallback' };
        }
    }
    return { result: await generateWithMake(input, { fetchImpl, user }), provider: 'make' };
}

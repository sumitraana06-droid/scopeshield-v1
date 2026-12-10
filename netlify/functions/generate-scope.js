import { verifyRequestOrigin } from '@netlify/identity';
import { json } from '../lib/security.js';

const FIELD_LIMITS = {
  mode: 40,
  tone: 100,
  language: 100,
  client_name: 500,
  price: 100,
  timeline: 500,
  payment_split: 500,
  notes: 5000,
};

const LIST_FIELDS = ['deliverables', 'exclusions', 'payment_milestones'];

function unwrapScope(value) {
  for (let depth = 0; depth < 5; depth++) {
    if (typeof value === 'string') {
      value = JSON.parse(value);
    } else if (Array.isArray(value) && value.length === 1) {
      [value] = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (value.error || Object.hasOwn(value, 'client_message') || LIST_FIELDS.some(field => Object.hasOwn(value, field))) {
        return value;
      }
      value = value.body ?? value.data ?? value.result;
    } else {
      break;
    }
  }
  return null;
}

function normalizeList(value) {
  const items = typeof value === 'string' ? value.split(/\r?\n/) : value;
  return Array.isArray(items)
    ? items.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean)
    : [];
}

export default async (request) => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });

  try {
    if (request.headers.has('origin')) verifyRequestOrigin(request);
  } catch {
    return json({ error: 'Cross-origin request refused.' }, 403);
  }

  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json({ error: 'Send an application/json request.' }, 415);
  }

  let submitted;
  try {
    const body = await request.arrayBuffer();
    if (body.byteLength > 48_000) return json({ error: 'Scope request is too large.' }, 413);
    submitted = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json({ error: 'Invalid JSON request.' }, 400);
  }
  if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) {
    return json({ error: 'Send a JSON object.' }, 400);
  }

  const payload = {};
  for (const [field, limit] of Object.entries(FIELD_LIMITS)) {
    const value = submitted[field] ?? '';
    if (typeof value !== 'string' || value.length > limit) return json({ error: 'Invalid scope fields.' }, 400);
    payload[field] = value;
  }
  if (!payload.notes.trim()) return json({ error: 'Job site notes are required.' }, 400);

  let webhook;
  try {
    webhook = new URL(globalThis.Netlify?.env?.get('MAKE_WEBHOOK_URL') || process.env.MAKE_WEBHOOK_URL);
    if (webhook.protocol !== 'https:' || webhook.username || webhook.password) throw new Error();
  } catch {
    return json({ error: 'Scope generation is not configured.' }, 503);
  }

  try {
    const upstream = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(25_000),
    });
    if (!upstream.ok) return json({ error: 'Scope generation service could not complete the request. Try again.' }, 502);
    const scope = unwrapScope(await upstream.json());
    if (scope?.error) return json({ error: 'Scope generation service could not complete the request. Try again.' }, 502);
    if (!scope) return json({ error: 'Invalid scope response.' }, 502);

    return json({
      ...Object.fromEntries(LIST_FIELDS.map(field => [field, normalizeList(scope[field])])),
      client_message: typeof scope.client_message === 'string' ? scope.client_message.trim() : '',
    });
  } catch {
    return json({ error: 'Scope generation failed. Try again.' }, 502);
  }
};

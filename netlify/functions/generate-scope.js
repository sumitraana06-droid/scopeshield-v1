import { getIdentityConfig, verifyRequestOrigin } from '@netlify/identity';
import accessRequired from '../../public/access-required.json' with { type: 'json' };
import { json, PREMIUM_ROLE } from '../lib/security.js';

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

export default async (request, context) => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });

  const token = context.cookies.get('nf_jwt');
  if (!token) return json(accessRequired, 401);

  try {
    verifyRequestOrigin(request);
  } catch {
    return json({ error: 'Cross-origin request refused.' }, 403);
  }

  try {
    const { url } = getIdentityConfig();
    const identity = await fetch(`${url}/user`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (identity.status === 401 || identity.status === 403 || identity.status === 404) {
      return json({ error: 'Sign in again to generate a scope.' }, 401);
    }
    if (!identity.ok) return json({ error: 'Sign-in verification unavailable.' }, 503);

    const account = await identity.json();
    if (!account.id || !account.confirmed_at) return json({ error: 'Verify your email before continuing.' }, 403);
    const roles = account.app_metadata?.roles;
    if (!Array.isArray(roles) || !roles.includes(PREMIUM_ROLE)) {
      return json({ error: 'Premium access is required.' }, 403);
    }
  } catch {
    return json({ error: 'Sign-in verification unavailable.' }, 503);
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
    webhook = new URL(process.env.MAKE_WEBHOOK_URL);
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
    const scope = unwrapScope(await upstream.json());
    if (scope?.error) {
      const detail = typeof scope.error === 'string' ? scope.error : scope.error?.message ?? scope.message;
      const message = typeof detail === 'string' ? detail.replace(/https?:\/\/\S+/gi, '[URL]').trim().slice(0, 300) : '';
      return json({ error: message || 'Scope generation failed. Try again.' }, 502);
    }
    if (!upstream.ok) return json({ error: 'Scope generation failed. Try again.' }, 502);
    if (!scope) return json({ error: 'Invalid scope response.' }, 502);

    return json({
      ...Object.fromEntries(LIST_FIELDS.map(field => [field, normalizeList(scope[field])])),
      client_message: typeof scope.client_message === 'string' ? scope.client_message.trim() : '',
    });
  } catch {
    return json({ error: 'Scope generation failed. Try again.' }, 502);
  }
};

import { getIdentityConfig, verifyRequestOrigin } from '@netlify/identity';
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

export default async (request, context) => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });

  try {
    verifyRequestOrigin(request);
  } catch {
    return json({ error: 'Cross-origin request refused.' }, 403);
  }

  const token = context.cookies.get('nf_jwt');
  if (!token) return json({ error: 'Sign in to generate a scope.' }, 401);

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
    webhook = new URL(Netlify.env.get('MAKE_WEBHOOK_URL'));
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
    if (!upstream.ok) return json({ error: 'Scope generation failed. Try again.' }, 502);
    const envelope = await upstream.json();
    const scope = typeof envelope === 'string' ? JSON.parse(envelope) : envelope;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
      return json({ error: 'Invalid scope response.' }, 502);
    }
    return json(scope);
  } catch {
    return json({ error: 'Scope generation failed. Try again.' }, 502);
  }
};

import {
  consumePackCredit,
  getVerifiedUser,
  publicAccess,
  resolveAccess,
  updateEntitlement,
} from "../lib/entitlements.js";

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 12;
const ipHits = new Map();

// What someone who has not paid gets back. Everything else stays on the server.
const PREVIEW_DELIVERABLES = 2;
const PREVIEW_EXCLUSIONS = 1;

const FIELD_LIMITS = {
  mode: 40,
  tone: 40,
  language: 40,
  client_name: 200,
  price: 60,
  timeline: 120,
  payment_split: 120,
  notes: 5000,
};

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function getClientIp(request, context) {
  return (
    request.headers.get("x-nf-client-connection-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    context?.ip ||
    "unknown"
  );
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = ipHits.get(ip);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    ipHits.set(ip, { windowStart: now, count: 1 });
    return false;
  }

  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    return true;
  }

  entry.count += 1;
  return false;
}

function cleanInput(body) {
  const clean = {};
  for (const [field, max] of Object.entries(FIELD_LIMITS)) {
    const value = body?.[field];
    clean[field] = typeof value === "string" ? value.slice(0, max) : "";
  }
  return clean;
}

function toPreview(result) {
  return {
    deliverables: result.deliverables.slice(0, PREVIEW_DELIVERABLES),
    exclusions: result.exclusions.slice(0, PREVIEW_EXCLUSIONS),
    payment_milestones: [],
    client_message: "",
    locked: true,
    hidden: {
      deliverables: Math.max(0, result.deliverables.length - PREVIEW_DELIVERABLES),
      exclusions: Math.max(0, result.exclusions.length - PREVIEW_EXCLUSIONS),
      payment_milestones: result.payment_milestones.length,
      client_message: Boolean(result.client_message),
    },
  };
}

async function refundPackCredit(email) {
  try {
    await updateEntitlement(email, (record) => {
      record.packCredits = Math.max(0, Number(record.packCredits) || 0) + 1;
      return record;
    });
  } catch {
    // Best effort; a failed refund is logged by Netlify and can be fixed by hand.
    console.error("Could not refund pack credit for", email);
  }
}

export default async (request, context) => {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
  }

  const clientIp = getClientIp(request, context);
  if (isRateLimited(clientIp)) {
    return jsonResponse(
      { error: "Too many scope requests right now. Please wait a few minutes and try again." },
      429,
      { "Retry-After": "600" }
    );
  }

  const webhookUrl =
    (typeof Netlify !== "undefined" && Netlify.env?.get("MAKE_WEBHOOK_URL")) ||
    process.env.MAKE_WEBHOOK_URL;

  if (!webhookUrl) {
    return jsonResponse({ error: "Webhook URL is not configured." }, 500);
  }

  let body;
  try {
    body = cleanInput(await request.json());
  } catch {
    return jsonResponse({ error: "Invalid JSON request body." }, 400);
  }
  if (!body.notes.trim()) {
    return jsonResponse({ error: "Add some job site notes first." }, 400);
  }

  const user = await getVerifiedUser(request);
  let access;
  try {
    access = await resolveAccess(user);
  } catch {
    return jsonResponse({ error: "Could not check your account right now. Please try again." }, 503);
  }

  // Reserve a 5-pack credit before generating, so two tabs can't both spend
  // the last one. It is refunded if generation fails.
  let fullAccess = access.plan === "subscription";
  let creditReserved = false;
  if (access.plan === "pack") {
    try {
      const left = await consumePackCredit(user.email);
      if (left !== null) {
        fullAccess = true;
        creditReserved = true;
        access = { ...access, credits: left, plan: left > 0 ? "pack" : "none" };
      } else {
        access = { ...access, credits: 0, plan: "none" };
      }
    } catch {
      return jsonResponse({ error: "Could not check your account right now. Please try again." }, 503);
    }
  }

  const failed = async (message, status) => {
    if (creditReserved) {
      await refundPackCredit(user.email);
      access = { ...access, credits: access.credits + 1, plan: "pack" };
    }
    return jsonResponse({ error: message, access: publicAccess(access) }, status);
  };

  try {
    const upstreamResponse = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...body,
        preview_mode: !fullAccess,
        user_email: user?.email,
        user_id: user?.id,
      }),
      signal: AbortSignal.timeout(25000),
    });

    const rawText = await upstreamResponse.text();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return await failed("Could not generate a scope. Please try again.", 502);
    }

    if (!upstreamResponse.ok || parsed?.error) {
      return await failed(
        typeof parsed?.error === "string" && parsed.error.trim()
          ? parsed.error
          : "Could not generate a scope. Please try again.",
        upstreamResponse.ok ? 400 : 502
      );
    }

    const payload = Array.isArray(parsed) ? parsed[0] || {} : parsed;
    const normalized = {
      deliverables: Array.isArray(payload.deliverables) ? payload.deliverables.map(String) : [],
      exclusions: Array.isArray(payload.exclusions) ? payload.exclusions.map(String) : [],
      payment_milestones: Array.isArray(payload.payment_milestones)
        ? payload.payment_milestones.map(String)
        : [],
      client_message:
        typeof payload.client_message === "string" ? payload.client_message : "",
    };

    const result = fullAccess ? { ...normalized, locked: false } : toPreview(normalized);
    return jsonResponse({ ...result, access: publicAccess(access) });
  } catch {
    return await failed("Could not generate a scope. Please try again.", 502);
  }
};

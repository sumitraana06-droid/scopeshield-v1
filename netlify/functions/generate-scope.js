import {
  MONTHLY_NEW_SCOPES,
  TOPUP_SIZE,
  consumeNewScope,
  consumePackCredit,
  getVerifiedUser,
  publicAccess,
  refundNewScope,
  resolveAccess,
  updateEntitlement,
} from "../lib/entitlements.js";
import { saveScope } from "../lib/history.js";
import { FREE_SCOPES, returnFreeScope, useFreeScope } from "../lib/trial.js";
import { generateScope } from "../lib/ai.js";
import { track } from "../lib/metrics.js";
import { LIMITS, clientIp, hit, tooMany } from "../lib/ratelimit.js";

// What someone who has not paid gets back. Everything else stays on the server.
const PREVIEW_DELIVERABLES = 2;
const PREVIEW_EXCLUSIONS = 1;
const PREVIEW_LINE_ITEMS = 3;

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

function cleanInput(body) {
  const clean = {};
  for (const [field, max] of Object.entries(FIELD_LIMITS)) {
    const value = body?.[field];
    clean[field] = typeof value === "string" ? value.slice(0, max) : "";
  }
  return clean;
}

export function toPreview(result) {
  const lineItems = Array.isArray(result.line_items) ? result.line_items : [];
  if (lineItems.length) {
    // A quote preview: the first few priced items, then only counts. The rest
    // of the items, rates and totals never leave the server.
    const shown = lineItems.slice(0, PREVIEW_LINE_ITEMS);
    const rest = lineItems.slice(PREVIEW_LINE_ITEMS);
    return {
      line_items: shown,
      deliverables: shown.map((item) => item.description),
      exclusions: result.exclusions.slice(0, PREVIEW_EXCLUSIONS),
      payment_milestones: [],
      client_message: "",
      locked: true,
      hidden: {
        line_items: rest.length,
        often_missed: rest.filter((item) => item.often_missed).length,
        deliverables: 0,
        exclusions: Math.max(0, result.exclusions.length - PREVIEW_EXCLUSIONS),
        payment_milestones: result.payment_milestones.length,
        client_message: Boolean(result.client_message),
      },
    };
  }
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

  const ip = clientIp(request, context);
  const ipLimit = await hit("generate-ip", ip, LIMITS.generateIp);
  if (!ipLimit.allowed) {
    return tooMany(ipLimit.retryAfter, "Too many scope requests from this network. Please wait a few minutes and try again.");
  }

  const configured =
    (typeof Netlify !== "undefined" && (Netlify.env?.get("ANTHROPIC_API_KEY") || Netlify.env?.get("MAKE_WEBHOOK_URL"))) ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.MAKE_WEBHOOK_URL;

  if (!configured) {
    return jsonResponse({ error: "Scope generation is not configured." }, 500);
  }

  let body;
  let aiConsent = false;
  try {
    const raw = await request.json();
    aiConsent = raw?.ai_consent === true;
    body = cleanInput(raw);
  } catch {
    return jsonResponse({ error: "Invalid JSON request body." }, 400);
  }
  // App Store guideline 5.1.2(i): ask before sending anything to a third-party
  // AI. The page asks once and sends ai_consent: true from then on.
  if (!aiConsent) {
    return jsonResponse(
      { error: "Please allow BuildOath Quotes to send your notes to our AI provider first.", code: "ai_consent_required" },
      428
    );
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

  // Generating needs a free account: no AI call is made for visitors who
  // aren't signed in. New accounts get FREE_SCOPES full scopes.
  if (!user) {
    return jsonResponse({
      error: `Create a free account to generate scopes. New accounts get ${FREE_SCOPES} full scopes free.`,
      code: "signup_required",
      access: publicAccess(access),
    }, 401);
  }
  if (!access.verified) {
    return jsonResponse({
      error: "Confirm your email first: open the link we sent you, then try again.",
      code: "verify_required",
      access: publicAccess(access),
    }, 403);
  }

  // Per-account hourly limit.
  const paid = access.plan === "subscription" || access.plan === "pack" || access.freeLeft > 0;
  const personLimit = await hit(paid ? "generate-paid" : "generate-free", user.id, paid ? LIMITS.generatePaid : LIMITS.generateFree);
  if (!personLimit.allowed) {
    const minutes = Math.ceil(personLimit.retryAfter / 60);
    return tooMany(personLimit.retryAfter, `You've reached the hourly limit. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
  }

  // Reserve a free scope or a 5-pack credit before generating, so two tabs
  // can't both spend the last one. It is given back if generation fails.
  let fullAccess = access.plan === "subscription";
  let creditReserved = false;
  let freeReserved = false;
  let newScopeSpent = null;

  // Premium monthly: change orders are unlimited; New Scopes come out of the
  // month's allowance, then top-up credits. When both are gone, stop before
  // calling the AI and offer a top-up.
  const isChangeOrder = body.mode === "Change Order";
  if (access.plan === "subscription" && !isChangeOrder) {
    try {
      newScopeSpent = await consumeNewScope(user.email);
    } catch {
      return jsonResponse({ error: "Could not check your account right now. Please try again." }, 503);
    }
    if (!newScopeSpent) {
      context?.waitUntil?.(track("monthly_limit_hit"));
      const resets = access.resetsAt
        ? new Date(access.resetsAt).toLocaleDateString("en-CA", { month: "long", day: "numeric", timeZone: "UTC" })
        : "next billing month";
      return jsonResponse({
        error: `You've used all ${MONTHLY_NEW_SCOPES} New Scopes for this month. Add ${TOPUP_SIZE} more for $5 CAD, or wait until ${resets}. Change orders are still unlimited.`,
        code: "monthly_limit_reached",
        access: publicAccess({ ...access, monthlyLeft: 0, monthlyUsed: MONTHLY_NEW_SCOPES, topupCredits: 0, credits: 0 }),
      }, 402);
    }
    access = {
      ...access,
      monthlyLeft: newScopeSpent.monthlyLeft,
      monthlyUsed: MONTHLY_NEW_SCOPES - newScopeSpent.monthlyLeft,
      topupCredits: newScopeSpent.topupCredits,
      credits: newScopeSpent.credits,
    };
  }
  if (!fullAccess && access.freeLeft > 0) {
    try {
      const left = await useFreeScope(user.email);
      if (left !== null) {
        fullAccess = true;
        freeReserved = true;
        access = { ...access, freeLeft: left };
      } else {
        access = { ...access, freeLeft: 0 };
      }
    } catch {
      return jsonResponse({ error: "Could not check your account right now. Please try again." }, 503);
    }
  }
  if (!fullAccess && access.plan === "pack") {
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
    if (freeReserved) {
      await returnFreeScope(user.email);
      access = { ...access, freeLeft: access.freeLeft + 1 };
    }
    if (creditReserved) {
      await refundPackCredit(user.email);
      access = { ...access, credits: access.credits + 1, plan: "pack" };
    }
    if (newScopeSpent) {
      await refundNewScope(user.email, newScopeSpent);
      if (newScopeSpent.source === "monthly") access = { ...access, monthlyLeft: access.monthlyLeft + 1, monthlyUsed: access.monthlyUsed - 1 };
      if (newScopeSpent.source === "topup") access = { ...access, topupCredits: access.topupCredits + 1 };
      if (newScopeSpent.source === "pack") access = { ...access, credits: access.credits + 1 };
    }
    return jsonResponse({ error: message, access: publicAccess(access) }, status);
  };

  try {
    let generated;
    try {
      generated = await generateScope(body, { user });
    } catch (error) {
      context?.waitUntil?.(track("generate_failed"));
      console.error("Scope generation failed:", error?.message);
      return await failed("Could not generate a scope. Please try again, or shorten your notes.", 502);
    }
    const normalized = generated.result;
    context?.waitUntil?.(Promise.all([
      track(freeReserved ? "generate_free" : fullAccess ? "generate_full" : "generate_preview"),
      track(`ai:${generated.provider}`),
    ]));

    const result = fullAccess ? { ...normalized, locked: false } : toPreview(normalized);
    let historyId = null;
    if (fullAccess && user) {
      try {
        historyId = (await saveScope(user.id, body, normalized)).id;
      } catch (error) {
        console.error("Could not save scope history", error?.message);
      }
    }
    return jsonResponse({
      ...result,
      historyId,
      usedFree: freeReserved,
      usedNewScope: newScopeSpent?.source || null,
      access: publicAccess(access),
    });
  } catch {
    return await failed("Could not generate a scope. Please try again.", 502);
  }
};

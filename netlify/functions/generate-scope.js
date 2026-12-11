const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 12;
const ipHits = new Map();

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

export default async (request, context) => {
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  const clientIp = getClientIp(request, context);
  if (isRateLimited(clientIp)) {
    return new Response(
      JSON.stringify({
        error: "Too many scope requests right now. Please wait a few minutes and try again.",
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "600",
        },
      }
    );
  }

  const webhookUrl =
    (typeof Netlify !== "undefined" && Netlify.env?.get("MAKE_WEBHOOK_URL")) ||
    process.env.MAKE_WEBHOOK_URL;

  if (!webhookUrl) {
    return new Response(JSON.stringify({ error: "Webhook URL is not configured." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON request body." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const authUser = context?.clientContext?.user || null;
  const isAuthenticated = Boolean(authUser);

  try {
    const upstreamResponse = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...body,
        preview_mode: !isAuthenticated,
        user_email: typeof authUser?.email === "string" ? authUser.email : undefined,
        user_id: typeof authUser?.sub === "string" ? authUser.sub : undefined,
      }),
    });

    const rawText = await upstreamResponse.text();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return new Response(
        JSON.stringify({ error: "Could not generate a scope. Please try again." }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }

    if (!upstreamResponse.ok || parsed?.error) {
      return new Response(
        JSON.stringify({
          error:
            typeof parsed?.error === "string" && parsed.error.trim()
              ? parsed.error
              : "Could not generate a scope. Please try again.",
        }),
        {
          status: upstreamResponse.ok ? 400 : upstreamResponse.status,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    const payload = Array.isArray(parsed) ? parsed[0] || {} : parsed;
    const normalized = {
      deliverables: Array.isArray(payload.deliverables) ? payload.deliverables : [],
      exclusions: Array.isArray(payload.exclusions) ? payload.exclusions : [],
      payment_milestones: Array.isArray(payload.payment_milestones)
        ? payload.payment_milestones
        : [],
      client_message:
        typeof payload.client_message === "string" ? payload.client_message : "",
    };

    return new Response(JSON.stringify(normalized), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return new Response(
      JSON.stringify({ error: "Could not generate a scope. Please try again." }),
      { status: 502, headers: { "Content-Type": "application/json" } }
    );
  }
};
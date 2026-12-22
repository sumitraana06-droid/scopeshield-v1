// The contractor's Groundproof badge, printed on scopes, change orders and invoices.
//
// The contractor pastes a badge code from their claimed Groundproof profile into
// Business details. When a document is created we ask Groundproof once for the
// badge and keep a snapshot on the document, dated, so the document always shows
// what was true when it was sent. Only the code's owner can create one, so a
// contractor cannot show another company's badge. If Groundproof is slow or
// down, the document is sent without a badge; nothing else changes.

// Public values: the same address and publishable key the Groundproof web app ships to every browser.
const GP_URL = process.env.GROUNDPROOF_SUPABASE_URL || 'https://nkblgloeubpocujbvxbe.supabase.co';
const GP_KEY = process.env.GROUNDPROOF_PUBLISHABLE_KEY || 'sb_publishable_2reF9pDrlNeNsLePNAMrTQ_Zp3_MIvt';

export const BADGE_CODE = /^gpb_[0-9a-f]{24}$/;

const LABELS = {
    business_number: 'Business number',
    wsib_clearance: 'WSIB clearance',
    insurance: 'Liability insurance',
    hcra_licence: 'HCRA licence',
};

// Turns Groundproof's answer into the small snapshot stored on a document.
export function badgeSnapshot(data, now = new Date()) {
    if (!data || typeof data !== 'object' || !data.badges?.claimed) return null;
    const url = typeof data.profile_url === 'string' && /^https:\/\/[^\s]+$/.test(data.profile_url) ? data.profile_url.slice(0, 300) : null;
    if (!url) return null;
    const checks = (Array.isArray(data.badges.checks) ? data.badges.checks : [])
        .filter(c => c && LABELS[c.kind])
        .map(c => ({
            kind: c.kind,
            label: LABELS[c.kind],
            ...(typeof c.expires_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.expires_on) ? { expiresOn: c.expires_on } : {}),
        }));
    return {
        name: String(data.legal_name || '').slice(0, 160),
        profileUrl: url,
        checks,
        asOf: now.toISOString().slice(0, 10),
    };
}

export async function fetchBadge(code, { fetchImpl = fetch, timeoutMs = 2500 } = {}) {
    if (!BADGE_CODE.test(String(code || ''))) return null;
    try {
        const res = await fetchImpl(`${GP_URL}/rest/v1/rpc/gp_profile_badge`, {
            method: 'POST',
            headers: { apikey: GP_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_token: code }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        return badgeSnapshot(await res.json());
    } catch {
        return null;
    }
}

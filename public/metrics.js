// BuildOath Quotes page counter: one anonymous count per page per browser session.
// No cookies and no identifiers; only the page type and where the visit came from.
(function () {
    var KNOWN = ['google', 'bing', 'facebook', 'instagram', 'reddit', 'youtube', 'tiktok', 'linkedin', 'x', 'chatgpt', 'email'];
    function source() {
        try {
            var utm = (new URLSearchParams(location.search).get('utm_source') || '').toLowerCase();
            if (KNOWN.indexOf(utm) !== -1) return utm;
            if (/ScopeShieldApp/i.test(navigator.userAgent)) return 'app';
            var ref = document.referrer ? new URL(document.referrer).hostname.replace(/^www\./, '') : '';
            if (!ref) return 'direct';
            if (ref === location.hostname) return 'internal';
            var map = { 'google.': 'google', 'bing.com': 'bing', 'facebook.com': 'facebook', 'fb.com': 'facebook', 'instagram.com': 'instagram', 'reddit.com': 'reddit', 'youtube.com': 'youtube', 'tiktok.com': 'tiktok', 'linkedin.com': 'linkedin', 't.co': 'x', 'x.com': 'x', 'twitter.com': 'x', 'chatgpt.com': 'chatgpt', 'mail.': 'email' };
            for (var key in map) if (ref.indexOf(key) !== -1) return map[key];
            return 'other';
        } catch (e) { return 'other'; }
    }
    function send(name, src) {
        try {
            var body = JSON.stringify({ name: name, source: src });
            if (navigator.sendBeacon) navigator.sendBeacon('/api/event', new Blob([body], { type: 'text/plain' }));
            else fetch('/api/event', { method: 'POST', body: body, keepalive: true });
        } catch (e) {}
    }
    window.scopeShieldTrack = function (name) { send(name); };
    var page = document.documentElement.getAttribute('data-page') || 'visit';
    var key = 'ssCounted:' + page + ':' + location.pathname;
    try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch (e) {}
    send(page, source());
})();

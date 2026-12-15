import {
    acceptInvite, getUser, handleAuthCallback, login, logout, onAuthChange,
    refreshSession, updateUser,
} from '@netlify/identity';

const form = document.getElementById('accountForm');
const email = document.getElementById('accountEmail');
const password = document.getElementById('accountPassword');
const status = document.getElementById('accountStatus');
const signIn = document.getElementById('signIn');
const signUp = document.getElementById('signUp');
const signOut = document.getElementById('signOut');
const reset = document.getElementById('resetPassword');
const checkout = document.getElementById('checkoutOptions');
let callback;
let currentUser = null;
// A link from one of our account emails: /#set-password=<token>
const setPasswordToken = (/[#&]set-password=([A-Za-z0-9_-]{40,60})/.exec(location.hash) || [])[1] || null;
let settingPassword = Boolean(setPasswordToken);
const hint = document.getElementById('authModeHint');

async function postJson(url, body) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
}

function showSetPasswordForm() {
    form.hidden = false;
    signOut.hidden = true;
    checkout.hidden = true;
    document.getElementById('accountEmailField').hidden = true;
    document.getElementById('accountPasswordField').hidden = false;
    email.required = false;
    password.required = true;
    password.autocomplete = 'new-password';
    password.minLength = 8;
    password.placeholder = 'At least 8 characters';
    signIn.textContent = 'Save password & sign in';
    signUp.hidden = reset.hidden = true;
    const paidNote = document.getElementById('alreadyPaidAccountNotice');
    if (paidNote) paidNote.hidden = true;
    status.textContent = 'Almost done: choose a password for your ScopeShield account.';
    if (hint) hint.textContent = 'You will be signed in as soon as you save it.';
    password.focus();
}

function readJwtCookie() {
    const match = /(?:^|;\s*)nf_jwt=([^;]+)/.exec(document.cookie);
    if (!match) return null;
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

// Used by the page to send the login session with each request. The server
// checks the token with Netlify Identity before trusting it.
window.scopeShieldAuth = {
    signedIn: false,
    // Used after the account is deleted: forget the session on this device.
    async signOutLocal(message) {
        try { await logout(); } catch {}
        document.cookie = 'nf_jwt=; Max-Age=0; path=/';
        renderAccount(null, message);
    },
    get settingPassword() { return settingPassword; },
    // The business profile (company, contact, province) lives on the account
    // so it follows the contractor to every device. Display data only: it
    // never decides access.
    getProfile() {
        const profile = currentUser?.userMetadata?.scopeshield_profile;
        return profile && typeof profile === 'object' ? profile : null;
    },
    async saveProfile(profile) {
        if (!currentUser) return false;
        const updated = await updateUser({ data: { scopeshield_profile: profile } });
        if (updated) currentUser = updated;
        return true;
    },
    async getToken() {
        if (!currentUser) return null;
        try { await refreshSession(); } catch {}
        return readJwtCookie();
    },
};

function describePlan(access) {
    if (access?.tester) return 'Tester pass: Premium for 7 days';
    if (access?.plan === 'subscription') return 'Premium access active';
    if (access?.plan === 'pack') return `5-Pack: ${access.credits} of ${access.packSize} scopes left`;
    return 'Signed in';
}

// The page reports what the server says this account has paid for.
window.addEventListener('scope:plan', event => {
    const access = event.detail;
    if (!currentUser || callback || !currentUser.confirmedAt) return;
    const paid = access?.plan === 'subscription' || access?.plan === 'pack';
    checkout.hidden = paid;
    status.textContent = `${describePlan(access)} · ${currentUser.email}`;
});

function renderAccount(user, message) {
    const verified = Boolean(user?.confirmedAt);
    currentUser = user && !callback ? user : null;
    window.scopeShieldAuth.signedIn = Boolean(currentUser);
    window.scopeShieldAuth.email = currentUser?.email || '';
    email.required = !callback;
    document.getElementById('accountEmailField').hidden = Boolean(callback);
    password.autocomplete = callback ? 'new-password' : 'current-password';
    password.minLength = callback ? 8 : 0;
    signIn.textContent = callback ? 'Set password' : 'Sign in';
    signUp.hidden = reset.hidden = Boolean(callback);
    form.hidden = Boolean(user && !callback);
    signOut.hidden = !user || Boolean(callback);
    checkout.hidden = !verified || Boolean(callback);
    status.textContent = message ?? (callback ? 'Choose a new password to continue.'
        : !user ? 'Create a free account to get 3 full scopes free, or sign in.'
        : !verified ? 'Confirm your email before purchasing premium access.'
        : `Signed in · ${user.email}`);
    window.dispatchEvent(new CustomEvent('scope:access', { detail: { userId: currentUser ? currentUser.id : null } }));
    if (currentUser) window.dispatchEvent(new CustomEvent('scope:profile', { detail: window.scopeShieldAuth.getProfile() }));
}

async function runAction(action, failureMessage) {
    for (const button of [signIn, signUp, signOut, reset]) button.disabled = true;
    try {
        await action();
    } catch (error) {
        // null: show the server's own explanation
        status.textContent = failureMessage ?? (error?.message || 'Something went wrong. Please try again.');
    } finally {
        for (const button of [signIn, signUp, signOut, reset]) button.disabled = false;
    }
}

form.addEventListener('submit', event => {
    event.preventDefault();
    const creating = event.submitter === signUp;

    if (settingPassword) {
        void runAction(async () => {
            if (password.value.length < 8) {
                status.textContent = 'Use a password with at least 8 characters.';
                return;
            }
            const { email: accountEmail } = await postJson('/api/auth/complete', { token: setPasswordToken, password: password.value });
            const user = await login(accountEmail, password.value);
            settingPassword = false;
            history.replaceState(null, '', location.pathname + location.search);
            form.reset();
            renderAccount(user, `Password saved. You're signed in · ${user.email}`);
        }, null);
        return;
    }

    if (creating) {
        // Email first: we send a link, they choose a password from it.
        if (!email.reportValidity()) return;
        void runAction(async () => {
            const { message } = await postJson('/api/auth/start', { email: email.value.trim(), intent: 'signup' });
            status.textContent = message;
        }, null);
        return;
    }

    void runAction(async () => {
        if (callback && password.value.length < 8) {
            status.textContent = 'Use a password with at least 8 characters.';
            return;
        }
        let user;
        if (callback) {
            user = callback.type === 'invite'
                ? await acceptInvite(callback.token, password.value)
                : await updateUser({ password: password.value });
            callback = undefined;
        } else {
            user = await login(email.value.trim(), password.value);
        }
        form.reset();
        renderAccount(user);
    }, 'That email and password did not match. Try again, or tap "Forgot password?" to get a reset link.');
});

reset.addEventListener('click', () => {
    if (!email.reportValidity()) return;
    void runAction(async () => {
        const { message } = await postJson('/api/auth/start', { email: email.value.trim(), intent: 'reset' });
        status.textContent = message;
    }, null);
});

signOut.addEventListener('click', () => {
    void runAction(async () => {
        await logout();
        renderAccount(null);
    }, 'Could not sign out. Try again.');
});

// If the app is already open when the email link is tapped, only the #hash
// changes; reload so the set-password form takes over.
window.addEventListener('hashchange', () => {
    if (/[#&]set-password=/.test(location.hash) && !settingPassword) location.reload();
});

if (settingPassword) {
    renderAccount(null);
    showSetPasswordForm();
    document.getElementById('accountHeading')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
} else {
    try {
        // Older links sent by Netlify (confirmation, recovery, invite) still work.
        const result = await handleAuthCallback();
        if (result?.type === 'invite' || result?.type === 'recovery') callback = result;
        renderAccount(result?.user ?? await getUser());
    } catch {
        renderAccount(null, 'This account link could not be used. Sign in or request a new password link.');
    }
}

onAuthChange((event, user) => {
    if (event === 'token_refresh' || event === 'logout') renderAccount(user);
});

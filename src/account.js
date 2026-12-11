import {
    acceptInvite, getUser, handleAuthCallback, login, logout, onAuthChange,
    refreshSession, requestPasswordRecovery, signup, updateUser,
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

function readJwtCookie() {
    const match = /(?:^|;\s*)nf_jwt=([^;]+)/.exec(document.cookie);
    if (!match) return null;
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

// Used by the page to send the login session with each request. The server
// checks the token with Netlify Identity before trusting it.
window.scopeShieldAuth = {
    signedIn: false,
    async getToken() {
        if (!currentUser) return null;
        try { await refreshSession(); } catch {}
        return readJwtCookie();
    },
};

function describePlan(access) {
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
        : !user ? 'Sign in or create an account to get started.'
        : !verified ? 'Confirm your email before purchasing premium access.'
        : `Signed in · ${user.email}`);
    window.dispatchEvent(new CustomEvent('scope:access', { detail: { userId: currentUser ? currentUser.id : null } }));
}

async function runAction(action, failureMessage) {
    for (const button of [signIn, signUp, signOut, reset]) button.disabled = true;
    try {
        await action();
    } catch {
        status.textContent = failureMessage;
    } finally {
        for (const button of [signIn, signUp, signOut, reset]) button.disabled = false;
    }
}

form.addEventListener('submit', event => {
    event.preventDefault();
    const creating = event.submitter === signUp;
    void runAction(async () => {
        if ((callback || creating) && password.value.length < 8) {
            status.textContent = 'Use a password with at least 8 characters.';
            return;
        }
        let user;
        if (callback) {
            user = callback.type === 'invite'
                ? await acceptInvite(callback.token, password.value)
                : await updateUser({ password: password.value });
            callback = undefined;
        } else if (creating) {
            user = await signup(email.value.trim(), password.value);
            if (!user.confirmedAt) {
                password.value = '';
                renderAccount(null, 'Check your inbox to confirm your account, then sign in.');
                return;
            }
        } else {
            user = await login(email.value.trim(), password.value);
        }
        form.reset();
        renderAccount(user);
    }, 'Could not complete account sign-in or setup. Check your details or request a new password link.');
});

reset.addEventListener('click', () => {
    if (!email.reportValidity()) return;
    void runAction(async () => {
        await requestPasswordRecovery(email.value.trim());
        status.textContent = 'If that email is registered, a password reset link is on its way.';
    }, 'Could not request a password reset. Try again later.');
});

signOut.addEventListener('click', () => {
    void runAction(async () => {
        await logout();
        renderAccount(null);
    }, 'Could not sign out. Try again.');
});

try {
    const result = await handleAuthCallback();
    if (result?.type === 'invite' || result?.type === 'recovery') callback = result;
    renderAccount(result?.user ?? await getUser());
} catch {
    renderAccount(null, 'This account link could not be used. Sign in or request a new password link.');
}

onAuthChange((event, user) => {
    if (event === 'token_refresh' || event === 'logout') renderAccount(user);
});

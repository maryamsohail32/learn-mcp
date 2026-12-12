// The sign-in and consent pages.
//
// Better Auth's OAuth flow redirects the browser here with the whole
// signed authorization request in the page's query string, so each page
// keeps that query string and hands it back unchanged:
// - /sign-in: after a successful sign-in (or sign-up), the page sends
//   the browser back to /api/auth/oauth2/authorize with the same query.
//   The plugin sees the new session cookie and continues the flow.
// - /consent: the Allow button posts { accept: true, oauth_query } to
//   /api/auth/oauth2/consent, then follows the redirect the server
//   returns. Deny posts { accept: false } the same way.
// Both pages are plain HTML with a little fetch() JavaScript, served by
// the Worker itself, so no extra hosting is needed. Passwords are sent
// only to our own /api/auth endpoints, never anywhere else.

const STYLE = `
body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;display:flex;justify-content:center;padding:48px 16px}
.card{background:#1e293b;border-radius:12px;padding:28px;max-width:420px;width:100%}
h1{font-size:20px;margin:0 0 8px}
p{font-size:14px;color:#94a3b8;line-height:1.5}
label{display:block;font-size:13px;margin:14px 0 4px}
input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#e2e8f0;font-size:15px}
button{width:100%;margin-top:18px;padding:11px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-size:15px;cursor:pointer}
button.secondary{background:#334155}
.msg{margin-top:14px;font-size:13px;color:#fbbf24;min-height:18px}
.small{font-size:12px;color:#64748b;margin-top:16px}
a{color:#60a5fa}
`;

export const SIGN_IN_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in - Stockroom notes</title><style>${STYLE}</style></head>
<body><div class="card">
<h1>Sign in to Stockroom notes</h1>
<p>Claude or ChatGPT sent you here so you can sign in before using the notes server. Your notes belong to your company, and only you can see them.</p>
<form id="in">
<label>Email</label><input id="email" type="email" required autocomplete="email">
<label>Password</label><input id="password" type="password" required autocomplete="current-password">
<button type="submit">Sign in</button>
</form>
<button class="secondary" id="showUp" type="button">I don't have an account yet</button>
<form id="up" style="display:none">
<label>Your name</label><input id="name" type="text" required autocomplete="name">
<label>Email</label><input id="upEmail" type="email" required autocomplete="email">
<label>Password (at least 8 characters)</label><input id="upPassword" type="password" required minlength="8" autocomplete="new-password">
<button type="submit">Create account and sign in</button>
</form>
<div class="msg" id="msg"></div>
<p class="small">Your password goes only to this server. Never share it with anyone, and never paste it into a chat.</p>
</div>
<script>
const q = location.search;
const msg = document.getElementById('msg');
function backToAuth() { location.href = '/api/auth/oauth2/authorize' + q; }
document.getElementById('showUp').onclick = () => {
  document.getElementById('up').style.display = 'block';
  document.getElementById('showUp').style.display = 'none';
};
document.getElementById('in').onsubmit = async (e) => {
  e.preventDefault();
  msg.textContent = 'Signing in...';
  const r = await fetch('/api/auth/sign-in/email', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: document.getElementById('email').value,
      password: document.getElementById('password').value }) });
  if (r.ok) { backToAuth(); }
  else { const d = await r.json().catch(() => ({})); msg.textContent = d.message || 'Sign-in failed. Check your email and password.'; }
};
document.getElementById('up').onsubmit = async (e) => {
  e.preventDefault();
  msg.textContent = 'Creating your account...';
  const r = await fetch('/api/auth/sign-up/email', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: document.getElementById('name').value,
      email: document.getElementById('upEmail').value,
      password: document.getElementById('upPassword').value }) });
  if (r.ok) { backToAuth(); }
  else { const d = await r.json().catch(() => ({})); msg.textContent = d.message || 'Could not create the account. Maybe this email is already registered, try signing in.'; }
};
</script></body></html>`;

export const CONSENT_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Allow access - Stockroom notes</title><style>${STYLE}</style></head>
<body><div class="card">
<h1>Allow this app to use your notes?</h1>
<p>An AI app (Claude or ChatGPT) is asking to use the Stockroom notes server as <b>you</b>. It will be able to list, read, create and delete <b>your own</b> notes, and list your company's members if you are an admin. It cannot see any other company's notes.</p>
<p>If you allow it, you can take the permission back any time by signing in here again and removing the consent.</p>
<button id="allow" type="button">Allow</button>
<button class="secondary" id="deny" type="button">Don't allow</button>
<div class="msg" id="msg"></div>
</div>
<script>
const msg = document.getElementById('msg');
async function decide(accept) {
  msg.textContent = accept ? 'Allowing...' : 'Declining...';
  const r = await fetch('/api/auth/oauth2/consent', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accept, oauth_query: location.search.slice(1) }) });
  const d = await r.json().catch(() => ({}));
  const url = d.url || d.redirectUrl || (r.redirected ? r.url : null);
  if (url) { location.href = url; return; }
  msg.textContent = accept ? 'Allowed. You can close this tab and go back to the app.' : 'Declined. You can close this tab.';
}
document.getElementById('allow').onclick = () => decide(true);
document.getElementById('deny').onclick = () => decide(false);
</script></body></html>`;

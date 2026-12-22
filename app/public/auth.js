// Login UI. The server is the security boundary (see functions/api/login.js); this only keeps
// the token and hides controls. The token lives in localStorage — survives browser restarts —
// and is sent as `Authorization: Bearer <token>`, never as a cookie: between this site and the
// API a cookie is third-party in some configurations and Safari blocks it outright.
const KEY = 'recipes:token';

const authToken = () => localStorage.getItem(KEY);

// Anything marked data-requires-auth is hidden by CSS until body has .logged-in.
// A visitor sees one small "Log in" button, not a password box; it opens the box. The box opens by
// itself on the add page and when a login runs out in the middle of an edit (showControls).
const render = (loggedIn, showControls = loggedIn) => {
  document.body.classList.toggle('logged-in', showControls);
  notice.textContent = '';
  nav.classList.remove('open');
  nav.innerHTML = loggedIn
    ? '<button type="button">Log out</button>'
    : '<button type="button" class="login-open" aria-expanded="false">Log in</button>' +
      // Password managers save and refill a login only with a username beside it, so there is a fixed, unseen one.
      '<form hidden><input name="username" autocomplete="username" value="recipes" tabindex="-1" aria-hidden="true" style="position: absolute; width: 1px; height: 1px; padding: 0; border: 0; clip-path: inset(50%)">' +
      '<input type="password" name="password" autocomplete="current-password" placeholder="Password" required><button>Log in</button></form>';
  if (loggedIn) return (nav.firstChild.onclick = () => (localStorage.removeItem(KEY), render(false)));
  nav.lastChild.onsubmit = logIn;
  nav.firstChild.onclick = () => openLogin().focus();
  if (showControls || location.pathname === '/new') openLogin();
};

// Swaps the button for the box, so only one "Log in" is ever on screen. Gives back the password field.
const openLogin = () => {
  nav.querySelector('.login-open')?.remove();
  nav.classList.add('open');
  nav.lastChild.hidden = false;
  return nav.querySelector('[type=password]');
};

const logIn = async (event) => {
  event.preventDefault();
  const field = event.target.password;
  notice.textContent = '';
  // The JSON content type is deliberate: it makes this a preflighted request rather than a CORS
  // simple request, so another origin cannot fire password guesses at it without a preflight.
  const response = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: field.value }),
  }).catch(() => null);
  const body = response ? await response.json().catch(() => ({})) : {};
  if (response?.ok && body.token) {
    localStorage.setItem(KEY, body.token);
    return render(true);
  }
  // Only the server can say the password is wrong. An error page is not an answer about it.
  notice.textContent = body.error || (response ? 'Login is not working right now. Try again in a minute.' : 'Could not reach the site. Check your connection and try again.');
  field.focus();
  field.select();
};

// The server refused the token in the middle of something (the password was changed). The form
// stays on screen with its text; only the login box comes back.
const loginExpired = () => {
  localStorage.removeItem(KEY);
  render(false, true);
  notice.textContent = 'You were logged out, so that did not go through. Log in again here. What you typed is still on this page.';
  scrollTo(0, 0);
  nav.querySelector('[type=password]').focus();
};

const nav = document.querySelector('.site-header').appendChild(document.createElement('span'));
nav.className = 'auth';
const notice = document.querySelector('.site-header').appendChild(document.createElement('p'));
notice.className = 'auth-error';
notice.role = 'alert';

// Render from the stored token at once, so a returning writer sees no login-form flash, then let
// the server confirm it — the password may have been rotated since. Downgrade only on its 401: a server
// error or a lost connection says nothing about the token.
// A page with a kept draft (new.html) stays visible, with the login box open, so the text can be saved.
render(Boolean(authToken()), Boolean(authToken()) || (typeof hasDraft === 'function' && hasDraft()));
if (authToken())
  fetch('/api/session', { headers: { Authorization: `Bearer ${authToken()}` } }).then((response) => {
    if (response.status !== 401) return;
    localStorage.removeItem(KEY);
    render(false, typeof hasDraft === 'function' && hasDraft());
  }, () => {});

// Back can restore a page from memory exactly as it was left. If something was saved in this tab
// since, that page is out of date: reload it, unless it is a form still holding unsaved text.
// Otherwise only the login may have changed since the writer left it.
const openedAt = Date.now();
addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  const unsaved = typeof hasUnsaved === 'function' && hasUnsaved();
  if (!unsaved && Number(sessionStorage.getItem('recipes:saved')) > openedAt) return location.reload();
  // A form holding unsaved text stays on screen, with the login box open above it.
  if (Boolean(authToken()) !== document.body.classList.contains('logged-in')) render(Boolean(authToken()), Boolean(authToken()) || unsaved);
});

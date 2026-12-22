// The one shared edit password. It is a binding, never a value in this repository:
//   local dev / tests  ->  app/.dev.vars (gitignored):  EDIT_PASSWORD=whatever
//   production         ->  wrangler pages secret put EDIT_PASSWORD
// A deployment keeps the secret it was built with, so changing it takes effect only on the next
// build, and every older deployment stays online with the old password and the live database:
//   1. cd app && npx wrangler pages secret put EDIT_PASSWORD --project-name recipies
//   2. push a commit (an empty one will do) and wait for the build
//   3. in the Pages dashboard, delete every older deployment, including branch previews
//   4. check that the new password logs in and the old one does not
// Use at least four random words: nothing slows down guessing. Every issued token stops working too.

const encode = (value) => new TextEncoder().encode(String(value));

const sha256 = async (value) => new Uint8Array(await crypto.subtle.digest('SHA-256', encode(value)));

// Length-independent: hashing both sides first makes every comparison 32 bytes, so neither the
// password nor the token leaks its length through timing. timingSafeEqual does the rest.
const matches = async (a, b) => crypto.subtle.timingSafeEqual(await sha256(a), await sha256(b));

const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

// The token is derived from the password, so nothing is stored server-side and a deployment
// with a new password refuses every token issued before it. It is stretched rather than a bare
// hash: a token that leaks (localStorage, a shared device) must not crack back to the password.
// ponytail: 25k iterations measured ~5ms of CPU on an M-series Mac (not on Cloudflare), chosen to stay inside the Workers free-tier 10ms CPU budget
// — raise it on a paid plan, or move to Cloudflare Access when per-user revocation matters.
const ITERATIONS = 25000;
let derived; // One isolate serves many requests; only its first login or token check pays the stretching cost.

const tokenFor = async (password) => {
  if (derived?.password !== password) {
    const key = await crypto.subtle.importKey('raw', encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = { name: 'PBKDF2', hash: 'SHA-256', salt: encode('recipes-token-v1'), iterations: ITERATIONS };
    derived = { password, token: hex(new Uint8Array(await crypto.subtle.deriveBits(bits, key, 256))) };
  }
  return derived.token;
};

// Not a 401: that means "this password or token is wrong", and the browser forgets its token on one.
const notConfigured = () => Response.json({ error: 'Login is not set up here: this deployment has no EDIT_PASSWORD.' }, { status: 503 });

export const onRequestPost = async ({ request, env }) => {
  const { password } = (await request.json().catch(() => null)) ?? {};
  if (!env.EDIT_PASSWORD?.trim()) return notConfigured(); // Blank would match an empty box, trimmed.
  // Both sides trimmed: phones and pastes add spaces, and a password that really has them still matches.
  if (!(await matches(String(password ?? '').trim(), env.EDIT_PASSWORD.trim())))
    return Response.json({ error: 'Wrong password. Check for capital letters and try again.' }, { status: 401 });
  return Response.json({ token: await tokenFor(env.EDIT_PASSWORD) });
};

// The security boundary. Returns null when the request carries a valid token, otherwise the
// 401 (or 503, above) to return instead. Write endpoints call this first; hiding buttons is only convenience.
export const requireAuth = async ({ request, env }) => {
  const token = (request.headers.get('Authorization') || '').match(/^Bearer (\S+)$/)?.[1];
  if (!env.EDIT_PASSWORD?.trim()) return notConfigured();
  if (!token || !(await matches(token, await tokenFor(env.EDIT_PASSWORD))))
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return null;
};

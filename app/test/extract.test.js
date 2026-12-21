import { env } from 'cloudflare:test';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { onRequest as middleware } from '../functions/_middleware.js';
import { onRequestPost as extract } from '../functions/api/extract.js';
import { onRequestPost as login } from '../functions/api/login.js';
import { onRequestGet as listRecipes } from '../functions/api/recipes.js';
import schema from '../schema.sql?raw';

const PASSWORD = 'correct horse battery staple';
const authEnv = { ...env, EDIT_PASSWORD: PASSWORD };
const SOURCE = 'https://www.example-kitchen.com/recipes/tabbouleh';

let token;

beforeAll(async () => {
  await env.DB.exec(schema.trim());
  const response = await login({
    request: new Request('http://test/api/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) }),
    env: authEnv,
  });
  token = (await response.json()).token;
});

afterEach(() => vi.unstubAllGlobals());

// The suite must never touch a live recipe site, so every test serves its page from here.
const serve = (body, { status = 200, type = 'text/html; charset=utf-8' } = {}) => {
  const stub = vi.fn(async () => new Response(body, { status, headers: { 'content-type': type } }));
  vi.stubGlobal('fetch', stub);
  return stub;
};

const page = (...blocks) =>
  `<!DOCTYPE html><html><head><meta property="og:site_name" content="Example Kitchen">` +
  blocks.map((block) => `<script type="application/ld+json">${JSON.stringify(block)}</script>`).join('') +
  `</head><body><h1>Tabbouleh</h1></body></html>`;

const recipeLd = (overrides) => ({
  '@context': 'https://schema.org',
  '@type': 'Recipe',
  name: 'Tabbouleh',
  description: 'A bright parsley salad.',
  recipeIngredient: ['1 cup bulgur', '3 tbsp lemon juice'],
  recipeInstructions: ['Soak the bulgur.', 'Mix everything.'],
  ...overrides,
});

const post = (body, headers = { Authorization: `Bearer ${token}` }) =>
  extract({ request: new Request('http://test/api/extract', { method: 'POST', headers, body: JSON.stringify(body) }), env: authEnv });

const extracted = async (ld, html) => {
  serve(html ?? page(ld));
  const response = await post({ url: SOURCE });
  expect(response.status).toBe(200);
  return response.json();
};

const listSlugs = async () => (await (await listRecipes({ request: new Request('http://test/api/recipes'), env })).json()).map((r) => r.slug);

it('turns a page with Recipe JSON-LD into a complete recipe record', async () => {
  const recipe = await extracted(recipeLd({ recipeYield: '4 servings', recipeCategory: 'Salads', recipeCuisine: 'Levantine' }));

  expect(recipe).toMatchObject({
    slug: 'tabbouleh',
    title: 'Tabbouleh',
    description: 'A bright parsley salad.',
    tags: ['Salads', 'Levantine'],
    servings: '4 servings',
    ingredients: ['1 cup bulgur', '3 tbsp lemon juice'],
    steps: ['Soak the bulgur.', 'Mix everything.'],
  });
  // The same 13 keys as a hand-created recipe, so the form and the create endpoint see one shape.
  expect(Object.keys(recipe).sort()).toEqual(
    ['cookTime', 'description', 'image', 'ingredients', 'notes', 'prepTime', 'servings', 'slug', 'source', 'steps', 'tags', 'title', 'updatedAt'],
  );
});

it('captures the source URL and the site name without being asked', async () => {
  expect((await extracted(recipeLd())).source).toEqual({ url: SOURCE, name: 'Example Kitchen' });
});

it("takes tags from the site's own category and cuisine, in either shape, and ignores junk", async () => {
  const tagsOf = async (overrides) => (await extracted(recipeLd(overrides))).tags;

  expect(await tagsOf({ recipeCategory: ['Salads', 'Side Dish'], recipeCuisine: 'Levantine, Middle Eastern' })).toEqual(['Salads', 'Side Dish', 'Levantine', 'Middle Eastern']);
  expect(await tagsOf({ recipeCategory: { '@type': 'Thing', name: 'Salads' } })).toEqual([]);
  expect(await tagsOf({})).toEqual([]);
});

it('falls back to the hostname when the page declares no site name', async () => {
  const html = page(recipeLd()).replace(/<meta[^>]*og:site_name[^>]*>/, '');

  expect((await extracted(null, html)).source).toEqual({ url: SOURCE, name: 'example-kitchen.com' });
});

// ---- Normalisation 1: instructions -------------------------------------------------------------

it('flattens instructions given as one string', async () => {
  const recipe = await extracted(recipeLd({ recipeInstructions: 'Soak the bulgur.\nChop the parsley.\n\nMix everything.' }));

  expect(recipe.steps).toEqual(['Soak the bulgur.', 'Chop the parsley.', 'Mix everything.']);
});

it('flattens instructions given as one string of HTML', async () => {
  const recipe = await extracted(recipeLd({ recipeInstructions: '<p>Soak the <b>bulgur</b>.</p><p>Mix everything &amp; serve.</p>' }));

  expect(recipe.steps).toEqual(['Soak the bulgur.', 'Mix everything & serve.']);
});

it('flattens instructions given as an array of strings', async () => {
  const recipe = await extracted(recipeLd({ recipeInstructions: ['Soak the bulgur.', 'Mix everything.'] }));

  expect(recipe.steps).toEqual(['Soak the bulgur.', 'Mix everything.']);
});

it('flattens instructions given as HowToStep objects', async () => {
  const recipe = await extracted(
    recipeLd({
      recipeInstructions: [
        { '@type': 'HowToStep', name: 'Soak', text: 'Soak the bulgur.', url: 'https://example.com/#step1' },
        { '@type': 'HowToStep', text: 'Mix everything.' },
      ],
    }),
  );

  expect(recipe.steps).toEqual(['Soak the bulgur.', 'Mix everything.']);
});

it('flattens instructions nested in HowToSection groups', async () => {
  const recipe = await extracted(
    recipeLd({
      recipeInstructions: [
        { '@type': 'HowToSection', name: 'Salad', itemListElement: [{ '@type': 'HowToStep', text: 'Soak the bulgur.' }, { '@type': 'HowToStep', text: 'Chop the parsley.' }] },
        { '@type': 'HowToSection', name: 'Dressing', itemListElement: [{ '@type': 'HowToStep', text: 'Whisk the lemon juice.' }] },
      ],
    }),
  );

  expect(recipe.steps).toEqual(['Soak the bulgur.', 'Chop the parsley.', 'Whisk the lemon juice.']);
});

it('falls back to a step with a name but no text, rather than dropping it', async () => {
  const recipe = await extracted(recipeLd({ recipeInstructions: [{ '@type': 'HowToStep', name: 'Soak the bulgur.' }] }));

  expect(recipe.steps).toEqual(['Soak the bulgur.']);
});

// ---- Normalisation 2: durations ----------------------------------------------------------------

it('turns ISO-8601 durations into the time style the existing recipes use', async () => {
  const timeOf = async (iso) => (await extracted(recipeLd({ prepTime: iso }))).prepTime;

  expect(await timeOf('PT20M')).toBe('20 min');
  expect(await timeOf('PT1H')).toBe('1 hr');
  expect(await timeOf('PT1H30M')).toBe('1 hr 30 min');
  expect(await timeOf('P0DT1H15M')).toBe('1 hr 15 min');
  expect(await timeOf('P1DT2H')).toBe('26 hr');
});

it('normalises prepTime and cookTime the same way, and leaves an absent one blank', async () => {
  const recipe = await extracted(recipeLd({ prepTime: 'PT20M', cookTime: 'PT1H45M' }));

  expect(recipe).toMatchObject({ prepTime: '20 min', cookTime: '1 hr 45 min' });
  expect((await extracted(recipeLd())).prepTime).toBe('');
});

it('keeps a time that is prose rather than a duration, instead of losing it', async () => {
  expect((await extracted(recipeLd({ cookTime: 'about 30 minutes' }))).cookTime).toBe('about 30 minutes');
});

// ---- Normalisation 3: images -------------------------------------------------------------------

it('flattens an image given as a string', async () => {
  expect((await extracted(recipeLd({ image: 'https://example.com/photo.jpg' }))).image).toBe('https://example.com/photo.jpg');
});

it('flattens an image given as an ImageObject', async () => {
  const recipe = await extracted(recipeLd({ image: { '@type': 'ImageObject', url: 'https://example.com/photo.jpg', width: 1200 } }));

  expect(recipe.image).toBe('https://example.com/photo.jpg');
});

it('flattens an image given as an array of strings', async () => {
  const recipe = await extracted(recipeLd({ image: ['https://example.com/photo.jpg', 'https://example.com/square.jpg'] }));

  expect(recipe.image).toBe('https://example.com/photo.jpg');
});

it('flattens an image given as an array of ImageObjects', async () => {
  const recipe = await extracted(recipeLd({ image: [{ '@type': 'ImageObject', url: 'https://example.com/photo.jpg' }] }));

  expect(recipe.image).toBe('https://example.com/photo.jpg');
});

it('drops an image URL that is not http(s), since the recipe page renders it as an img src', async () => {
  expect((await extracted(recipeLd({ image: 'javascript:alert(1)' }))).image).toBe('');
});

// ---- Selecting the Recipe node -----------------------------------------------------------------

it('finds the Recipe among several JSON-LD blocks on one page', async () => {
  const recipe = await extracted(null, page({ '@type': 'Organization', name: 'Example Kitchen' }, { '@type': 'BreadcrumbList' }, recipeLd()));

  expect(recipe.title).toBe('Tabbouleh');
});

it('finds a Recipe nested inside an @graph', async () => {
  const recipe = await extracted({ '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage' }, recipeLd()] });

  expect(recipe.title).toBe('Tabbouleh');
});

it('finds a Recipe whose @type is an array', async () => {
  const recipe = await extracted(recipeLd({ '@type': ['Recipe', 'NewsArticle'] }));

  expect(recipe.title).toBe('Tabbouleh');
});

it('ignores a malformed JSON-LD block instead of giving up on the page', async () => {
  const html = `<html><head><script type="application/ld+json">{ not json </script><script type="application/ld+json">${JSON.stringify(recipeLd())}</script></head><body></body></html>`;

  expect((await extracted(null, html)).title).toBe('Tabbouleh');
});

// ---- Failure -----------------------------------------------------------------------------------

const failure = async (body, options) => {
  serve(body, options);
  const response = await post({ url: SOURCE });
  return { status: response.status, error: (await response.json()).error };
};

it('tells the writer to paste it by hand when the page has no recipe markup, and stores nothing', async () => {
  const before = await listSlugs();

  const { status, error } = await failure('<html><head><title>Tabbouleh</title></head><body><p>A life story.</p></body></html>');

  expect(status).toBe(422);
  expect(error).toMatch(/by hand/i);
  expect(await listSlugs()).toEqual(before);
});

it('gives the same paste-by-hand message when the JSON-LD has no Recipe node', async () => {
  const { status, error } = await failure(page({ '@type': 'Article', name: 'How I learned to love parsley' }));

  expect(status).toBe(422);
  expect(error).toMatch(/by hand/i);
});

it('gives the same message when a Recipe node has neither ingredients nor steps', async () => {
  const { status, error } = await failure(page({ '@type': 'Recipe', name: 'Tabbouleh' }));

  expect(status).toBe(422);
  expect(error).toMatch(/by hand/i);
});

it('refuses a page that is not HTML rather than parsing it', async () => {
  expect(await failure('%PDF-1.4', { type: 'application/pdf' })).toMatchObject({ status: 422 });
});

it('reports a page that could not be fetched, without throwing', async () => {
  expect((await failure('Not found', { status: 404 })).error).toMatch(/could not be fetched/i);

  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network'); }));
  expect((await post({ url: SOURCE })).status).toBe(502);
});

it('rejects anything that is not an http(s) link before fetching it', async () => {
  const stub = serve(page(recipeLd()));

  for (const url of [undefined, '', 'not a url', 'javascript:alert(1)', 'file:///etc/passwd', 42]) {
    const response = await post({ url });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/http/i);
  }
  expect(stub).not.toHaveBeenCalled();
});

// ---- Behaviour the ticket requires of the request itself ---------------------------------------

it('sends a normal browser User-Agent, since some sites reject the default one', async () => {
  const stub = serve(page(recipeLd()));

  await post({ url: SOURCE });

  expect(stub).toHaveBeenCalledWith(SOURCE, expect.objectContaining({ headers: expect.objectContaining({ 'User-Agent': expect.stringMatching(/^Mozilla\/5\.0 .*Chrome/) }) }));
});

it('requires a valid token, and fetches nothing without one', async () => {
  const stub = serve(page(recipeLd()));

  for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: 'bogus' }])
    expect((await post({ url: SOURCE }, headers)).status).toBe(401);

  expect(stub).not.toHaveBeenCalled();
});

it('is shut by the deny-by-default middleware before the handler is even reached', async () => {
  let reached = false;
  const response = await middleware({
    request: new Request('http://test/api/extract', { method: 'POST', body: '{}' }),
    env: authEnv,
    next: async () => ((reached = true), new Response('downstream')),
  });

  expect({ reached, status: response.status }).toEqual({ reached: false, status: 401 });
});

// ── Regressions found by code review of 80e227b ───────────────────────────────

it('does not resolve entity names up the prototype chain', async () => {
  // ENTITIES was a plain object, so "&constructor;" returned Object's source and spliced it
  // into the recipe text. Any page containing that literal was corrupted.
  const recipe = await extracted(recipeLd({ description: 'Mix &constructor; well' }));
  expect(recipe.description).toBe('Mix &constructor; well');
  expect(recipe.description).not.toMatch(/native code/);
});

it('treats a zero or seconds-bearing duration as unset rather than printing it raw', async () => {
  // PT0S is what recipe plugins emit for a time that was never filled in.
  const zero = await extracted(recipeLd({ prepTime: 'PT0S', cookTime: 'PT1H30M0S' }));
  expect(zero.prepTime).toBe('');
  expect(zero.cookTime).toBe('1 hr 30 min');
  const week = await extracted(recipeLd({ prepTime: 'P1W' }));
  expect(week.prepTime).toBe('168 hr');
  const seconds = await extracted(recipeLd({ prepTime: 'PT45S' }));
  expect(seconds.prepTime).toBe('');
});

it('falls back to a step name when its text is present but empty', async () => {
  const recipe = await extracted(
    recipeLd({ recipeInstructions: [{ '@type': 'HowToStep', text: '', name: 'Soak the bulgur.' }] }),
  );
  expect(recipe.steps).toEqual(['Soak the bulgur.']);
});

it('resolves relative and protocol-relative image URLs against the page', async () => {
  expect((await extracted(recipeLd({ image: '/uploads/photo.jpg' }))).image)
    .toBe('https://www.example-kitchen.com/uploads/photo.jpg');
  expect((await extracted(recipeLd({ image: '//cdn.example.com/photo.jpg' }))).image)
    .toBe('https://cdn.example.com/photo.jpg');
  expect((await extracted(recipeLd({ image: 'javascript:alert(1)' }))).image).toBe('');
});

it('does not eat a legitimate space before a closing parenthesis', async () => {
  const recipe = await extracted(recipeLd({ recipeInstructions: ['Serve with pita ( warmed ) .'] }));
  expect(recipe.steps).toEqual(['Serve with pita ( warmed ).']);
});

// ── Ticket 07: short links and Pinterest pins ────────────────────────────────

// Response.url is read-only, so a redirect is stubbed by handing back a response whose url is the
// landing page rather than the one that was requested — which is exactly what fetch does for real.
const landsOn = (finalUrl, body, { status = 200, type = 'text/html; charset=utf-8' } = {}) => {
  const stub = vi.fn(async () => {
    const response = new Response(body, { status, headers: { 'content-type': type } });
    Object.defineProperty(response, 'url', { value: finalUrl });
    return response;
  });
  vi.stubGlobal('fetch', stub);
  return stub;
};

const PIN_URL = 'https://pin.it/abc123';
const pinPage = (target) =>
  `<html><body><script>{"resource_response":{"data":{"link":${JSON.stringify(target)}}}}</script></body></html>`;

it('follows a redirect chain and parses the page it landed on, not the link that was pasted', async () => {
  const real = 'https://www.example-kitchen.com/recipes/tabbouleh';
  const stub = landsOn(real, page(recipeLd()));

  const recipe = await (await post({ url: 'https://bit.ly/short' })).json();

  expect(stub).toHaveBeenCalledWith('https://bit.ly/short', expect.anything()); // requested the short link
  expect(recipe.source.url).toBe(real); // recorded where it landed
  expect(recipe.title).toBe('Tabbouleh');
});

it('resolves a Pinterest pin to its underlying source and extracts from there', async () => {
  const target = 'https://www.example-kitchen.com/recipes/tabbouleh';
  const stub = vi.fn(async (requested) => {
    const pin = String(requested).includes('pin.it');
    const response = new Response(pin ? pinPage(target) : page(recipeLd()), {
      headers: { 'content-type': 'text/html' },
    });
    Object.defineProperty(response, 'url', { value: String(requested) });
    return response;
  });
  vi.stubGlobal('fetch', stub);

  const recipe = await (await post({ url: PIN_URL })).json();

  expect(stub).toHaveBeenCalledTimes(2); // the pin, then its source
  expect(recipe.title).toBe('Tabbouleh');
  expect(recipe.source.url).toBe(target); // the pin is never recorded as the source
});

it('fails a dead pin exactly like any other unextractable page', async () => {
  const dead = await failure(pinPage('https://pinterest.com/pin/other'), { status: 404 });
  const ordinary = await failure('<html><body><p>No markup here.</p></body></html>', { status: 404 });

  expect(dead).toEqual(ordinary); // indistinguishable: same status, same words
  expect(dead.error).not.toMatch(/pin/i); // and nothing Pinterest-specific leaks to the writer
});

it('fails a pin whose source cannot be found, without naming Pinterest', async () => {
  landsOn(PIN_URL, '<html><body><script>{"resource_response":{"data":{}}}</script></body></html>');

  const response = await post({ url: PIN_URL });

  expect(response.status).toBe(502);
  expect((await response.json()).error).not.toMatch(/pin/i);
});

it('refuses to be used as a proxy for non-public hosts, before and after a redirect', async () => {
  const direct = await post({ url: 'http://169.254.169.254/latest/meta-data/' });
  expect(direct.status).toBe(502);

  // A public link that redirects somewhere private must not be read either.
  landsOn('http://192.168.1.1/admin', page(recipeLd()));
  const redirected = await post({ url: 'https://bit.ly/short' });
  expect(redirected.status).toBe(502);
  expect((await redirected.json()).error).toBe((await direct.json()).error);
});

// ── Ticket 31: microdata, only when the page has no JSON-LD Recipe ───────────

// Trimmed from smittenkitchen.com/2009/03/crispy-chewy-chocolate-chip-cookies, stray </p> included:
// Jetpack's recipe card gives the directions a class but no itemprop.
const jetpack = `<html><head><meta property="og:site_name" content="smitten kitchen"></head><body>
<a href="https://smittenkitchen.com/" rel="home" itemprop="url"><span itemprop="name">smitten kitchen</span></a>
<div class="hrecipe h-recipe jetpack-recipe" itemscope itemtype="https://schema.org/Recipe"><h3 class="p-name jetpack-recipe-title fn" itemprop="name">Crispy Chewy Chocolate Chip Cookies</h3><ul class="jetpack-recipe-meta"><li class="jetpack-recipe-servings p-yield yield" itemprop="recipeYield"><strong>Servings: </strong>32 cookies</li><li class="jetpack-recipe-time">
  <time datetime="P0DT0H30M0S" itemprop="totalTime"><strong>Time:</strong> <span class="time">30 minutes</span></time>
</li><li class="jetpack-recipe-print"><a href="#">Print</a></li></ul><div class="jetpack-recipe-content"></p>
<p><div class="jetpack-recipe-ingredients"><ul><li class="jetpack-recipe-ingredient" itemprop="recipeIngredient">3/4 cup (6 ounces) unsalted butter, melted</li><li class="jetpack-recipe-ingredient" itemprop="recipeIngredient">1 cup packed
  <a href="/sugar">brown sugar</a></li></ul></div></p>
<p><div class="jetpack-recipe-directions e-instructions"><strong>Heat oven:</strong> To 375°F.</p>
<p><strong>Make the dough:</strong> Whisk butter &#8212; and
sugar.</p><script>var ad = 1;</script>
<div>Bake for 9 minutes.</div></div></div></div><p>Do more: comments</p></body></html>`;

it('reads a Jetpack microdata recipe card when the page has no JSON-LD', async () => {
  expect(await extracted(null, jetpack)).toMatchObject({
    title: 'Crispy Chewy Chocolate Chip Cookies',
    servings: '32 cookies',
    ingredients: ['3/4 cup (6 ounces) unsalted butter, melted', '1 cup packed brown sugar'],
    steps: ['Heat oven: To 375°F.', 'Make the dough: Whisk butter — and sugar.', 'Bake for 9 minutes.'],
    source: { url: SOURCE, name: 'smitten kitchen' },
  });
});

it('reads plain schema.org microdata: attributes, nested steps, legacy ingredients, unclosed items', async () => {
  const recipe = await extracted(
    null,
    `<div itemscope itemtype="http://schema.org/Recipe"><a itemprop="name" href="/teaser">Related recipe</a></div>
     <div itemscope itemtype="http://schema.org/Recipe"><h1 itemprop="name">Tabbouleh</h1>
     <span itemprop="author" itemscope><span itemprop="name">Someone Else</span></span>
     <img itemprop="image" src="/photo.jpg?w=1&amp;h=2"><meta itemprop="prepTime" content="PT20M"><meta itemprop="recipeYield">
     <ul><li itemprop="ingredients">1 cup bulgur<li itemprop="ingredients">3 tbsp lemon juice</ul>
     <ol itemprop="recipeInstructions"><li itemscope itemtype="http://schema.org/HowToStep"><span itemprop="text">Soak the bulgur.</span></li><li>Mix everything.</li></ol></div>`,
  );

  expect(recipe).toMatchObject({
    title: 'Tabbouleh',
    prepTime: '20 min',
    servings: '',
    image: 'https://www.example-kitchen.com/photo.jpg?w=1&h=2',
    ingredients: ['1 cup bulgur', '3 tbsp lemon juice'],
    steps: ['Soak the bulgur.', 'Mix everything.'],
  });
});

it('never uses microdata when the page has a JSON-LD Recipe', async () => {
  const recipe = await extracted(null, page(recipeLd()) + jetpack);

  expect(recipe).toMatchObject({ title: 'Tabbouleh', ingredients: ['1 cup bulgur', '3 tbsp lemon juice'], servings: '' });
});

// ── Ticket 30: a pin's own images are not its source ─────────────────────────

// Answers each URL from a map, and anything unlisted with a 404, so a wrong hop fails the test.
const serveMap = (pages) => {
  const stub = vi.fn(async (requested) => {
    const { body = '', status = body ? 200 : 404 } = pages[requested] ?? {};
    const response = new Response(body, { status, headers: { 'content-type': 'text/html' } });
    Object.defineProperty(response, 'url', { value: String(requested) });
    return response;
  });
  vi.stubGlobal('fetch', stub);
  return stub;
};

// Trimmed from pinterest.com/pin/583849539205943286. The order of these keys changes between responses.
const PIN_IMAGES = '"images_236x":{"width":236,"url":"https://i.pinimg.com/236x/94/ed/b1/94edb1.jpg"},"images_orig":{"url":"https:\\/\\/i.pinimg.com\\/originals\\/94\\/ed\\/b1\\/94edb1.jpg"}';

it("skips Pinterest's own image URLs when they come before the source link", async () => {
  const stub = serveMap({
    [PIN_URL]: { body: `<html><body><script>{${PIN_IMAGES},"link":"${SOURCE}"}</script></body></html>` },
    [SOURCE]: { body: page(recipeLd()) },
  });

  const recipe = await (await post({ url: PIN_URL })).json();

  expect(recipe).toMatchObject({ title: 'Tabbouleh', source: { url: SOURCE } });
  expect(stub.mock.calls.map(([requested]) => requested)).toEqual([PIN_URL, SOURCE]);
});

it('gives the paste-by-hand message for a pin with only image links, without fetching the image', async () => {
  const stub = serveMap({ [PIN_URL]: { body: `<html><body><script>{${PIN_IMAGES}}</script></body></html>` } });

  const response = await post({ url: PIN_URL });

  expect(response.status).toBe(502);
  expect((await response.json()).error).toMatch(/by hand/i);
  expect(stub).toHaveBeenCalledTimes(1);
});

// ── Ticket 32: justtherecipe.com is only a wrapper round the real link ───────

const wrap = (target) => `https://www.justtherecipe.com/?url=${encodeURIComponent(target)}`;

it('unwraps a justtherecipe.com link, pasted or behind a pin, and records the real source', async () => {
  const stub = serveMap({
    [SOURCE]: { body: page(recipeLd()) },
    [PIN_URL]: { body: pinPage(wrap(SOURCE)) },
  });

  for (const url of [wrap(SOURCE), PIN_URL])
    expect(await (await post({ url })).json()).toMatchObject({ title: 'Tabbouleh', source: { url: SOURCE } });
  expect(stub.mock.calls.map(([requested]) => requested)).toEqual([SOURCE, PIN_URL, SOURCE]);
});

it('holds an unwrapped link to the same public-host rule, fetching nothing', async () => {
  const stub = serve(page(recipeLd()));

  for (const target of ['http://169.254.169.254/latest/meta-data/', 'http://localhost:8080/', 'file:///etc/passwd', 'nonsense'])
    expect((await post({ url: wrap(target) })).status).toBe(502);
  expect(stub).not.toHaveBeenCalled();
});

it('gives the paste-by-hand message for a justtherecipe.com link with nothing inside', async () => {
  const shell = 'https://www.justtherecipe.com/';
  serveMap({ [shell]: { body: '<html><head><title>Just the Recipe</title></head><body><script src="flutter_bootstrap.js"></script></body></html>' } });

  const response = await post({ url: shell });

  expect(response.status).toBe(422);
  expect((await response.json()).error).toMatch(/by hand/i);
});

// ── Ticket 33: total time ────────────────────────────────────────────────────

it('shows the total time when it is the only one, or when it is much longer than prep and cook', async () => {
  const timesOf = async (times) => {
    const { prepTime, cookTime } = await extracted(recipeLd(times));
    return [prepTime, cookTime];
  };

  // jewishfoodsociety.org's challah, then kingarthurbaking.com's no-knead loaf.
  expect(await timesOf({ prepTime: '', cookTime: '', totalTime: 'PT3H' })).toEqual(['', '3 hr total']);
  expect(await timesOf({ prepTime: 'PT5M', cookTime: 'PT40M', totalTime: 'PT5H35M' })).toEqual(['5 min', '40 min (5 hr 35 min total)']);
  expect(await timesOf({ prepTime: 'PT20M', totalTime: 'PT8H20M' })).toEqual(['20 min', '8 hr 20 min total']);
  // smittenkitchen.com's lentils: prose is already a sentence, so it is left as written.
  expect(await timesOf({ totalTime: '1 hour 45 minutes, mostly hands off' })).toEqual(['', '1 hour 45 minutes, mostly hands off']);
  // An ordinary recipe gains nothing, and neither does one whose times cannot be compared.
  expect(await timesOf({ prepTime: 'PT60M', cookTime: 'PT45M', totalTime: 'PT1H45M' })).toEqual(['60 min', '45 min']);
  expect(await timesOf({ prepTime: 'PT10M', cookTime: 'PT20M', totalTime: 'PT1H29M' })).toEqual(['10 min', '20 min']);
  expect(await timesOf({ prepTime: 'PT10M', cookTime: 'about an hour', totalTime: 'PT5H' })).toEqual(['10 min', 'about an hour']);
  expect(await timesOf({ prepTime: 'PT0S', cookTime: 'PT0S', totalTime: 'PT0S' })).toEqual(['', '']);
});

// ── Ticket 34: yields given twice ────────────────────────────────────────────

it('prefers the yield that says what it counts, and keeps a bare number when that is all there is', async () => {
  const servingsOf = async (recipeYield) => (await extracted(recipeLd({ recipeYield }))).servings;

  expect(await servingsOf(['4', '4 loaves'])).toBe('4 loaves'); // jamiegeller.com, and WP Recipe Maker generally
  expect(await servingsOf(['6'])).toBe('6');
  expect(await servingsOf(6)).toBe('6');
  expect(await servingsOf('4 servings')).toBe('4 servings');
  expect(await servingsOf(['4', '4-6'])).toBe('4');
  expect(await servingsOf(undefined)).toBe('');
});

// ── Ticket 35: a site that refuses us is not a bad link ──────────────────────

it('says the site refused, rather than blaming the link, and stores nothing', async () => {
  const before = await listSlugs();

  for (const status of [401, 403, 429, 503]) {
    const refused = await failure('<html><head><title>Just a moment...</title></head></html>', { status });
    expect(refused.status).toBe(502);
    expect(refused.error).toMatch(/would not let us.*by hand/i);
    expect(refused.error).not.toMatch(/check the link/i);
  }
  for (const status of [404, 410, 500]) expect((await failure('Not found', { status })).error).toMatch(/check the link/i);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network'); }));
  expect((await (await post({ url: SOURCE })).json()).error).toMatch(/check the link/i);

  expect(await listSlugs()).toEqual(before);
});

it('says the same when the site behind a pin refuses, but reveals nothing about a private host', async () => {
  serveMap({ [PIN_URL]: { body: pinPage(SOURCE) }, [SOURCE]: { body: 'Forbidden', status: 403 } });
  expect((await (await post({ url: PIN_URL })).json()).error).toMatch(/would not let us/i);

  landsOn('http://192.168.1.1/admin', 'Forbidden', { status: 403 });
  expect((await (await post({ url: 'https://bit.ly/short' })).json()).error).toMatch(/check the link/i);
});

// ── Ticket 36: Pinterest's country subdomains ────────────────────────────────

it('resolves a pin on a country subdomain, and never takes one for the recipe', async () => {
  const pin = 'https://au.pinterest.com/pin/583849539205943286/';
  serveMap({
    [pin]: { body: `<html><body><script>{"url":"https://in.pinterest.com/someone","link":"${SOURCE}"}</script></body></html>` },
    [SOURCE]: { body: page(recipeLd()) },
  });

  expect(await (await post({ url: pin })).json()).toMatchObject({ title: 'Tabbouleh', source: { url: SOURCE } });
});

// ── Ticket 37: a photo for recipes whose markup has none ─────────────────────

it("falls back to the page's og:image, and only when the recipe has no image of its own", async () => {
  // Trimmed from smittenkitchen.com, entity-escaped ampersands included.
  const og = '<meta property="og:image" content="https://i0.wp.com/cookies.jpg?fit=1200%2C800&#038;quality=89" />';
  const imageOf = async (html) => (await extracted(null, html.replace('</head>', `${og}</head>`))).image;

  expect(await imageOf(jetpack)).toBe('https://i0.wp.com/cookies.jpg?fit=1200%2C800&quality=89');
  expect(await imageOf(page(recipeLd({ image: 'https://example.com/photo.jpg' })))).toBe('https://example.com/photo.jpg');
});

// ── Ticket 38: review follow-ups ─────────────────────────────────────────────

it("keeps an og:image URL whole when it contains an apostrophe, and prefers it to a data: image", async () => {
  const og = `<meta property="og:image" content="https://example.com/chef's-special.jpg">`;
  const imageOf = async (html) => (await extracted(null, html.replace('</head>', `${og}</head>`))).image;

  expect(await imageOf(page(recipeLd()))).toBe("https://example.com/chef's-special.jpg");
  expect(await imageOf(page(recipeLd({ image: 'data:image/gif;base64,R0lGODlh' })))).toBe("https://example.com/chef's-special.jpg");
  expect(await imageOf(jetpack.replace('<h3', '<img itemprop="image" src="data:image/gif;base64,R0lGODlh"><h3'))).toBe("https://example.com/chef's-special.jpg");
});

it('reads a duration with zero years, months and fractional seconds, and never shows an unreadable one raw', async () => {
  const timesOf = async (times) => {
    const { prepTime, cookTime } = await extracted(recipeLd(times));
    return [prepTime, cookTime];
  };

  expect(await timesOf({ prepTime: 'P0Y0M0DT3H0M0.000S' })).toEqual(['3 hr', '']);
  expect(await timesOf({ totalTime: 'P0Y0M0DT3H0M0.000S' })).toEqual(['', '3 hr total']);
  for (const unreadable of ['P1Y', 'PT1.5H', 'P2M']) expect(await timesOf({ totalTime: unreadable })).toEqual(['', '']);
});

it('pins the one-hour threshold for showing the total from both sides', async () => {
  const cookOf = async (totalTime) => (await extracted(recipeLd({ prepTime: 'PT10M', cookTime: 'PT20M', totalTime }))).cookTime;

  expect(await cookOf('PT1H29M')).toBe('20 min');
  expect(await cookOf('PT1H30M')).toBe('20 min (1 hr 30 min total)');
});

it('keeps words apart across <br> and adjacent tags in microdata', async () => {
  const html = jetpack.replace('1 cup packed', '<span>1</span><span>cup</span> packed<br>firmly,');

  expect((await extracted(null, html)).ingredients[1]).toBe('1 cup packed firmly, brown sugar');
});

it('treats look-alike Pinterest hosts as ordinary pages, and real country domains as pins', async () => {
  const decoy = 'https://www.example-kitchen.com/decoy';
  for (const host of ['notpinterest.com', 'pinterest.com.example.net', 'pinimg.com.example.net', 'pin.it.example.net']) {
    const url = `https://${host}/pin/1/`;
    serveMap({ [url]: { body: page(recipeLd()) + pinPage(decoy) } });
    expect(await (await post({ url })).json()).toMatchObject({ title: 'Tabbouleh', source: { url } });
  }
  for (const host of ['www.pinterest.co.uk', 'pinterest.com.au', 'fr.pinterest.com', 'pin.it']) {
    const url = `https://${host}/pin/1/`;
    serveMap({ [url]: { body: pinPage(SOURCE) }, [SOURCE]: { body: page(recipeLd()) } });
    expect(await (await post({ url })).json()).toMatchObject({ source: { url: SOURCE } });
  }
});

it('ignores microdata outside a schema.org Recipe scope', async () => {
  const { status } = await failure('<div itemscope itemtype="https://schema.org/Article"><li itemprop="recipeIngredient">1 cup bulgur</li></div>');
  expect(status).toBe(422);
});

// ── Ticket 38 review: where the microdata parse starts and stops ─────────────

it('reads a Recipe scope whose itemtype is on www.schema.org', async () => {
  const recipe = await extracted(null, jetpack.replace('https://schema.org/Recipe', 'https://www.schema.org/Recipe'));
  expect(recipe.title).toBe('Crispy Chewy Chocolate Chip Cookies');
});

it('is not stopped by a void element carrying a Recipe itemtype', async () => {
  const recipe = await extracted(null, jetpack.replace('<body>', '<body><link itemscope itemtype="https://schema.org/Recipe" href="/x">'));
  expect(recipe.title).toBe('Crispy Chewy Chocolate Chip Cookies');
});

it('is not misled by a Recipe itemtype quoted in a script or a comment ahead of the real one', async () => {
  for (const decoy of [
    `<script>var card = '<div itemscope itemtype="https://schema.org/Recipe"><h3 itemprop="name">Decoy</h3><li itemprop="recipeIngredient">{{ingredient}}</li></div>';</script>`,
    `<style>/* <div itemscope itemtype="https://schema.org/Recipe"><li itemprop="recipeIngredient">{{ingredient}}</li></div> */</style>`,
    '<!-- <div itemscope itemtype="https://schema.org/Recipe"><h3 itemprop="name">Decoy</h3><li itemprop="recipeIngredient">{{ingredient}}</li></div> -->',
  ])
    expect((await extracted(null, jetpack.replace('<body>', `<body>${decoy}`))).title).toBe('Crispy Chewy Chocolate Chip Cookies');
});

// The next two guard CPU time, not output: the result is the same either way, so they count what
// reaches the parser. 10 ms of CPU is the free plan's whole budget per request.
const parserInput = () => {
  const fed = { calls: 0, bytes: 0 };
  const transform = HTMLRewriter.prototype.transform;
  vi.spyOn(HTMLRewriter.prototype, 'transform').mockImplementation(function (response) {
    fed.calls++;
    const counter = new TransformStream({ transform: (chunk, controller) => ((fed.bytes += chunk.byteLength), controller.enqueue(chunk)) });
    return transform.call(this, new Response(response.body.pipeThrough(counter)));
  });
  return fed;
};

afterEach(() => vi.restoreAllMocks());

it('does not run the microdata parser on a page with no Recipe scope', async () => {
  const fed = parserInput();
  await failure(`<html><body>${'<p>A long life story.</p>'.repeat(5000)}</body></html>`);
  expect(fed.calls).toBe(0);
});

it('stops feeding the parser once a usable Recipe scope has closed', async () => {
  const fed = parserInput();
  const comments = '<li class="comment"><p>Made these twice, so good!</p></li>'.repeat(20000); // About 1 MB.
  const html = jetpack.replace('<p>Do more: comments</p>', `<ol class="comments">${comments}</ol>`);

  expect((await extracted(null, html)).title).toBe('Crispy Chewy Chocolate Chip Cookies');
  expect(fed.bytes).toBeLessThan(200 * 1024);
});

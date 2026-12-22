import { requireAuth } from './login.js';
import { recipeFrom } from './recipes.js';

// Some sites 403 anything that looks like a bot, so we present as an ordinary desktop browser.
const BROWSER = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

// Three failure messages, all ending in the same next move: paste it in by hand. No LLM, no guessing
// from prose — a page without machine-readable markup is an accepted limitation, not a bug.
const BY_HAND = 'No recipe markup was found on that page. Paste the recipe in by hand below instead.';
const NOT_FETCHED = 'That page could not be fetched. Check the link, or paste the recipe in by hand below.';
// Told apart from a bad link so the writer does not retype a correct one. We do not try to get round it.
const REFUSED = 'That site would not let us fetch the page. Paste the recipe in by hand below.';
const REFUSALS = [401, 403, 429, 503];

const ENTITIES = { __proto__: null, amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const entity = (match, name) => {
  if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? match;
  const code = Number(name.slice(1).replace(/^x/i, '0x'));
  return code <= 0x10ffff ? String.fromCodePoint(code) : match; // &#99999999; must not throw.
};

// Third-party HTML. Markup is stripped rather than escaped, so only plain text reaches the form —
// instruction text routinely arrives wrapped in <p> and <a>, and entities leak out of WordPress.
const text = (value) =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value)
        .replace(/<[^>]*>/g, ' ')
        .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, entity)
        .replace(/\s+/g, ' ')
        .replace(/ ([.,;:!?])/g, '$1') // A stripped <b> inside a sentence must not leave "bulgur ."
        .trim()
    : '';

const first = (value) => (Array.isArray(value) ? first(value[0]) : value);

// --- the three normalisations -------------------------------------------------------------------

// Instructions arrive as a string, an array of strings, an array of HowToStep, or HowToSections
// nesting either. One recursion flattens all of them; a lone string splits on its line breaks,
// which is how sites that use one blob separate their steps.
const lines = (value) => {
  if (Array.isArray(value)) return value.flatMap(lines);
  if (value && typeof value === 'object') return lines(value.itemListElement || value.text || value.name || '');
  if (typeof value === 'string') return value.split(/<\/(?:p|li|div)>|<br\s*\/?>|[\r\n]+/i).map(text).filter(Boolean);
  return [];
};

// ISO-8601 durations become the style the 16 migrated recipes already use: "20 min", "1 hr 15 min".
// Prose is kept as text — plenty of sites put "about 30 minutes" in here — but an ISO duration we
// cannot read (a month, a fractional hour) is dropped rather than shown raw.
// Zero years and months are allowed, since some plugins emit "P0Y0M0DT3H0M0.000S".
const hoursMinutes = (value) => {
  const parts = /^P(?:0+Y)?(?:0+M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+(?:\.\d+)?S)?)?$/.exec(text(value).toUpperCase());
  if (!parts) return null;
  const [weeks, days, hours, minutes] = parts.slice(1).map((part) => Number(part ?? 0));
  return [weeks * 168 + days * 24 + hours, minutes];
};

const duration = (value) => {
  const parts = hoursMinutes(value);
  if (!parts) return /^P(T|\d)/i.test(text(value)) ? '' : text(value);
  const [hr, minutes] = parts;
  // Seconds are deliberately not rendered: PT0S means "unset", and no recipe times a step to the second.
  return [hr && `${hr} hr`, minutes && `${minutes} min`].filter(Boolean).join(' ');
};

// There is no field for the total, so it joins the cook time, and only when leaving it out would
// mislead: it is all the page gives, or resting adds an hour or more to prep plus cook.
const times = (node) => {
  const [prep, cook, total] = [node.prepTime, node.cookTime, node.totalTime].map(first);
  const [prepTime, cookTime, totalTime] = [prep, cook, total].map(duration);
  // Prose such as "about 30 minutes" is NaN here, so no comparison with it is ever true.
  const minutes = (value) => {
    const [hr, min] = hoursMinutes(text(value) || 'PT0M') ?? [NaN, NaN];
    return hr * 60 + min;
  };
  const show = totalTime && ((!prepTime && !cookTime) || minutes(total) - minutes(prep) - minutes(cook) >= 60);
  if (!show) return { prepTime, cookTime };
  if (!hoursMinutes(total)) return { prepTime, cookTime: totalTime }; // Prose, kept as written.
  return { prepTime, cookTime: cookTime ? `${cookTime} (${totalTime} total)` : `${totalTime} total` };
};

// image is a string, an ImageObject, or an array of either. recipeFrom drops anything not http(s),
// so a site publishing "/uploads/photo.jpg" or "//cdn/photo.jpg" would silently lose its picture —
// resolve against the page URL first.
const image = (value, base) => {
  const one = first(value);
  const raw = typeof one === 'string' ? one : text(one?.url);
  try {
    const { href, protocol } = new URL(raw, base);
    return raw && /^https?:$/.test(protocol) ? href : '';
  } catch {
    return '';
  }
};

// --- JSON-LD ------------------------------------------------------------------------------------

const SCRIPTS = /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi;

// A page can carry several blocks, and the Recipe is routinely one node inside an @graph.
function* nodes(value) {
  if (Array.isArray(value)) for (const item of value) yield* nodes(item);
  else if (value && typeof value === 'object') {
    yield value;
    yield* nodes(value['@graph']);
  }
}

const isRecipe = (node) => [].concat(node['@type'] ?? []).some((type) => String(type).toLowerCase() === 'recipe');

const recipeNode = (html) =>
  [...html.matchAll(SCRIPTS)]
    .flatMap((match) => {
      try {
        return [...nodes(JSON.parse(match[1]))];
      } catch {
        return []; // One malformed block must not hide a good one further down the page.
      }
    })
    .find(isRecipe);

// --- microdata ----------------------------------------------------------------------------------

const PROPS = ['name', 'description', 'image', 'recipeYield', 'prepTime', 'cookTime', 'totalTime', 'recipeCategory', 'recipeCuisine', 'recipeIngredient', 'ingredients', 'recipeInstructions'];
const LISTS = ['recipeIngredient', 'ingredients', 'recipeInstructions'];
const RECIPE = '[itemtype$="schema.org/Recipe"]';

const CHUNK = 64 * 1024;

// Only for pages with no JSON-LD Recipe: Smitten Kitchen and other blogs on Jetpack's recipe card.
// Returns the shape a JSON-LD node has, so everything downstream is shared.
// ponytail: nested scopes are not modelled, the first value of a single-value property wins. The
// writer reviews the result; model scopes if a real site comes out wrong.
const microdataNode = async (html) => {
  // Most pages reaching here have no microdata at all, and parsing costs milliseconds per megabyte
  // against the free plan's 10 ms of CPU. Skip a page with no Recipe scope, start at the first one,
  // and stop feeding the parser once a usable recipe has closed (what follows is mostly comments).
  // The same test as the RECIPE selector (an itemtype ending in schema.org/Recipe), loosened to
  // catch every page the selector would, and a few more.
  const start = html.search(/itemtype\s*=\s*["']?[^"'>]*schema\.org\/Recipe(?=["'\s>])/i);
  if (start < 0) return null;
  // A match inside a script, style or comment is a decoy the parser cannot tell from markup when it
  // starts there. Parse the whole page then, so it sees what is code.
  const opened = (open, close) => html.lastIndexOf(open, start) > html.lastIndexOf(close, start);
  const quoted = opened('<script', '</script') || opened('<style', '</style') || opened('<!--', '-->');
  let at = quoted ? 0 : html.lastIndexOf('<', start);
  let done = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    pull(controller) {
      if (done || at >= html.length) return controller.close();
      // Cut at a '<', so no tag is split across chunks.
      const cut = html.lastIndexOf('<', at + CHUNK);
      const end = at + CHUNK >= html.length ? html.length : cut > at ? cut : at + CHUNK;
      // HTMLRewriter does not close a <p> at a <div>, so WordPress's "<p><div>...</p>" would end the
      // div early. A plain <p> matters here only as a line break, so make it one.
      controller.enqueue(encoder.encode(html.slice(at, end).replace(/<p\b(?![^>]*\bitemprop)[^>]*>/gi, '<br>')));
      at = end;
    },
  });
  const recipes = []; // One per Recipe scope, so a "related recipes" teaser cannot blend into the real one.
  let current = null; // The value that text is being collected into.
  let code = false; // Inside a <script> or <style>, whose text is not recipe text.
  await new HTMLRewriter()
    .on(RECIPE, {
      element(el) {
        const recipe = {};
        recipes.push(recipe);
        try {
          el.onEndTag(() => void (done ||= LISTS.some((prop) => recipe[prop])));
        } catch {
          // A void element such as <link> can carry the itemtype but has no end tag and no content.
        }
      },
    })
    // Jetpack marks its directions with a class and no itemprop.
    .on(`${RECIPE} [itemprop], ${RECIPE} .jetpack-recipe-directions`, {
      element(el) {
        const node = recipes.at(-1);
        const prop = el.getAttribute('itemprop') ?? 'recipeInstructions';
        if (!PROPS.includes(prop) || (node[prop] && !LISTS.includes(prop))) return;
        const value = el.getAttribute('content') ?? el.getAttribute('datetime') ?? (prop === 'image' ? el.getAttribute('src') ?? '' : null);
        const slot = { text: text(value), breaks: prop === 'recipeInstructions' };
        if (value === null) {
          try {
            el.onEndTag(() => void (current === slot && (current = null)));
          } catch {
            return; // A void element such as <meta> with no content has no text either.
          }
          current = slot;
        }
        (node[prop] ??= []).push(slot);
      },
    })
    .on(`${RECIPE} script, ${RECIPE} style`, {
      element(el) {
        code = true;
        el.onEndTag(() => void (code = false));
      },
    })
    .on(`${RECIPE} *`, {
      element(el) {
        // Any tag separates words, as text() does for JSON-LD; text() later folds the extra spaces.
        if (current) current.text += current.breaks && /^(p|li|div|br)$/.test(el.tagName) ? '\n' : ' ';
      },
      // A line break in the source is only a space; the tags above are what separate steps.
      text(chunk) {
        if (current && !code) current.text += chunk.text.replace(/\s+/g, ' ');
      },
    })
    .transform(new Response(body))
    .text()
    .catch(() => ''); // Markup the parser refuses is an unextractable page, not a server error.
  const found = recipes.find((recipe) => LISTS.some((prop) => recipe[prop]));
  if (!found) return null;
  const node = Object.fromEntries(Object.entries(found).map(([prop, slots]) => [prop, slots.map((slot) => slot.text)]));
  // Jetpack puts its label inside the value: "Servings: 32 cookies".
  node.recipeYield = text(node.recipeYield?.[0]).replace(/^(servings|serves|yields?|makes)\s*:\s*/i, '');
  return node;
};

// Tags come free: the site's own category and cuisine match how the 16 migrated recipes are tagged.
// Either can be an array or one comma-separated string; text() turns anything else into nothing.
const tags = (...values) => values.flatMap((value) => (Array.isArray(value) ? value : text(value).split(','))).map(text).filter(Boolean);

// Recipe plugins publish the number alone and then with its unit: ["4", "4 loaves"]. Take the one with words.
const servings = (value) => [].concat(value ?? []).map(text).find((entry) => /\p{L}/u.test(entry)) ?? text(first(value));

const openGraph = (html, property) =>
  text(new RegExp(`<meta[^>]+property=["']og:${property}["'][^>]+content=(["'])(.*?)\\1`, 'i').exec(html)?.[2]);

const siteName = (html, url) => openGraph(html, 'site_name') || new URL(url).hostname.replace(/^www\./, '');

// Page in, the input shape recipeFrom accepts out. No slug, no validation, no saving — recipes.js
// owns all three, and nothing here is stored until the writer presses Save in the form.
const extract = async (html, url) => {
  const node = recipeNode(html) ?? (await microdataNode(html));
  if (!node) return null;
  return {
    title: text(first(node.name)),
    description: text(first(node.description)),
    tags: tags(node.recipeCategory, node.recipeCuisine),
    servings: servings(node.recipeYield),
    ...times(node),
    image: image(node.image, url) || image(openGraph(html, 'image'), url),
    ingredients: lines(node.recipeIngredient ?? node.ingredients),
    steps: lines(node.recipeInstructions),
    source: { url, name: siteName(html, url) },
  };
};

// This endpoint fetches a URL the writer supplies, so it is a fetch proxy for anyone holding the
// shared password — and following redirects means a public link can land somewhere private. Refuse
// anything that is not a public hostname, before and after the redirect chain.
// ponytail: name-based, so it does not catch a public name resolving to a private address (DNS
// rebinding). Cloudflare Workers cannot reach RFC1918 space anyway; this blocks the obvious probes.
const PRIVATE_HOST =
  /^(localhost$|.*\.local$|.*\.internal$|\[|0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i;

const isPublic = (value) => {
  try {
    const { protocol, hostname } = new URL(value);
    return /^https?:$/.test(protocol) && !PRIVATE_HOST.test(hostname) && hostname.includes('.');
  } catch {
    return false;
  }
};

// A pin is not a recipe page: the real URL is buried in the JSON Pinterest embeds. Pull the first
// off-site link out and extract from that instead.
// ponytail: best-effort by construction. Pinterest's robots.txt disallows everything and this
// depends on their embedded JSON shape, so it is expected to break — when it does, the writer gets
// the ordinary paste-by-hand message. No retries, no caching, no propping it up.
const PIN = /^(([a-z]+\.)?pinterest\.(com?\.)?[a-z]{2,3}|pin\.it)$/i; // au.pinterest.com and the like answer for themselves.
const PIN_IMAGE = /(^|\.)pinimg\.com$/i; // Pinterest's image CDN, listed before or after the source link at random.

const pinTarget = (html) => {
  for (const [, link] of html.matchAll(/"(?:link|url)"\s*:\s*"(https?:\/\/[^"]+)"/gi)) {
    const candidate = link.replace(/\\\//g, '/');
    try {
      const { hostname } = new URL(candidate);
      if (!PIN.test(hostname) && !PIN_IMAGE.test(hostname) && isPublic(candidate)) return candidate;
    } catch {
      // Not a URL we can use; keep looking.
    }
  }
  return null;
};

// justtherecipe.com is an app shell with no recipe in its HTML; the real page is its ?url= parameter.
const unwrap = (link) => {
  const { hostname, searchParams } = new URL(link);
  return (/^(www\.)?justtherecipe\.com$/i.test(hostname) && searchParams.get('url')) || link;
};

// Every outbound request goes through here, so this is where the public-host rule is enforced.
const fetchPage = async (link) => {
  const url = isPublic(link) ? unwrap(link) : link;
  if (!isPublic(url)) return null;
  const response = await fetch(url, { headers: BROWSER }).catch(() => null);
  // response.url is where the redirect chain actually landed — re-check it, since the host that
  // was public at the start of the chain is not necessarily the host at the end of it.
  return response && isPublic(response.url || url) ? response : null;
};

export const onRequestPost = async (context) => {
  const denied = await requireAuth(context); // Belt and braces: _middleware.js checks this too.
  if (denied) return denied;

  const { url } = (await context.request.json().catch(() => ({}))) ?? {};
  if (!/^https?:\/\//i.test(String(url ?? '')))
    return Response.json({ error: 'Paste a recipe link starting with http:// or https://' }, { status: 400 });

  // redirect:'follow' is the default, so a shortened link already lands on the real page and
  // response.url is where it landed. Only pins need resolving by hand.
  let response = await fetchPage(url);
  if (response?.ok && PIN.test(new URL(response.url || url).hostname)) {
    const target = pinTarget(await response.text());
    // A pin whose source cannot be found gets the same message as any page that cannot be fetched.
    response = target ? await fetchPage(target) : null;
  }
  if (!response?.ok) return Response.json({ error: REFUSALS.includes(response?.status) ? REFUSED : NOT_FETCHED }, { status: 502 });
  // Untrusted endpoint: only parse what claims to be HTML, so a PDF or a video is refused cheaply
  // rather than read into memory and run through the script regex.
  if (!/html/i.test(response.headers.get('content-type') ?? '')) return Response.json({ error: BY_HAND }, { status: 422 });

  const recipe = await extract(await response.text(), response.url || url);
  if (!recipe?.ingredients.length && !recipe?.steps.length) return Response.json({ error: BY_HAND }, { status: 422 });

  return Response.json(recipeFrom(recipe));
};

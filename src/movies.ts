// Lists the movies BookMyShow shows for a city, as JSON on stdout:
//
//   pnpm movies kochi                 now showing + upcoming
//   pnpm movies kochi --now           only now showing
//   pnpm movies kochi --upcoming      only upcoming
//   pnpm movies kochi --days 90       upcoming releases in the next 90 days
//                                     (default 30)
//
// Each entry has the `name`, `slug` and `code` that config.json needs, plus
// a `release_date` ("YYYY-MM-DD") for movies that are not out yet.
// Progress and errors go to stderr, so stdout can be piped into jq.
import puppeteer, { type Page } from "puppeteer";

const BMS_ORIGIN = "https://in.bookmyshow.com";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 20000;
const FETCH_ATTEMPTS = 3;
// The upcoming list is long (800+ entries, ~32 a page) and BMS rate-limits
// after ~25 quick requests. It is sorted by release date, so paging stops
// at the first page that goes past the requested window; MAX_PAGES is only
// a safety net.
const DEFAULT_DAYS = 30;
const MAX_PAGES = 15;
const PAGE_DELAY_MS = 750;

interface Movie {
  name: string;
  slug: string;
  code: string;
  status: "now_showing" | "upcoming";
  // "YYYY-MM-DD". Always set for upcoming; null for now showing, unless
  // the movie is also on the upcoming list (advance booking open).
  release_date: string | null;
  languages: string[];
  url: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Upcoming cards only carry the release date as a text overlay on the
// poster: the image URL has an `ie-<base64>` segment that decodes to
// e.g. "18, Dec 2026". (Now-showing posters use the same slot for likes.)
function releaseDate(imageUrl: string): string | null {
  for (const match of imageUrl.matchAll(/ie-([^,:/]+)/g)) {
    let text: string;
    try {
      text = Buffer.from(decodeURIComponent(match[1]), "base64").toString("utf8");
    } catch {
      continue;
    }
    const date = text.match(/^\s*(\d{1,2}),?\s+([A-Za-z]{3})[a-z]*\s+(\d{4})\s*$/);
    if (!date) continue;
    const month = MONTHS.indexOf(date[2].toLowerCase());
    if (month === -1) continue;
    return `${date[3]}-${String(month + 1).padStart(2, "0")}-${date[1].padStart(2, "0")}`;
  }
  return null;
}

function cardLine(card: Json, index: number): string {
  return (card?.text?.[index]?.components ?? [])
    .map((component: Json) => component?.text ?? "")
    .join("")
    .trim();
}

function parseCards(data: Json, status: Movie["status"]): Movie[] {
  const movies: Movie[] = [];
  for (const listing of data?.listings ?? []) {
    for (const card of listing?.cards ?? []) {
      // Movie cards link to /movies/<city>/<slug>/<code>; banners don't.
      const link = String(card?.ctaUrl ?? "").match(/\/movies\/[^/]+\/([^/?#]+)\/(ET\d+)/);
      if (!link) continue;
      const languages =
        status === "now_showing"
          ? // Third line of a now-showing card: "English, Hindi, Tamil".
            cardLine(card, 2).split(",").map((language) => language.trim().toLowerCase())
          : String(card?.analytics?.language ?? "").toLowerCase().split("|");
      movies.push({
        name: cardLine(card, 0) || card?.analytics?.title || card?.image?.altText || link[1],
        slug: link[1],
        code: link[2],
        status,
        release_date: status === "upcoming" ? releaseDate(String(card?.image?.url ?? "")) : null,
        languages: languages.filter(Boolean),
        url: card.ctaUrl,
      });
    }
  }
  return movies;
}

// The explore pages load their cards from this JSON endpoint. It only
// answers requests that look like the page's own (same-origin, with the
// x-* headers and the bmsId cookie), so it is fetched from inside the tab.
async function fetchListing(page: Page, path: string): Promise<Json> {
  const bmsId = (await page.cookies()).find((cookie) => cookie.name === "bmsId")?.value ?? "";
  const headers = {
    accept: "application/json, text/plain, */*",
    "x-app-code": "WEB",
    "x-platform": "WEB",
    "x-platform-code": "DESKTOP-WEB",
    "x-location-selection": "manual",
    "x-region-code": "",
    "x-latitude": "",
    "x-longitude": "",
    "x-segments": "",
    "x-bms-id": bmsId.replace(/"/g, ""),
  };

  let failure = "";
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    // No named helpers in the callback: tsx/esbuild wraps those in a
    // `__name` call that doesn't exist inside the page.
    const res = await page.evaluate(
      async (path, headers, timeoutMs) => {
        try {
          const res = await fetch(path, { headers, signal: AbortSignal.timeout(timeoutMs) });
          return { status: res.status, body: await res.text() };
        } catch (err) {
          return { status: 0, body: String(err) };
        }
      },
      path,
      headers,
      FETCH_TIMEOUT_MS
    );
    if (res.status === 200) {
      try {
        return JSON.parse(res.body);
      } catch {
        failure = "response is not JSON";
      }
    } else {
      // An unknown city slug gets a 422 with a "nothing here" page.
      if (res.status === 422 || res.status === 404) {
        throw new Error(`BookMyShow has no movie listing at ${path.split("?")[0]} (is the city name right?)`);
      }
      failure = `HTTP ${res.status}: ${res.body.slice(0, 200)}`;
      // 4xx other than a block/rate limit won't change on a retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 403 && res.status !== 429) break;
    }
    if (attempt < FETCH_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
  }
  throw new Error(`${path} failed (${failure})`);
}

// Fetches a listing and every following page of it. Now showing comes as a
// single page; upcoming is paged with a scrollId/pageId cursor.
async function fetchMovies(
  page: Page,
  route: string,
  status: Movie["status"],
  // Upcoming only: keep releases from `from` to `until` ("YYYY-MM-DD").
  window?: { from: string; until: string }
): Promise<Movie[]> {
  const base = `/api/explore/v1/discover/${route}?embedded=true`;
  const movies = new Map<string, Movie>();
  let path = base;
  for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
    let data: Json;
    try {
      data = await fetchListing(page, path);
    } catch (err) {
      // Keep the pages already fetched rather than losing the whole list.
      if (pageNo === 1) throw err;
      console.error(`Warning: stopped early, ${err instanceof Error ? err.message : String(err)}`);
      break;
    }
    const before = movies.size;
    const cards = parseCards(data, status);
    let pastWindow = false;
    for (const movie of cards) {
      if (window) {
        // Undated titles come after every dated one, so they end the list too.
        if (!movie.release_date || movie.release_date > window.until) {
          pastWindow = true;
          continue;
        }
        if (movie.release_date < window.from) continue;
      }
      if (!movies.has(movie.code)) movies.set(movie.code, movie);
    }
    console.error(`${route}: page ${pageNo}, ${movies.size} movies`);
    // Stop when there is no cursor, the window is covered, or the page
    // brought nothing new.
    if (!data?.scrollId || !data?.pageId || pastWindow) break;
    if (!window && movies.size === before) break;
    if (cards.length === 0) break;
    const params = new URLSearchParams({ scrollId: data.scrollId, pageId: String(data.pageId) });
    path = `${base}&${params}`;
    if (pageNo < MAX_PAGES) await new Promise((resolve) => setTimeout(resolve, PAGE_DELAY_MS));
  }
  return [...movies.values()];
}

// Local calendar date `offsetDays` from today, as "YYYY-MM-DD".
function isoDate(offsetDays: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function usage(): never {
  console.error("Usage: movies <city> [--now | --upcoming] [--days <n>]");
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  let city = "";
  let only: Movie["status"] | null = null;
  let days = DEFAULT_DAYS;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--now") only = "now_showing";
    else if (arg === "--upcoming") only = "upcoming";
    else if (arg === "--days") {
      days = Number(args[++i]);
      if (!Number.isInteger(days) || days < 1) usage();
    } else if (arg.startsWith("-") || city) usage();
    else city = arg;
  }
  if (!city) usage();
  // BMS city slugs are lowercase and hyphenated ("navi-mumbai").
  city = city.trim().toLowerCase().replace(/\s+/g, "-");

  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-blink-features=AutomationControlled"],
  });
  try {
    const page = await browser.newPage();
    await page.setUserAgent(USER_AGENT);
    // The tab only exists to give fetches a same-origin context.
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const skip = ["image", "font", "media", "stylesheet"].includes(req.resourceType());
      (skip ? req.abort() : req.continue()).catch(() => {});
    });
    await page.goto(`${BMS_ORIGIN}/explore/movies-${city}`, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    const movies = new Map<string, Movie>();
    if (only !== "upcoming") {
      for (const movie of await fetchMovies(page, `movies-${city}`, "now_showing")) {
        movies.set(movie.code, movie);
      }
    }
    if (only !== "now_showing") {
      const window = { from: isoDate(0), until: isoDate(days) };
      for (const movie of await fetchMovies(page, `upcoming-movies-${city}`, "upcoming", window)) {
        // A movie with advance booking open is on both lists: keep it as
        // now showing, with the release date from the upcoming card.
        const showing = movies.get(movie.code);
        if (showing) showing.release_date = movie.release_date;
        else movies.set(movie.code, movie);
      }
    }
    console.log(JSON.stringify([...movies.values()], null, 2));
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

// CIPHER free market scanner v3 — no API keys, no AI costs.
// Runs on GitHub Actions before the open and after the close, builds the site's data/ folder.
//  • reads market news from many free feeds (Google News, Yahoo, CNBC, MarketWatch, Nasdaq, Seeking Alpha, Benzinga, Investing.com)
//  • measures buzz (headline mentions + StockTwits + Reddit via ApeWisdom + Yahoo trending)
//  • rates every Nasdaq-listed stock (+ the biggest NYSE/AMEX names) short- and long-term
//  • finds daily / weekly / monthly support & resistance levels with plain-English reasons
//  • writes candle data so the app can chart M, W, D, 4H, 1H, 15, 10, 5, 3, 2, 1-minute
// Usage: node scan.mjs [premarket|close|auto] [--force]
import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const DATA = path.join(ROOT, "data");
const SITE = (process.env.SITE_URL || "").replace(/\/$/, "");
const MIN_VOLUME = Number(process.env.MIN_VOLUME || 100000);   // average shares per day for trade ideas
const MIN_MOVE = Number(process.env.MIN_MOVE || 2);            // % daily move wanted
const MIN_PRICE = Number(process.env.MIN_PRICE || 5);          // trade ideas only (ratings cover everything ≥ $1)
const PICKS = Number(process.env.PICKS || 30);
const force = process.argv.includes("--force");
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", "Accept": "application/json,application/xml,text/xml,text/plain,*/*" };

/* ---------- Eastern time ---------- */
function et(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, wd: p.weekday, h: +p.hour % 24, m: +p.minute };
}
// seconds to add to a UTC timestamp so charts show New York time
function etOffset(tsSec) {
  const d = new Date(tsSec * 1000);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(d).map(x => [x.type, x.value]));
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUTC - d.getTime()) / 1000);
}
const now = et();
let mode = process.argv.find(a => a === "premarket" || a === "close") || (now.h < 12 ? "premarket" : "close");
const num = v => { const n = parseFloat(String(v ?? "").replace(/[$,%\s]/g, "")); return isFinite(n) ? n : null; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = n => n == null || !isFinite(n) ? null : Math.round(n * 100) / 100;
const rp = n => n == null ? null : n >= 100 ? Math.round(n * 100) / 100 : n >= 1 ? Math.round(n * 1000) / 1000 : Math.round(n * 10000) / 10000;
async function get(url, type = "json", tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (r.ok) return type === "json" ? await r.json() : await r.text();
      if (r.status === 404 || r.status === 403) return null; } catch {}
    await sleep(700 * (i + 1));
  }
  return null;
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); await sleep(60); } }));
  return out;
}
function setOutput(k, v) { if (process.env.GITHUB_OUTPUT) return fs.appendFile(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); }
async function siteJSON(file) { if (!SITE) return null; return get(`${SITE}/data/${file}?t=${Date.now()}`, "json", 2); }

if (!force) {
  if (now.wd === "Sat" || now.wd === "Sun") { console.log("Weekend — skipping."); process.exit(0); }
  const ok = mode === "premarket" ? (now.h >= 7 && now.h < 9) : (now.h >= 16 && now.h < 18);
  if (!ok) { console.log(`Outside the ${mode} window (${now.h}:${now.m} ET) — skipping.`); process.exit(0); }
  const prev = await siteJSON(`${mode}.json`);
  if (prev?.date_et === now.date) { console.log("Already scanned."); process.exit(0); }
}
console.log(`CIPHER ${mode} scan · ${now.date} ${now.h}:${String(now.m).padStart(2, "0")} ET`);
await fs.mkdir(path.join(DATA, "c"), { recursive: true });

/* ======================= 1. THE WHOLE MARKET ======================= */
const SCREEN = ex => `https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&download=true${ex ? `&exchange=${ex}` : ""}`;
const rowsOf = j => j?.data?.rows || j?.data?.table?.rows || [];
const exMap = {}, rowMap = new Map();
for (const ex of ["nasdaq", "nyse", "amex"]) {
  for (const x of rowsOf(await get(SCREEN(ex)))) {
    const t = String(x.symbol || "").trim().replace("/", "-");
    if (!t || /[\^~ ]/.test(t)) continue;
    exMap[t] = ex.toUpperCase();
    rowMap.set(t, { ticker: t, ex: ex.toUpperCase(), name: cleanName(x.name), price: num(x.lastsale), pct: num(x.pctchange), volume: num(x.volume), mcap: num(x.marketCap) || 0, sector: x.sector || "", industry: x.industry || "" });
  }
}
if (!rowMap.size) for (const x of rowsOf(await get(SCREEN()))) { const t = String(x.symbol || "").trim().replace("/", "-"); if (t && !/[\^~ ]/.test(t)) rowMap.set(t, { ticker: t, ex: "", name: cleanName(x.name), price: num(x.lastsale), pct: num(x.pctchange), volume: num(x.volume), mcap: num(x.marketCap) || 0, sector: x.sector || "", industry: x.industry || "" }); }
if (!rowMap.size) throw new Error("Could not load the market screener from nasdaq.com");
const all = [...rowMap.values()];
console.log(`Market: ${all.length} listed stocks (${all.filter(x => x.ex === "NASDAQ").length} on Nasdaq)`);
function cleanName(n) { return String(n || "").replace(/ (Common Stock|Ordinary Shares|Class [A-C] (Common Stock|Ordinary Shares)|American Depositary Shares|Common Shares|Depositary Shares).*$/i, "").replace(/\s+/g, " ").trim().slice(0, 60); }

/* ======================= 2. NEWS FROM EVERYWHERE ======================= */
const FEEDS = [
  ["Google News", "https://news.google.com/rss/search?q=stock+market+when:1d&hl=en-US&gl=US&ceid=US:en"],
  ["Google News", "https://news.google.com/rss/search?q=stocks+premarket+OR+%22after+hours%22+when:1d&hl=en-US&gl=US&ceid=US:en"],
  ["Google News", "https://news.google.com/rss/search?q=earnings+stock+when:1d&hl=en-US&gl=US&ceid=US:en"],
  ["Google News", "https://news.google.com/rss/search?q=shares+surge+OR+soar+OR+plunge+OR+tumble+when:1d&hl=en-US&gl=US&ceid=US:en"],
  ["Google News", "https://news.google.com/rss/search?q=analyst+upgrade+OR+downgrade+stock+when:1d&hl=en-US&gl=US&ceid=US:en"],
  ["Google News", "https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en"],
  ["Yahoo Finance", "https://finance.yahoo.com/news/rssindex"],
  ["CNBC", "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114"],
  ["CNBC", "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664"],
  ["CNBC", "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=15839135"],
  ["MarketWatch", "https://feeds.content.dowjones.io/public/rss/mw_topstories"],
  ["MarketWatch", "https://feeds.content.dowjones.io/public/rss/mw_marketpulse"],
  ["Seeking Alpha", "https://seekingalpha.com/market_currents.xml"],
  ["Benzinga", "https://www.benzinga.com/feed"],
  ["Investing.com", "https://www.investing.com/rss/news_25.rss"],
  ["Fox Business", "https://moxie.foxbusiness.com/google-publisher/markets.xml"],
];
const decode = s => String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;|&#8217;|&rsquo;/g, "'").replace(/&#8216;|&lsquo;/g, "'").replace(/&#822[01];|&[lr]dquo;/g, '"').replace(/&#8211;|&ndash;/g, "–").replace(/&#8212;|&mdash;/g, "—").replace(/&nbsp;/g, " ").replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/\s+/g, " ").trim();
const tag = (block, t) => { const m = block.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, "i")); return m ? decode(m[1]) : ""; };
function parseFeed(xml, feedName) {
  const out = [];
  for (const m of xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)) {
    const b = m[0];
    let title = tag(b, "title"); if (!title) continue;
    let link = tag(b, "link"); if (!link) { const h = b.match(/<link[^>]+href="([^"]+)"/i); link = h ? h[1] : ""; }
    const when = Date.parse(tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date")) || null;
    let source = tag(b, "source") || feedName;
    const sfx = title.match(/ [-|–] ([^-|–]{2,40})$/);   // "Headline - Reuters" → source Reuters
    if (sfx) { if (feedName === "Google News" || feedName === "Yahoo Finance" || source === feedName) source = sfx[1].trim(); title = title.slice(0, sfx.index).trim(); }
    const desc = tag(b, "description").slice(0, 300);
    if (!/^https:\/\//.test(link)) link = null;
    out.push({ title, link, source, time: when, desc });
  }
  return out;
}
const feedTexts = await pool(FEEDS, 6, ([, url]) => get(url, "text", 2));
let articles = [];
FEEDS.forEach(([name], i) => { if (feedTexts[i]) articles.push(...parseFeed(feedTexts[i], name)); });
const cutoff = Date.now() - 36 * 3600e3;
const FOREIGN = /[\u0400-\u04FF\u0590-\u06FF\u0900-\u0DFF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;   // English-language news only
const seen = new Set();
articles = articles.filter(a => (!a.time || a.time > cutoff) && !FOREIGN.test(a.title + " " + a.source)).filter(a => { const k = a.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 70); if (seen.has(k)) return false; seen.add(k); return true; });
console.log(`News: ${articles.length} fresh articles from ${new Set(articles.map(a => a.source)).size} sources (${feedTexts.filter(Boolean).length}/${FEEDS.length} feeds answered)`);

/* ---------- who is each headline about? ---------- */
const COMMON = new Set("A I AI AM AN ARE AT BE BY CEO CFO CPI DO EPS ETF EV FDA FED FOR GDP GO HAS HE IF IN IPO IS IT ME MY NO NOW OF OK ON ONE OR OUT PM PPI SEC SO THE TO UK UP US USA WE ALL NEW BIG BEST CAN BUY SELL HOLD TOP LOW HIGH OPEN RUN".split(" "));
const GENERIC = new Set("american general united first national global international energy digital bank capital health realty trust royal southern western eastern northern republic public advanced applied data live match booking target bancorp financial holdings group company technologies systems solutions pharmaceuticals therapeutics resources partners industries enterprises entertainment communications medical properties services brands products networks software semiconductor interactive acquisition".split(" "));
const ALIAS = { NDAQ: [], ICE: [], CBOE: [], CME: [], NWS: ["News Corp"], NWSA: [], GOOGL: ["Google", "Alphabet"], GOOG: [], META: ["Meta", "Facebook"], AMZN: ["Amazon"], BRK: [], "BRK-B": ["Berkshire"], TSLA: ["Tesla"], NVDA: ["Nvidia", "NVIDIA"], MSFT: ["Microsoft"], AAPL: ["Apple"], NFLX: ["Netflix"], AMD: ["AMD"], INTC: ["Intel"], AVGO: ["Broadcom"], ORCL: ["Oracle"], CRM: ["Salesforce"], PLTR: ["Palantir"], COIN: ["Coinbase"], MSTR: ["MicroStrategy", "Strategy"], WMT: ["Walmart"], JPM: ["JPMorgan"], GS: ["Goldman"], BA: ["Boeing"], DIS: ["Disney"], NKE: ["Nike"], SBUX: ["Starbucks"], UBER: ["Uber"], ABNB: ["Airbnb"], SHOP: ["Shopify"], SNOW: ["Snowflake"], LLY: ["Eli Lilly", "Lilly"], NVO: ["Novo Nordisk"], UNH: ["UnitedHealth"], COST: ["Costco"], HD: ["Home Depot"], MU: ["Micron"], ARM: ["Arm Holdings"], SMCI: ["Supermicro", "Super Micro"], RIVN: ["Rivian"], LCID: ["Lucid"], GME: ["GameStop"], AMC: ["AMC"], HOOD: ["Robinhood"], SOFI: ["SoFi"], RDDT: ["Reddit"], CRWD: ["CrowdStrike"], PANW: ["Palo Alto"], ADBE: ["Adobe"], QCOM: ["Qualcomm"], TSM: ["TSMC", "Taiwan Semiconductor"], BABA: ["Alibaba"], PDD: ["Temu", "PDD"], V: ["Visa"], MA: ["Mastercard"], PYPL: ["PayPal"], XOM: ["Exxon"], CVX: ["Chevron"], F: ["Ford"], GM: ["GM", "General Motors"], T: ["AT&T"], VZ: ["Verizon"], KO: ["Coca-Cola"], PEP: ["PepsiCo"], MCD: ["McDonald's"], TGT: ["Target"], LULU: ["Lululemon"], DELL: ["Dell"], HPQ: ["HP Inc"], IBM: ["IBM"], CSCO: ["Cisco"], ASML: ["ASML"], SPOT: ["Spotify"], DKNG: ["DraftKings"], RBLX: ["Roblox"], SNAP: ["Snap"], PINS: ["Pinterest"], ZM: ["Zoom"], DOCU: ["DocuSign"], NET: ["Cloudflare"], DDOG: ["Datadog"], MRNA: ["Moderna"], PFE: ["Pfizer"], JNJ: ["Johnson & Johnson"], BAC: ["Bank of America"], C: ["Citigroup", "Citi"], WFC: ["Wells Fargo"], MS: ["Morgan Stanley"] };
const nameIndex = [];
const bigOnes = [...all].sort((a, b) => b.mcap - a.mcap).slice(0, 1500);
for (const s of bigOnes) {
  const names = ALIAS[s.ticker] ?? (() => {
    let n = s.name.replace(/,? (Inc\.?|Incorporated|Corp\.?|Corporation|Company|Co\.|Ltd\.?|Limited|plc|PLC|N\.V\.|S\.A\.|SE|AG|Holdings?|Group|L\.P\.|LP|\.com)\b.*$/i, "").trim();
    n = n.replace(/\.com$/i, "");
    if (n.length < 4 || GENERIC.has(n.toLowerCase()) || n.split(" ").every(w => GENERIC.has(w.toLowerCase()))) return [];
    return [n];
  })();
  for (const n of names) if (n && n.length >= 2) nameIndex.push([new RegExp(`(^|[^A-Za-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}('s)?(?![A-Za-z0-9])`), s.ticker]);
}
function tickersIn(title, desc = "") {
  const text = `${title} ${desc}`, found = new Set();
  for (const m of text.matchAll(/\$([A-Z]{1,5})\b/g)) if (rowMap.has(m[1])) found.add(m[1]);
  for (const m of text.matchAll(/\((?:(?:NASDAQ|NYSE|AMEX|NYSE American|OTC)\s*:\s*)?([A-Z]{1,5}(?:\.[A-Z])?)\)/g)) { const t = m[1].replace(".", "-"); if (rowMap.has(t) && !COMMON.has(t)) found.add(t); }
  for (const m of text.matchAll(/\b(?:NASDAQ|NYSE|AMEX)\s*:\s*([A-Z]{1,5})\b/g)) if (rowMap.has(m[1])) found.add(m[1]);
  for (const [re, t] of nameIndex) if (re.test(title)) found.add(t);   // company names only from the headline itself
  return [...found].slice(0, 6);
}
// corporate filings / routine press releases: kept for a stock's own page, but not counted as market buzz or top stories
const PR = /\b(declares?|announces? (the )?(pricing|closing|date|appointment|dividend|participation|conference|launch of|completion)|to (present|participate|host|report)|conference call|webcast|dividend|form (s-1|8-k|10-[kq])|offer letter|non-compliance|deficiency|pension|annual meeting|shareholder letter|investor day|registration statement|closing of|pricing of|notice of|trading suspension|board of directors|appoints?|names .* (ceo|cfo|chief))\b/i;
const MAJOR = /^(Reuters|Bloomberg|CNBC|The Wall Street Journal|WSJ|MarketWatch|Barron's|Yahoo Finance|Financial Times|Investor's Business Daily|Business Insider|Forbes|Fortune|Axios|Associated Press|AP News|The New York Times|CNN|Fox Business|Benzinga|Seeking Alpha|TheStreet|Motley Fool|The Motley Fool|Investopedia|Zacks|Investing.com|Kiplinger|Morningstar|Quartz)/i;
for (const a of articles) { a.tickers = tickersIn(a.title, a.desc || ""); a.pr = PR.test(a.title); a.major = MAJOR.test(a.source || ""); }

/* ---------- social buzz ---------- */
const [stw, ape, yt] = await Promise.all([
  get("https://api.stocktwits.com/api/2/trending/symbols.json"),
  get("https://apewisdom.io/api/v1.0/filter/all-stocks/page/1"),
  get("https://query1.finance.yahoo.com/v1/finance/trending/US?count=25"),
]);
const buzz = new Map();
const B = t => { if (!buzz.has(t)) buzz.set(t, { ticker: t, score: 0, headlines: 0, sources: new Set(), stocktwits: null, reddit: null, yahoo: null, top: [] }); return buzz.get(t); };
for (const a of articles) if (!a.pr) for (const t of a.tickers) { const b = B(t); b.headlines++; b.sources.add(a.source); if (b.top.length < 3) b.top.push(a.title); }
(stw?.symbols || []).forEach((s, i) => { const t = String(s.symbol || "").replace(".", "-"); if (rowMap.has(t)) B(t).stocktwits = i + 1; });
(ape?.results || []).slice(0, 50).forEach((s, i) => { const t = String(s.ticker || "").replace(".", "-"); if (rowMap.has(t)) { const b = B(t); b.reddit = { rank: i + 1, mentions: +s.mentions || 0, change: s.mentions_24h_ago ? Math.round((s.mentions / Math.max(1, s.mentions_24h_ago) - 1) * 100) : null }; } });
(yt?.finance?.result?.[0]?.quotes || []).forEach((q, i) => { const t = String(q.symbol || "").replace(".", "-"); if (rowMap.has(t)) B(t).yahoo = i + 1; });
for (const b of buzz.values()) {
  b.score = b.headlines * 2 + b.sources.size * 3 + (b.stocktwits ? 32 - b.stocktwits : 0) + (b.reddit ? Math.max(0, 30 - b.reddit.rank * 0.6) + Math.log10(1 + b.reddit.mentions) * 4 : 0) + (b.yahoo ? 26 - b.yahoo : 0);
  b.sources = [...b.sources].slice(0, 8);
}
const buzzList = [...buzz.values()].filter(b => b.score >= 6).sort((a, b) => b.score - a.score).slice(0, 40);
console.log(`Buzz: ${buzzList.length} names (StockTwits ${stw ? "ok" : "no"}, Reddit ${ape ? "ok" : "no"}, Yahoo trending ${yt ? "ok" : "no"})`);

/* ---------- key events: economic calendar + earnings ---------- */
const econ = [];
const ff = await get("https://nfs.faireconomy.media/ff_calendar_thisweek.json");
for (const e of Array.isArray(ff) ? ff : []) {
  if (e.country !== "USD" || !/high|medium/i.test(e.impact || "")) continue;
  const d = new Date(e.date); if (isNaN(d)) continue;
  econ.push({ time: d.toISOString(), title: e.title, impact: e.impact, forecast: e.forecast || null, previous: e.previous || null });
}
function nextWeekdays(count) { const out = []; let d = new Date(`${now.date}T12:00:00Z`); while (out.length < count) { const wd = d.getUTCDay(); if (wd && wd !== 6) out.push(d.toISOString().slice(0, 10)); d = new Date(d.getTime() + 864e5); } return out; }
const days = nextWeekdays(mode === "close" ? 4 : 3);
const earnings = new Map();
for (const d of days) for (const e of rowsOf(await get(`https://api.nasdaq.com/api/calendar/earnings?date=${d}`))) {
  const t = String(e.symbol || "").trim(); if (!t || earnings.has(t)) continue;
  earnings.set(t, { date: d, when: /pre/i.test(e.time) ? "before open" : /after/i.test(e.time) ? "after close" : "time not set", epsEst: e.epsForecast || null });
}
function earningsSoon(t) {
  const e = earnings.get(t); if (!e) return null;
  const nextDay = days.find(d => d > now.date) || days[1];
  if (mode === "premarket") { if (e.date === now.date) return e; if (e.date === nextDay && e.when === "before open") return e; }
  else { if (e.date === now.date && e.when === "after close") return e; if (e.date === nextDay) return e; }
  return null;
}

/* ======================= 3. WHICH STOCKS TO CHART & RATE ======================= */
// every Nasdaq stock ≥ $1 that actually trades, the biggest 400 anywhere, today's movers, and everything with buzz
const rateSet = new Map();
const add = (x, why) => { if (x && !rateSet.has(x.ticker)) rateSet.set(x.ticker, { ...x, why }); };
for (const x of all) if (x.ex === "NASDAQ" && (x.price ?? 0) >= 1 && (x.volume ?? 0) >= 30000) add(x, "nasdaq");
for (const x of [...all].sort((a, b) => b.mcap - a.mcap).slice(0, 400)) add(x, "big");
for (const x of [...all].filter(x => (x.price ?? 0) >= MIN_PRICE && (x.volume ?? 0) >= MIN_VOLUME).sort((a, b) => Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0)).slice(0, 250)) add(x, "mover");
for (const x of [...all].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0)).slice(0, 100)) add(x, "volume");
for (const b of buzzList) add(rowMap.get(b.ticker), "buzz");
for (const t of earnings.keys()) { const x = rowMap.get(t); if (x && earningsSoon(t) && x.mcap > 3e8) add(x, "earnings"); }
const list = [...rateSet.values()];
console.log(`Charting & rating ${list.length} stocks`);

/* ---------- candles (Yahoo Finance, free) ---------- */
const yahoo = (t, interval, range, prepost) => get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?range=${range}&interval=${interval}&includePrePost=${prepost}`, "json", 2);
function bars(j, shiftET) {
  const r = j?.chart?.result?.[0]; const q = r?.indicators?.quote?.[0]; if (!r?.timestamp || !q) return { bars: [], meta: r?.meta || {} };
  const off = shiftET ? etOffset(r.timestamp[r.timestamp.length - 1]) : 0;
  const out = [];
  r.timestamp.forEach((ts, i) => { const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i]; if ([o, h, l, c].some(v => v == null || !isFinite(v))) return; out.push({ t: ts + off, o, h, l, c, v: q.volume?.[i] || 0 }); });
  return { bars: out, meta: r.meta || {} };
}
const daily = await pool(list.map(x => x.ticker), 8, t => yahoo(t, "1d", "2y", false));
const monthlyMax = await pool(list.map(x => x.ticker), 8, t => get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?period1=0&period2=${Math.floor(Date.now() / 1000)}&interval=1mo`, "json", 2));   // the stock's whole history, month by month
console.log(`Daily charts: ${daily.filter(Boolean).length}/${list.length}`);
const idx = {}; for (const t of ["QQQ", "SPY", "DIA", "IWM"]) idx[t] = bars(await yahoo(t, "1d", "2y", false));

/* ======================= 4. INDICATORS, RATINGS, LEVELS ======================= */
const avg = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const emaArr = (arr, n) => { const k = 2 / (n + 1); let e = arr[0]; return arr.map(v => (e = v * k + e * (1 - k))); };
function rsi(cl, n = 14) { if (cl.length <= n) return null; let g = 0, l = 0; for (let i = cl.length - n; i < cl.length; i++) { const d = cl[i] - cl[i - 1]; if (d > 0) g += d; else l -= d; } return l === 0 ? 100 : 100 - 100 / (1 + g / l); }
function group(b, keyFn) { const out = []; let cur = null, ck = null; for (const x of b) { const k = keyFn(x.t); if (k !== ck) { if (cur) out.push(cur); cur = { ...x }; ck = k; } else { cur.h = Math.max(cur.h, x.h); cur.l = Math.min(cur.l, x.l); cur.c = x.c; cur.v += x.v; } } if (cur) out.push(cur); return out; }
const weekKey = t => { const d = new Date(t * 1000); const day = (d.getUTCDay() + 6) % 7; return Math.floor((t - day * 86400) / 86400 / 7) + "w"; };
const monthKey = t => { const d = new Date(t * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };

function analyse(b, meta) {
  if (!b || b.length < 30) return null;
  const L20 = b.slice(-21, -1), L20c = b.slice(-20);
  if (L20c.some(x => x.l <= 0 || x.h / x.l > 2.5)) return null;          // broken data (bad split etc.)
  const last = b[b.length - 1], prev = b[b.length - 2], cl = b.map(x => x.c);
  const chg = b.slice(1).map((x, i) => (x.c / b[i].c - 1) * 100), l20 = chg.slice(-20);
  const sma = n => cl.length >= n ? avg(cl.slice(-n)) : null;
  const sma20 = sma(20), sma50 = sma(50), sma200 = sma(200) ?? (cl.length >= 120 ? avg(cl) : null);
  const sma20prev = avg(cl.slice(-25, -5)), sma200prev = cl.length >= 220 ? avg(cl.slice(-220, -20)) : null;
  const yr = b.slice(-252), hi52 = Math.max(...yr.map(x => x.h)), lo52 = Math.min(...yr.map(x => x.l));
  const ago = n => b.length > n ? b[b.length - 1 - n].c : b[0].c;
  const avgVol = avg(L20.map(x => x.v || 0));
  const e12 = emaArr(cl.slice(-80), 12), e26 = emaArr(cl.slice(-80), 26);
  let streak = 0; for (let i = chg.length - 1; i >= 0; i--) { const s = Math.sign(chg[i]); if (!streak) streak = s; else if (s !== Math.sign(streak)) break; else streak += s; if (!s) break; }
  const hi20 = Math.max(...L20.map(x => x.h)), lo20 = Math.min(...L20.map(x => x.l));
  const pre = meta?.preMarketPrice ?? null, post = meta?.postMarketPrice ?? null;
  return {
    price: last.c, last_pct: chg[chg.length - 1], prev_close: prev.c, day_high: last.h, day_low: last.l,
    adr: avg(L20c.map(x => (x.h - x.l) / x.c * 100)), avg_abs_move: avg(l20.map(Math.abs)), days_2pct: l20.filter(x => Math.abs(x) >= MIN_MOVE).length,
    avg_vol: avgVol, rel_vol: avgVol ? (last.v || 0) / avgVol : null, sma20, sma50, sma200, sma20_rising: sma20 > sma20prev,
    sma200_rising: sma200prev ? sma200 > sma200prev : null, sma50_gt_200: sma50 && sma200 ? sma50 > sma200 : null, rsi: rsi(cl),
    hi20, lo20, near_hi: last.c >= hi20 * 0.985, near_lo: last.c <= lo20 * 1.015, broke_hi: last.c > hi20, broke_lo: last.c < lo20,
    hi52, lo52, ret1y: (last.c / yr[0].c - 1) * 100, ret3m: (last.c / ago(63) - 1) * 100, ret1m: (last.c / ago(21) - 1) * 100,
    macd_up: e12[e12.length - 1] > e26[e26.length - 1], streak, move5: (last.c / ago(5) - 1) * 100,
    pm_pct: pre && last.c ? (pre / last.c - 1) * 100 : null, post_pct: post && last.c ? (post / last.c - 1) * 100 : null
  };
}

const LABELS = [[2.75, "Strong Buy"], [1, "Buy"], [-0.99, "Medium (hold)"], [-2.74, "Sell"], [-Infinity, "Strong Sell"]];
const label = s => LABELS.find(([t]) => s >= t)[1];
const pc = n => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
function rate(c, a) {
  let s = 0; const sr = [];
  if (a.price > a.sma20) { s += 1; sr.push("Trading above its 20-day average — buyers have been in control lately"); } else { s -= 1; sr.push("Trading below its 20-day average — sellers have been in control lately"); }
  s += a.sma20_rising ? 0.5 : -0.5;
  if (a.macd_up) { s += 0.75; sr.push("Short-term momentum is pointing up"); } else { s -= 0.75; sr.push("Short-term momentum is pointing down"); }
  if (a.ret1m > 8) { s += 0.5; sr.push(`Up ${Math.abs(a.ret1m).toFixed(1)}% in the last month`); } else if (a.ret1m < -8) { s -= 0.5; sr.push(`Down ${Math.abs(a.ret1m).toFixed(1)}% in the last month`); }
  if (a.rsi != null && a.rsi >= 75) { s -= 1; sr.push(`RSI ${Math.round(a.rsi)} — "overbought": it rose fast and often cools off soon`); }
  else if (a.rsi != null && a.rsi <= 25) { s += 1; sr.push(`RSI ${Math.round(a.rsi)} — "oversold": it fell fast and often bounces`); }
  if ((a.rel_vol ?? 0) >= 1.5) { s += a.last_pct >= 0 ? 0.5 : -0.5; sr.push(`Volume ${a.rel_vol.toFixed(1)}x normal on a ${a.last_pct >= 0 ? "green" : "red"} day — big money ${a.last_pct >= 0 ? "buying" : "selling"}`); }
  let l = 0; const lr = [];
  if (a.sma200 != null) {
    if (a.price > a.sma200) { l += 1; lr.push("Above its 200-day average — the line most investors use to call a long-term uptrend"); } else { l -= 1; lr.push("Below its 200-day average — usually a sign of a long-term downtrend"); }
    if (a.sma200_rising === true) l += 0.5; else if (a.sma200_rising === false) l -= 0.5;
  }
  if (a.sma50_gt_200 === true) { l += 0.75; lr.push('50-day average is above the 200-day ("golden cross" territory) — healthy trend'); }
  else if (a.sma50_gt_200 === false) { l -= 0.75; lr.push('50-day average is below the 200-day ("death cross" territory) — weak trend'); }
  if (a.ret1y > 20) { l += 0.75; lr.push(`Up ${Math.abs(a.ret1y).toFixed(1)}% over the past year`); } else if (a.ret1y < -20) { l -= 0.75; lr.push(`Down ${Math.abs(a.ret1y).toFixed(1)}% over the past year`); } else lr.push(`${pc(a.ret1y)} over the past year — no big trend either way`);
  const fromHi = (a.price / a.hi52 - 1) * 100, fromLo = (a.price / a.lo52 - 1) * 100;
  if (fromHi > -8) { l += 0.5; lr.push(`Near its 52-week high (${Math.abs(fromHi).toFixed(1)}% below the top)`); } else if (fromLo < 10) { l -= 0.5; lr.push(`Near its 52-week low (${fromLo.toFixed(1)}% above the bottom)`); }
  // the whole market's health, and how this stock compares with it
  if (MKT) {
    s += MKT.adj * 0.75; l += MKT.adj;
    if (Math.abs(MKT.adj) >= 0.3) { const note = `Market is ${MKT.label.toLowerCase()} (${MKT.why}) — ${MKT.adj < 0 ? "buys are riskier right now, so this rating was marked down" : "a rising tide that helps most stocks"}`; sr.push(note); lr.push(note); }
    const rs = a.ret3m - MKT.spy3m;
    if (isFinite(rs) && rs > 10) { s += 0.5; l += 0.5; sr.push(`Beating the S&P 500 by ${rs.toFixed(0)}% over 3 months — strong relative strength`); }
    else if (isFinite(rs) && rs < -10) { s -= 0.5; l -= 0.5; sr.push(`Lagging the S&P 500 by ${Math.abs(rs).toFixed(0)}% over 3 months — weak relative strength`); }
  }
  const m = c.mcap || 0;
  const big = m >= 200e9 ? "mega-cap (one of the biggest companies in the market)" : m >= 10e9 ? "large-cap (big, established company)" : m >= 2e9 ? "mid-cap (medium-sized company)" : m >= 3e8 ? "small-cap (smaller company — bigger swings, more risk)" : "micro-cap (very small company — very risky, can move wildly)";
  const mood = a.adr < 2 ? "calm" : a.adr < 4 ? "normal for a stock" : a.adr < 7 ? "jumpy" : "very wild";
  const sl = label(s), ll = label(l);
  const plain = [
    `${c.name || c.ticker} is a ${big}${c.sector ? ` in ${c.sector.toLowerCase()}` : ""}${c.industry ? ` (${c.industry.toLowerCase()})` : ""}.`,
    `It usually moves about ${a.adr.toFixed(1)}% a day — ${mood}.`,
    `Short term (next few days–weeks): ${sl}. ${sr[0]}.`,
    `Long term (months–years): ${ll}. ${lr[0]}.`,
    sl.includes("Buy") && ll.includes("Sell") ? "Mixed picture: it's bouncing in the short run but the bigger trend is still down — short-term traders may like it, long-term investors usually wait." :
    sl.includes("Sell") && ll.includes("Buy") ? "Mixed picture: a healthy long-term trend having a short-term pullback — long-term investors often watch moments like this." :
    sl.includes("Buy") && ll.includes("Buy") ? "Both trends agree: strength in the short and long run." :
    sl.includes("Sell") && ll.includes("Sell") ? "Both trends agree: weakness in the short and long run." : "No strong signal either way right now."
  ];
  return { short: { score: +s.toFixed(2), label: sl, reasons: sr }, long: { score: +l.toFixed(2), label: ll, reasons: lr }, plain };
}

/* ---------- support & resistance ---------- */
const mon = t => new Date(t * 1000).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
function pivots(b, k) {
  const out = [];
  for (let i = k; i < b.length - k; i++) {
    let hi = true, lo = true;
    for (let j = i - k; j <= i + k; j++) { if (b[j].h > b[i].h) hi = false; if (b[j].l < b[i].l) lo = false; }
    if (hi) out.push({ p: b[i].h, t: b[i].t, kind: "high", i }); if (lo) out.push({ p: b[i].l, t: b[i].t, kind: "low", i });
  }
  return out;
}
function cluster(points, tolPct) {
  const cs = [];
  for (const pt of points.sort((a, b) => a.p - b.p)) {
    const c = cs.find(c => Math.abs(c.p / pt.p - 1) * 100 <= tolPct);
    if (c) { c.pts.push(pt); c.p = avg(c.pts.map(x => x.p)); c.last = Math.max(c.last, pt.t); } else cs.push({ p: pt.p, pts: [pt], last: pt.t });
  }
  return cs.map(c => ({ ...c, touches: c.pts.length, highs: c.pts.filter(x => x.kind === "high").length, lows: c.pts.filter(x => x.kind === "low").length, first: Math.min(...c.pts.map(x => x.t)) }));
}
function levelsFor(d, w, a) {
  const price = a.price, tol = Math.max(1, Math.min(4, a.adr * 0.45));
  const dc = cluster(pivots(d.slice(-130), 3), tol), wc = cluster(pivots(w.slice(-104), 2), tol * 1.6);
  const L = [];
  const pick = (cs, side, n, tf) => cs.filter(c => side === "R" ? c.p > price * 1.002 : c.p < price * 0.998)
    .sort((x, y) => (y.touches * 2 + (y.last > (Date.now() / 1000 - 45 * 86400) ? 1 : 0)) - (x.touches * 2 + (x.last > (Date.now() / 1000 - 45 * 86400) ? 1 : 0)) || Math.abs(x.p - price) - Math.abs(y.p - price))
    .slice(0, 4).sort((x, y) => Math.abs(x.p - price) - Math.abs(y.p - price)).slice(0, n)
    .forEach(c => {
      const heavy = c.touches >= 3 || tf === "W";
      const tfName = tf === "W" ? "weekly" : "daily";
      const what = side === "R" ? "resistance" : "support";
      const action = side === "R" ? (c.touches > 1 ? `sellers pushed it back down here ${c.touches} times since ${mon(c.first)}` : `it was rejected here in ${mon(c.last)}`)
                                  : (c.touches > 1 ? `buyers stepped in here ${c.touches} times since ${mon(c.first)}` : `it bounced here in ${mon(c.last)}`);
      const flip = side === "R" ? c.lows > 0 && c.highs > 0 : c.highs > 0 && c.lows > 0;
      L.push({ price: rp(c.p), side, tf, strength: heavy ? "heavy" : "moderate", short: `${tf} ${side === "R" ? "RES" : "SUP"}`,
        why: `${heavy ? "Heavy" : "Moderate"} ${tfName} ${what} — ${action}${flip ? " (old " + (side === "R" ? "support turned resistance" : "resistance turned support") + ")" : ""}.` });
    });
  pick(wc, "R", 1, "W"); pick(wc, "S", 1, "W"); pick(dc, "R", 2, "D"); pick(dc, "S", 2, "D");
  const last = d[d.length - 1];
  L.push({ price: rp(last.h), side: last.h > price ? "R" : "S", tf: "D", strength: "intraday", short: "PDH", why: "Previous day's high — the first level day traders watch; a break above often brings buyers." });
  L.push({ price: rp(last.l), side: last.l < price ? "S" : "R", tf: "D", strength: "intraday", short: "PDL", why: "Previous day's low — losing it often brings more selling." });
  if ((a.hi52 / price - 1) * 100 < 15) L.push({ price: rp(a.hi52), side: "R", tf: "M", strength: "heavy", short: "52W HI", why: "52-week high — the biggest ceiling of the year; breaking it often starts a new leg up." });
  if ((1 - a.lo52 / price) * 100 < 15) L.push({ price: rp(a.lo52), side: "S", tf: "M", strength: "heavy", short: "52W LO", why: "52-week low — the floor of the year; losing it is a major warning sign." });
  // merge anything closer than the tolerance (keep the stronger label)
  const rank = { heavy: 3, moderate: 2, intraday: 1 }, out = [];
  for (const x of L.sort((a, b) => rank[b.strength] - rank[a.strength])) {
    const dup = out.find(o => Math.abs(o.price / x.price - 1) * 100 < tol * 0.6);
    if (dup) { if (!dup.short.includes(x.short)) dup.also = (dup.also ? dup.also + " · " : "") + x.short; } else out.push(x);
  }
  return out.sort((a, b) => b.price - a.price).slice(0, 8);
}

/* ---------- trade idea ("do this, because") ---------- */
const fmt = n => n == null ? "—" : n >= 10 ? n.toFixed(2) : n.toFixed(3).replace(/0$/, "");
const vfmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : Math.round(n / 1e3) + "K";
function idea(c, a, lv, bz) {
  const er = earningsSoon(c.ticker); const reasons = []; let dir = "either", setup = "Volatility", doThis, trigger, invalid;
  const up = a.price > a.sma20 && a.sma20_rising, down = a.price < a.sma20 && !a.sma20_rising;
  const res = lv.filter(x => x.price > a.price).sort((x, y) => x.price - y.price)[0], sup = lv.filter(x => x.price < a.price).sort((x, y) => y.price - x.price)[0];
  if (bz) reasons.push(`Buzz: ${[bz.headlines ? `${bz.headlines} headline${bz.headlines > 1 ? "s" : ""}` : "", bz.stocktwits ? `#${bz.stocktwits} trending on StockTwits` : "", bz.reddit ? `#${bz.reddit.rank} on Reddit (${bz.reddit.mentions} mentions)` : "", bz.yahoo ? `#${bz.yahoo} trending on Yahoo` : ""].filter(Boolean).join(", ")}`);
  reasons.push(`Moves ${MIN_MOVE}%+ on ${a.days_2pct} of the last 20 days (average daily range ${a.adr.toFixed(1)}%)`);
  if (a.rel_vol >= 1.5) reasons.push(`Volume ${a.rel_vol.toFixed(1)}x normal (${vfmt(a.avg_vol)} avg/day) — money is flowing in`);
  if (er) reasons.push(`Earnings ${er.date === now.date ? "today" : er.date} ${er.when} — earnings regularly cause big gaps`);
  if (mode === "premarket" && a.pm_pct != null && Math.abs(a.pm_pct) >= 2) reasons.push(`Gapping ${a.pm_pct > 0 ? "up" : "down"} ${Math.abs(a.pm_pct).toFixed(1)}% pre-market`);
  if (mode === "close" && a.post_pct != null && Math.abs(a.post_pct) >= 2) reasons.push(`Moving ${a.post_pct > 0 ? "up" : "down"} ${Math.abs(a.post_pct).toFixed(1)}% after hours`);
  if (Math.abs(a.last_pct) >= 4) reasons.push(`${a.last_pct > 0 ? "Up" : "Down"} ${Math.abs(a.last_pct).toFixed(1)}% last session — follow-through or reversal likely`);
  if (er) { setup = "Earnings"; doThis = "Expect a big move on earnings. Don't guess the side — let the first 15 minutes after the open pick the direction, then trade the break of that range."; trigger = "Break of the first 15-min high (long) or low (short)"; invalid = "Price returns inside the first 15-min range"; }
  else if ((a.broke_hi || a.near_hi) && up) { dir = "long"; setup = a.broke_hi ? "Breakout" : "Breakout watch"; reasons.push(a.broke_hi ? `Closed above its 20-day high (${fmt(a.hi20)})` : `Sitting just under its 20-day high (${fmt(a.hi20)})`);
    doThis = a.broke_hi ? `Buy dips that hold above ${fmt(a.hi20)} (old high = new support).` : `Go long only if it breaks above ${fmt(a.hi20)} with volume.`; trigger = a.broke_hi ? `Holds above ${fmt(a.hi20)}` : `Break above ${fmt(a.hi20)}`; invalid = `Falls back below ${fmt(sup?.price ?? a.sma20)}`; }
  else if ((a.broke_lo || a.near_lo) && down) { dir = "short"; setup = a.broke_lo ? "Breakdown" : "Breakdown watch"; reasons.push(a.broke_lo ? `Closed below its 20-day low (${fmt(a.lo20)})` : `Sitting just above its 20-day low (${fmt(a.lo20)})`);
    doThis = a.broke_lo ? `Short weak bounces that fail under ${fmt(a.lo20)}.` : `Go short only if it breaks below ${fmt(a.lo20)} with volume.`; trigger = a.broke_lo ? `Fails under ${fmt(a.lo20)}` : `Break below ${fmt(a.lo20)}`; invalid = `Reclaims ${fmt(res?.price ?? a.sma20)}`; }
  else if (a.rsi >= 78 && a.streak >= 4) { dir = "short"; setup = "Overextended"; reasons.push(`Up ${a.streak} days in a row, RSI ${a.rsi.toFixed(0)} — stretched, pullbacks get sharp from here`); doThis = `Don't chase. A break below ${fmt(a.day_low)} is the short signal.`; trigger = `Break below ${fmt(a.day_low)}`; invalid = `New high above ${fmt(a.day_high)}`; }
  else if (a.rsi != null && a.rsi <= 22 && a.streak <= -4) { dir = "long"; setup = "Oversold bounce"; reasons.push(`Down ${-a.streak} days in a row, RSI ${a.rsi.toFixed(0)} — very oversold, snap-backs are common`); doThis = `Wait for a higher low; a push over ${fmt(a.day_high)} is the long signal.`; trigger = `Break above ${fmt(a.day_high)}`; invalid = `New low under ${fmt(a.day_low)}`; }
  else if (up && a.move5 > 0) { dir = "long"; setup = "Uptrend"; reasons.push(`Uptrend: above its rising 20-day average, ${pc(a.move5)} this week`); doThis = `Buy pullbacks toward ${fmt(sup?.price ?? a.sma20)} that hold, or a break of ${fmt(res?.price ?? a.day_high)}.`; trigger = `Hold of ${fmt(sup?.price ?? a.sma20)} or break of ${fmt(res?.price ?? a.day_high)}`; invalid = `Close below ${fmt((sup?.price ?? a.sma20) * 0.99)}`; }
  else if (down && a.move5 < 0) { dir = "short"; setup = "Downtrend"; reasons.push(`Downtrend: below its falling 20-day average, ${pc(a.move5)} this week`); doThis = `Short failed bounces toward ${fmt(res?.price ?? a.sma20)}, or a break of ${fmt(sup?.price ?? a.day_low)}.`; trigger = `Rejection at ${fmt(res?.price ?? a.sma20)} or break of ${fmt(sup?.price ?? a.day_low)}`; invalid = `Close above ${fmt((res?.price ?? a.sma20) * 1.01)}`; }
  else { doThis = `No clear side — trade the break of yesterday's range: above ${fmt(a.day_high)} long, below ${fmt(a.day_low)} short.`; trigger = `Break of ${fmt(a.day_low)}–${fmt(a.day_high)}`; invalid = "Back inside the range"; }
  return { dir, setup, do_this: doThis, because: reasons, trigger, invalidation: invalid, earnings: er, expected_move_pct: r2(er ? Math.max(a.adr * 1.8, 5) : Math.max(a.adr, a.avg_abs_move)) };
}

/* ---------- the whole market's health (S&P 500 + Nasdaq) ---------- */
function regimeOf(a) { if (!a || a.sma200 == null) return null; let x = a.price > a.sma200 ? 1 : -1;
  if (a.sma50_gt_200 != null) x += a.sma50_gt_200 ? 1 : -1; if (a.sma50) x += a.price > a.sma50 ? 0.5 : -0.5; x += a.sma20_rising ? 0.5 : -0.5; return x; }
const spyA = analyse(idx.SPY.bars, {}), qqqA = analyse(idx.QQQ.bars, {});
const MKT = (() => {
  const xs = [regimeOf(spyA), regimeOf(qqqA)].filter(v => v != null); if (!xs.length) return null;
  const sc = xs.reduce((t, v) => t + v, 0) / xs.length;
  const label = sc >= 2 ? "Strong" : sc >= 0.75 ? "Healthy" : sc > -0.75 ? "Mixed" : sc > -2 ? "Weak" : "Very weak";
  const bits = [];
  if (spyA?.sma200) bits.push(`S&P 500 ${spyA.price > spyA.sma200 ? "above" : "below"} its 200-day`);
  if (spyA?.sma50_gt_200 != null) bits.push(`its 50-day ${spyA.sma50_gt_200 ? "above" : "below"} the 200-day`);
  if (qqqA?.sma50) bits.push(`Nasdaq ${qqqA.price > qqqA.sma50 ? "above" : "below"} its 50-day`);
  return { score: +sc.toFixed(2), label, adj: Math.max(-1, Math.min(1, sc / 3)), why: bits.join(", "), spy3m: spyA?.ret3m ?? 0 };
})();
console.log(`Market health: ${MKT?.label} (${MKT?.score}) — ${MKT?.why}`);

/* ---------- when to look to buy / sell, with the reason for each level ---------- */
function tradePlan(a, lv) {
  const p = a.price, f = n => n >= 10 ? n.toFixed(2) : n.toFixed(3);
  const sup = lv.filter(x => x.price < p * 0.995 && x.strength !== "intraday").sort((x, y) => y.price - x.price);
  const res = lv.filter(x => x.price > p * 1.005 && x.strength !== "intraday").sort((x, y) => x.price - y.price);
  const weak = MKT && MKT.adj <= -0.3;
  // buy zone: nearest support — or the deeper one when the whole market is weak — else the 20/50-day average
  const deep = weak && sup[1] && (p / sup[1].price - 1) < 0.2;
  const bLv = deep ? sup[1] : sup[0];
  const ma = [a.sma20, a.sma50].filter(v => v && v < p).sort((x, y) => y - x)[0];
  let buy = null, base = null;
  if (bLv && (p / bLv.price - 1) < 0.25) { base = bLv.price; buy = { lo: rp(bLv.price * 0.995), hi: rp(bLv.price * 1.012), why: `${bLv.why}${deep ? " (Using the deeper level because the overall market is weak.)" : ""}` }; }
  else if (ma) { base = ma; buy = { lo: rp(ma * 0.99), hi: rp(ma * 1.01), why: `Pullback to its ${ma === a.sma20 ? "20" : "50"}-day average — where buyers often step back in during an uptrend.` }; }
  const breakout = res[0] && (res[0].price / p - 1) < 0.12 ? { price: rp(res[0].price * 1.005), why: `A close above ${f(res[0].price)} clears ${res[0].why.split(" — ")[0].toLowerCase()} — breakouts like that often keep running.` } : null;
  // sell / take-profit zone: the next resistance; at new highs, trail under the 20-day average instead
  const sell = res[0] ? { lo: rp(res[0].price * 0.988), hi: rp(res[0].price * 1.005), why: res[0].why }
    : a.sma20 ? { trail: rp(a.sma20), why: "No resistance overhead (it's near its highs) — let it run, and sell if it closes below its 20-day average." } : null;
  // get out: just under the support the buy is based on
  const nextDown = base ? sup.find(x => x.price < base * 0.99) : null;
  const stop = base ? { price: rp(base * 0.975), why: `A close below ${f(base)} means that support failed${nextDown ? ` — the next support is ${f(nextDown.price)}` : ""}.` } : null;
  return { buy, breakout, sell, stop, market: MKT ? { label: MKT.label, why: MKT.why } : null };
}

/* ---------- run everything ---------- */
const ratings = {}, scored = [], details = new Map();
list.forEach((c, i) => {
  const { bars: d, meta } = bars(daily[i]); const a = analyse(d, meta); if (!a) return;
  const w = group(d, weekKey);
  const mx = group(bars(monthlyMax[i]).bars.filter(x => x.l > 0), monthKey), md = group(d, monthKey), m = mx.length > md.length ? mx : md, wAll = w;
  const lv = levelsFor(d, w, a), rt = rate(c, a), bz = buzz.get(c.ticker), plan = tradePlan(a, lv);
  ratings[c.ticker] = [rt.short.label, rt.long.label, rp(a.price), r2(a.last_pct), r2(a.post_pct)];
  details.set(c.ticker, { c, a, d, w, wAll, m, lv, rt, plan });
  if (a.price < MIN_PRICE || a.avg_vol < MIN_VOLUME) return;
  const major = (rt.short.label === "Strong Buy" && rt.long.label !== "Strong Sell") || (rt.short.label === "Strong Sell" && rt.long.label !== "Strong Buy");
  const er = earningsSoon(c.ticker);
  const moves = a.adr >= MIN_MOVE || a.days_2pct >= 6;
  if (!moves && !bz && !er && !major) return;
  const mc = c.mcap || 0;
  let score = Math.min(a.adr, 8) * 2 + a.days_2pct * 0.7                      // it moves
    + (mc >= 200e9 ? 24 : mc >= 50e9 ? 19 : mc >= 10e9 ? 14 : mc >= 2e9 ? 6 : 0)  // bigger names first
    + (bz ? Math.min(bz.score, 60) * 0.55 : 0)                                     // buzz
    + Math.min(a.rel_vol ?? 0, 6) * 2.5 + Math.min(Math.log10(Math.max(1, a.avg_vol)) - 5, 3) * 2  // volume
    + (major ? 10 : 0) + (rt.short.label === rt.long.label && /Strong/.test(rt.short.label) ? 6 : 0)
    + (er ? 12 : 0) + (Math.abs(a.last_pct) >= 4 ? 4 : 0);
  const tags = [];
  if (bz && bz.score >= 12) tags.push("buzz"); if (major) tags.push(rt.short.label === "Strong Buy" ? "major-buy" : "major-sell");
  if (mc >= 10e9) tags.push("big"); if ((a.rel_vol ?? 0) >= 2 || a.avg_vol >= 2e7) tags.push("volume"); if (er) tags.push("earnings");
  scored.push({ c, a, lv, rt, bz, score, tags, plan });
});
scored.sort((x, y) => y.score - x.score);
const seenName = new Set();   // GOOG/GOOGL, BRK-A/BRK-B… keep one share class
const uniq = scored.filter(x => { const k = (x.c.name || x.c.ticker).toLowerCase().replace(/ class [a-c].*$/, ""); if (seenName.has(k)) return false; seenName.add(k); return true; });
const picks = uniq.slice(0, PICKS).map(({ c, a, lv, rt, bz, score, tags, plan }) => {
  const id = idea(c, a, lv, bz);
  return { ticker: c.ticker, name: c.name, ex: c.ex, sector: c.sector, mcapB: c.mcap ? +(c.mcap / 1e9).toFixed(1) : null, score: Math.round(score), tags,
    confidence: score >= 70 ? "high" : score >= 50 ? "medium" : "low", direction: id.dir, setup: id.setup, do_this: id.do_this, because: id.because,
    trigger: id.trigger, invalidation: id.invalidation, expected_move_pct: id.expected_move_pct, earnings: id.earnings,
    price: rp(a.price), last_pct: r2(a.last_pct), pm_pct: r2(a.pm_pct), post_pct: r2(a.post_pct), rel_vol: r2(a.rel_vol), avg_vol: Math.round(a.avg_vol),
    short: { label: rt.short.label, score: rt.short.score }, long: { label: rt.long.label, score: rt.long.score }, plain: rt.plain.slice(0, 2),
    levels: lv.slice(0, 4).map(x => ({ price: x.price, short: x.short })), plan, buzz: bz ? { score: Math.round(bz.score), headlines: bz.headlines, stocktwits: bz.stocktwits, reddit: bz.reddit?.rank ?? null } : null };
});
console.log(`Ideas: ${scored.length} candidates → top ${picks.length}; rated ${Object.keys(ratings).length}`);

/* ---------- intraday candles for featured stocks (1m, 5m, 60m incl. pre/after-hours) ---------- */
const featured = [...new Set([...picks.map(p => p.ticker), ...buzzList.slice(0, 20).map(b => b.ticker), ...[...all].sort((a, b) => b.mcap - a.mcap).slice(0, 25).map(x => x.ticker), "QQQ", "SPY"])];
const intra = {};
await pool(featured, 6, async t => {
  const [m1, m5, h1] = await Promise.all([yahoo(t, "1m", "1d", true), yahoo(t, "5m", "5d", true), yahoo(t, "60m", "1mo", true)]);
  intra[t] = { i1: bars(m1, true).bars, i5: bars(m5, true).bars, i60: bars(h1, true).bars };
});
console.log(`Intraday candles for ${Object.keys(intra).length} featured stocks`);

/* ======================= 5. WRITE THE DATA ======================= */
const pack = b => b.map(x => [x.t, rp(x.o), rp(x.h), rp(x.l), rp(x.c), Math.round(x.v)]);
const dayShift = b => b.map(x => ({ ...x, t: x.t + etOffset(x.t) }));   // daily bars: show NY dates
for (const [t, { c, a, d, wAll, m, lv, rt, plan }] of details) {
  const news = articles.filter(x => x.tickers.includes(t)).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 10).map(x => ({ title: x.title, source: x.source, link: x.link, time: x.time }));
  await fs.writeFile(path.join(DATA, "c", `${t}.json`), JSON.stringify({
    t, name: c.name, ex: c.ex, sector: c.sector, industry: c.industry, mcapB: c.mcap ? +(c.mcap / 1e9).toFixed(2) : null, at: new Date().toISOString(),
    price: rp(a.price), last_pct: r2(a.last_pct), pm_pct: r2(a.pm_pct), post_pct: r2(a.post_pct), adr: r2(a.adr), rsi: r2(a.rsi), ret1y: r2(a.ret1y), hi52: rp(a.hi52), lo52: rp(a.lo52),
    short: rt.short, long: rt.long, plain: rt.plain, levels: lv, plan, news, buzz: buzz.get(t) || null, earnings: earnings.get(t) || null,
    d: pack(dayShift(d.slice(-500))), w: pack(dayShift(wAll.slice(-104))), mo: pack(dayShift(m)), since: m[0] ? new Date(m[0].t * 1000).getUTCFullYear() : null,
    ...(intra[t] ? { i1: pack(intra[t].i1), i5: pack(intra[t].i5), i60: pack(intra[t].i60) } : {})
  }));
}
for (const t of ["QQQ", "SPY"]) if (!details.has(t) && intra[t]) {
  const d = idx[t].bars; await fs.writeFile(path.join(DATA, "c", `${t}.json`), JSON.stringify({ t, name: t, d: pack(dayShift(d.slice(-260))), w: pack(dayShift(group(d, weekKey).slice(-104))), mo: pack(dayShift(group(d, monthKey))), i1: pack(intra[t].i1), i5: pack(intra[t].i5), i60: pack(intra[t].i60), levels: [] }));
}

function marketRead(n, d) {
  const a = analyse(d, {}); if (!a) return { symbol: n };
  const trend = a.price > a.sma20 ? (a.sma20_rising ? "uptrend" : "above a flat 20-day average") : (a.sma20_rising ? "pulling back in an uptrend" : "downtrend");
  return { symbol: n, price: r2(a.price), last_pct: r2(a.last_pct), support: r2(Math.max(a.lo20, Math.min(a.sma20, a.price))), resistance: r2(a.hi20), rsi: r2(a.rsi), trend, sma20: r2(a.sma20), sma20_rising: a.sma20_rising };
}
const mq = marketRead("QQQ", idx.QQQ.bars), ms = marketRead("SPY", idx.SPY.bars);
const bias = mq.price ? (mq.price > mq.sma20 && mq.sma20_rising ? "up" : mq.price < mq.sma20 && !mq.sma20_rising ? "down" : "chop") : "chop";
const longs = picks.filter(p => p.direction === "long").length, shorts = picks.filter(p => p.direction === "short").length;
const market = { direction: bias, health: MKT, nasdaq: mq, sp500: ms, because: `Nasdaq (QQQ): ${mq.trend ?? "unclear trend"}${mq.rsi ? `, RSI ${Math.round(mq.rsi)}` : ""}. The scan found ${longs} long setups vs ${shorts} short setups${bias === "up" ? " — favour longs, be pickier with shorts" : bias === "down" ? " — favour shorts, be pickier with longs" : " — mixed tape, take only the cleanest setups"}.` };

// scorecard: grade this morning's list at the close
let scorecard = null;
if (mode === "close") {
  const am = await siteJSON("premarket.json");
  if (am?.date_et === now.date && am.picks?.length) {
    const graded = am.picks.map(p => { const pct = rowMap.get(p.ticker)?.pct ?? null; const right = p.direction === "long" ? pct > 0 : p.direction === "short" ? pct < 0 : null;
      return { ticker: p.ticker, direction: p.direction, day_pct: pct, moved_enough: pct != null && Math.abs(pct) >= MIN_MOVE, direction_right: right }; });
    const g = graded.filter(x => x.day_pct != null), dd = g.filter(x => x.direction_right != null);
    scorecard = { graded, moved_2pct: g.filter(x => x.moved_enough).length, total: g.length, direction_right: dd.filter(x => x.direction_right).length, direction_total: dd.length };
  }
}

// top stories: market-moving, well-known outlets and stocks with buzz first, newest first within that
const hot = a => (a.major ? 3 : 0) + (a.tickers.length ? 2 : 0) + a.tickers.reduce((s, t) => s + Math.min(3, (buzz.get(t)?.score || 0) / 25), 0) + Math.max(0, 3 - (Date.now() - a.time) / 3600e3 / 4);
const pool2 = articles.filter(a => a.time && !a.pr);
const headlines = [...pool2.sort((a, b) => hot(b) - hot(a)).slice(0, 60)].sort((a, b) => hot(b) - hot(a))
  .map(a => ({ title: a.title, source: a.source, link: a.link, time: a.time, tickers: a.tickers }));
const out = { scan: mode, date_et: now.date, generated_at: new Date().toISOString(), engine: "rules-v3", settings: { min_volume: MIN_VOLUME, min_move_pct: MIN_MOVE, min_price: MIN_PRICE },
  universe_size: all.length, rated: Object.keys(ratings).length, qualified: scored.length, market, scorecard, picks,
  movers: {
    gainers: all.filter(x => x.volume >= MIN_VOLUME && x.price >= MIN_PRICE).sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0)).slice(0, 15).map(({ ticker, price, pct, volume }) => ({ ticker, price, pct, volume })),
    losers: all.filter(x => x.volume >= MIN_VOLUME && x.price >= MIN_PRICE).sort((a, b) => (a.pct ?? 0) - (b.pct ?? 0)).slice(0, 15).map(({ ticker, price, pct, volume }) => ({ ticker, price, pct, volume })),
    active: [...all].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0)).slice(0, 15).map(({ ticker, price, pct, volume }) => ({ ticker, price, pct, volume }))
  } };
/* ---------- daily summary: one paragraph + the market-moving headlines ---------- */
const MACRO = [[/\b(Fed|Federal Reserve|Powell|FOMC|rate cuts?|rate hikes?|interest rates?)\b/i, 5], [/\b(inflation|CPI|PPI|PCE|jobs report|payrolls|unemployment|jobless|GDP|recession|retail sales)\b/i, 4],
  [/\b(tariffs?|trade war|trade deal|sanctions|export controls?)\b/i, 4], [/\b(Treasur(y|ies)|bond yields?|10-year|yields|dollar)\b/i, 3], [/\b(oil|OPEC|crude)\b/i, 2],
  [/\b(President|Trump|White House|administration|executive order)\b/i, 4], [/\b(shutdown|debt ceiling|stimulus|Congress|Senate|Supreme Court)\b/i, 3], [/\b(war|invasion|ceasefire|missile|attack)\b/i, 3],
  [/\b(Dow|S&P 500|S&P|Nasdaq|stock market|Wall Street|stocks|futures)\b/i, 1.5], [/\b(sell-?off|plunge|crash|tumble|rally|record high|correction|bear market|bull market)\b/i, 1.5]];
const macroScore = a => MACRO.reduce((s, [re, w]) => s + (re.test(a.title) ? w : 0), 0);
const macro = articles.filter(a => !a.pr && a.time).map(a => ({ a, s: macroScore(a) })).filter(x => x.s >= 4)
  .map(x => ({ ...x, s: x.s + (x.a.major ? 2 : 0) + Math.max(0, 2 - (Date.now() - x.a.time) / 3600e3 / 6) })).sort((x, y) => y.s - x.s);
const macroTop = []; for (const x of macro) { const k = x.a.title.toLowerCase().split(/\W+/).filter(w => w.length > 4).slice(0, 5).join(" "); if (!macroTop.some(m => m.k === k)) macroTop.push({ k, ...x.a }); if (macroTop.length >= 4) break; }
function dailySummary() {
  const q = mq.last_pct, s = ms.last_pct, when = mode === "premarket" ? "In the last session" : "Today";
  const dir = (q ?? 0) + (s ?? 0) > 0.3 ? "rose" : (q ?? 0) + (s ?? 0) < -0.3 ? "fell" : "were roughly flat";
  const p = [];
  // 1) the big picture first: the biggest market-wide news
  if (macroTop[0]) p.push(`Big picture: “${macroTop[0].title}” (${macroTop[0].source})${macroTop[1] ? `; also “${macroTop[1].title}” (${macroTop[1].source})` : ""}.`);
  // 2) how the market reacted, 3) the stocks
  if (q != null && s != null) p.push(`${when}, stocks ${dir}: the Nasdaq (QQQ) ${q >= 0 ? "gained" : "lost"} ${Math.abs(q).toFixed(1)}% and the S&P 500 (SPY) ${s >= 0 ? "gained" : "lost"} ${Math.abs(s).toFixed(1)}%, leaving the Nasdaq in ${/^(uptrend|downtrend)$/.test(mq.trend) ? "a" + (mq.trend === "uptrend" ? "n " : " ") + mq.trend : mq.trend}.`);
  const bz = buzzList.slice(0, 4).map(b => { const r = rowMap.get(b.ticker); return `${r?.name?.split(/[ ,]/)[0] || b.ticker} (${b.ticker}${r?.pct != null ? ` ${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(1)}%` : ""})`; });
  if (bz.length) p.push(`Most talked-about: ${bz.join(", ")}.`);
  const nextEv = econ.filter(e => Date.parse(e.time) > Date.now() && /high/i.test(e.impact)).slice(0, 2).map(e => `${e.title} (${new Date(e.time).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" })} ET)`);
  const nextEr = [...earnings.entries()].filter(([t, e]) => e.date >= now.date && (rowMap.get(t)?.mcap || 0) >= 50e9).slice(0, 3).map(([t, e]) => `${t} earnings ${e.when === "after close" ? "after the close" : e.when === "before open" ? "before the open" : ""} ${new Date(e.date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short" })}`.replace(/\s+/g, " "));
  if (nextEv.length || nextEr.length) p.push(`Coming up: ${[...nextEv, ...nextEr].join("; ")}.`);
  p.push(bias === "up" ? "The trend favors buyers going into the next session." : bias === "down" ? "The trend favors sellers going into the next session — be careful chasing bounces." : "The tape is mixed — stick to the cleanest setups.");
  return p.join(" ");
}
const news = { generated_at: out.generated_at, summary: dailySummary(), macro: macroTop.map(({ title, source, link, time }) => ({ title, source, link, time })), sources: [...new Set(articles.map(a => a.source))].length, articles: articles.length, headlines,
  buzz: buzzList.map(b => ({ ticker: b.ticker, name: rowMap.get(b.ticker)?.name || "", score: Math.round(b.score), headlines: b.headlines, sources: b.sources, stocktwits: b.stocktwits, reddit: b.reddit, yahoo: b.yahoo, top: b.top,
    price: rowMap.get(b.ticker)?.price ?? null, pct: rowMap.get(b.ticker)?.pct ?? null, rating: ratings[b.ticker] ? { short: ratings[b.ticker][0], long: ratings[b.ticker][1] } : null })),
  events: econ.sort((a, b) => a.time.localeCompare(b.time)),
  earnings: [...earnings.entries()].map(([t, e]) => ({ ticker: t, ...e, mcapB: rowMap.get(t)?.mcap ? +(rowMap.get(t).mcap / 1e9).toFixed(1) : 0, name: rowMap.get(t)?.name || "" })).filter(e => e.mcapB >= 2).sort((a, b) => a.date.localeCompare(b.date) || b.mcapB - a.mcapB).slice(0, 40) };

await fs.writeFile(path.join(DATA, `${mode}.json`), JSON.stringify(out));
await fs.writeFile(path.join(DATA, "news.json"), JSON.stringify(news));
await fs.writeFile(path.join(DATA, "ratings.json"), JSON.stringify({ date_et: now.date, generated_at: out.generated_at, stocks: ratings }));
await fs.writeFile(path.join(DATA, "symbols.json"), JSON.stringify(all.sort((a, b) => b.mcap - a.mcap).map(x => [x.ticker, x.name.slice(0, 48), +(x.mcap / 1e9).toFixed(2), x.ex])));
// keep the other session's scan on the site too
const other = mode === "close" ? "premarket" : "close";
const otherData = await siteJSON(`${other}.json`); if (otherData) await fs.writeFile(path.join(DATA, `${other}.json`), JSON.stringify(otherData));
await setOutput("ran", "true");
console.log(`Saved ${mode}.json (${picks.length} picks), news.json (${headlines.length} headlines, ${buzzList.length} buzz), ${details.size} stock files.`);

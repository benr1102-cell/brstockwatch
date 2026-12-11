// CIPHER free market scanner — no API keys, no AI costs.
// Runs on GitHub Actions before the open and after the close (see .github/workflows/scan.yml).
// Finds stocks with >= MIN_VOLUME average daily volume that are set up to move >= MIN_MOVE % and explains why.
// Usage: node scripts/scan.mjs [premarket|close] [--force]
import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DATA = path.join(ROOT, "data");
const MIN_VOLUME = Number(process.env.MIN_VOLUME || 100000);   // average shares per day
const MIN_MOVE = Number(process.env.MIN_MOVE || 2);            // % move you want to trade
const MIN_PRICE = Number(process.env.MIN_PRICE || 1);
const MAX_DEEP = Number(process.env.MAX_DEEP || 300);          // how many candidates get full chart analysis
const PICKS = Number(process.env.PICKS || 25);
const force = process.argv.includes("--force");
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", "Accept": "application/json,text/plain,*/*" };

/* ---------- Eastern time ---------- */
function et(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, wd: p.weekday, h: +p.hour % 24, m: +p.minute };
}
const now = et();
let mode = process.argv.find(a => a === "premarket" || a === "close") || (now.h < 12 ? "premarket" : "close");
if (!force) {
  if (now.wd === "Sat" || now.wd === "Sun") { console.log("Weekend — skipping."); process.exit(0); }
  const ok = mode === "premarket" ? (now.h >= 7 && now.h < 9) : (now.h >= 16 && now.h < 18);
  if (!ok) { console.log(`Outside the ${mode} window (${now.h}:${now.m} ET) — skipping.`); process.exit(0); }
  try { const prev = JSON.parse(await fs.readFile(path.join(DATA, `${mode}.json`), "utf8")); if (prev.date_et === now.date) { console.log("Already scanned."); process.exit(0); } } catch {}
}

const num = v => { const n = parseFloat(String(v ?? "").replace(/[$,%\s]/g, "")); return isFinite(n) ? n : null; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = n => n == null ? null : Math.round(n * 100) / 100;
async function getJSON(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, { headers: UA }); if (r.ok) return await r.json(); if (r.status === 404) return null; } catch {}
    await sleep(800 * (i + 1));
  }
  return null;
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); await sleep(120); } }));
  return out;
}
function nextWeekdays(count) {
  const out = []; let d = new Date(`${now.date}T12:00:00Z`);
  while (out.length < count) { const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10)); d = new Date(d.getTime() + 864e5); }
  return out;
}

/* ---------- 1. whole market (Nasdaq public screener: NYSE + Nasdaq + AMEX) ---------- */
console.log(`CIPHER ${mode} scan · ${now.date}`);
const sj = await getJSON("https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&download=true");
const rows = sj?.data?.rows || sj?.data?.table?.rows || [];
if (!rows.length) throw new Error("Could not load the market screener from nasdaq.com");
let universe = rows.map(x => ({ ticker: String(x.symbol || "").trim().replace("/", "-"), name: x.name || "", price: num(x.lastsale), pct: num(x.pctchange),
  volume: num(x.volume), mcap: num(x.marketCap), sector: x.sector || "", industry: x.industry || "" }))
  .filter(x => x.ticker && !/[\^~ ]/.test(x.ticker) && x.price >= MIN_PRICE && x.volume >= MIN_VOLUME * 0.5);
console.log(`Screener: ${rows.length} listed, ${universe.length} pass first volume/price filter`);

/* ---------- 2. earnings calendar (Nasdaq, free) ---------- */
const days = nextWeekdays(mode === "close" ? 3 : 2);
const earnings = new Map();
for (const d of days) {
  const ej = await getJSON(`https://api.nasdaq.com/api/calendar/earnings?date=${d}`);
  for (const e of ej?.data?.rows || []) {
    const t = String(e.symbol || "").trim(); if (!t || earnings.has(t)) continue;
    const when = /pre/i.test(e.time) ? "before open" : /after/i.test(e.time) ? "after close" : "time not set";
    earnings.set(t, { date: d, when });
  }
}
console.log(`Earnings in the next ${days.length} days: ${earnings.size}`);
// Which earnings actually move the next session: today's after-close and the next session's pre-open.
function earningsSoon(t) {
  const e = earnings.get(t); if (!e) return null;
  const today = now.date, nextDay = days.find(d => d > today) || days[1];
  if (mode === "premarket") { if (e.date === today) return e; if (e.date === nextDay && e.when === "before open") return { ...e, soon: "tomorrow" }; }
  else { if (e.date === today && e.when === "after close") return e; if (e.date === nextDay) return e; }
  return { ...e, later: true };
}

/* ---------- 3. pick candidates for deep analysis ---------- */
const pre = universe.map(x => {
  const e = earningsSoon(x.ticker);
  const s = Math.abs(x.pct || 0) * 2 + Math.log10(Math.max(x.volume, 1)) + (e && !e.later ? 12 : 0) + ((x.mcap || 0) > 2e9 ? 1.5 : 0);
  return { ...x, pre: s };
}).sort((a, b) => b.pre - a.pre);
const candidates = pre.slice(0, MAX_DEEP);
for (const idx of ["QQQ", "SPY"]) if (!candidates.find(c => c.ticker === idx)) candidates.push({ ticker: idx, name: idx, index: true });

/* ---------- 4. 3 months of daily candles (Yahoo Finance chart, free) ---------- */
async function history(t) {
  const j = await getJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?range=4mo&interval=1d&includePrePost=false`);
  const r = j?.chart?.result?.[0]; const q = r?.indicators?.quote?.[0]; if (!r || !q) return null;
  const bars = r.timestamp.map((ts, i) => ({ t: ts, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] })).filter(b => b.c != null && b.h != null && b.l != null);
  return { bars, pre: r.meta?.preMarketPrice ?? null };
}
const hist = await pool(candidates.map(c => c.ticker), 6, history);
console.log(`Got charts for ${hist.filter(Boolean).length}/${candidates.length}`);

/* ---------- 5. indicators ---------- */
const avg = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
function rsi(closes, n = 14) {
  if (closes.length <= n) return null; let g = 0, l = 0;
  for (let i = closes.length - n; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
function analyse(c, h) {
  const b = h?.bars; if (!b || b.length < 30) return null;
  const last = b[b.length - 1], prev = b[b.length - 2], closes = b.map(x => x.c);
  const L20 = b.slice(-21, -1), L20c = b.slice(-20);
  const chg = b.slice(1).map((x, i) => (x.c / b[i].c - 1) * 100);
  const last20chg = chg.slice(-20);
  const ranges = L20c.map(x => (x.h - x.l) / x.c * 100);
  const sma20 = avg(closes.slice(-20)), sma50 = closes.length >= 50 ? avg(closes.slice(-50)) : null;
  const sma20prev = avg(closes.slice(-25, -5));
  const avgVol = avg(L20.map(x => x.v || 0));
  const hi20 = Math.max(...L20.map(x => x.h)), lo20 = Math.min(...L20.map(x => x.l));
  let streak = 0; for (let i = chg.length - 1; i >= 0; i--) { const s = Math.sign(chg[i]); if (!streak) streak = s; else if (s !== Math.sign(streak)) break; else streak += s; if (!s) break; }
  return {
    price: last.c, last_pct: chg[chg.length - 1], prev_close: prev.c, day_high: last.h, day_low: last.l,
    adr: avg(ranges), avg_abs_move: avg(last20chg.map(Math.abs)), days_2pct: last20chg.filter(x => Math.abs(x) >= MIN_MOVE).length,
    avg_vol: avgVol, rel_vol: avgVol ? (last.v || 0) / avgVol : null,
    sma20, sma50, sma20_rising: sma20 > sma20prev, rsi: rsi(closes),
    hi20, lo20, near_hi: last.c >= hi20 * 0.985, near_lo: last.c <= lo20 * 1.015, broke_hi: last.c > hi20, broke_lo: last.c < lo20,
    streak, pm_price: h.pre, pm_pct: h.pre && last.c ? (h.pre / last.c - 1) * 100 : null,
    move5: (last.c / b[b.length - 6].c - 1) * 100
  };
}

/* ---------- 6. score + "do this, because" ---------- */
const fmt = n => n == null ? "—" : n >= 100 ? n.toFixed(2) : n >= 10 ? n.toFixed(2) : n.toFixed(3).replace(/0$/, "");
const vfmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : Math.round(n / 1e3) + "K";
function build(c, a) {
  const e = earningsSoon(c.ticker); const er = e && !e.later ? e : null;
  const reasons = []; let score = 0;

  // How much it moves
  score += Math.min(a.adr, 15) * 2.2 + a.days_2pct * 0.9;
  reasons.push(`Moves ${MIN_MOVE}%+ on ${a.days_2pct} of the last 20 days (average daily range ${a.adr.toFixed(1)}%)`);
  // Volume
  if (a.rel_vol >= 1.5) { score += Math.min(a.rel_vol, 8) * 3; reasons.push(`Volume ${a.rel_vol.toFixed(1)}x normal (${vfmt(a.avg_vol)} avg/day) — money is flowing in`); }
  // Earnings
  if (er) { score += 18; reasons.push(`Earnings ${er.date === now.date ? "today" : er.date} ${er.when} — earnings regularly cause big gaps`); }
  // Pre-market gap
  if (mode === "premarket" && a.pm_pct != null && Math.abs(a.pm_pct) >= 2) { score += Math.min(Math.abs(a.pm_pct), 15) * 1.5; reasons.push(`Gapping ${a.pm_pct > 0 ? "up" : "down"} ${Math.abs(a.pm_pct).toFixed(1)}% pre-market`); }
  // Big move last session
  if (Math.abs(a.last_pct) >= 4) { score += 4; reasons.push(`${a.last_pct > 0 ? "Up" : "Down"} ${Math.abs(a.last_pct).toFixed(1)}% last session — follow-through or reversal likely`); }

  // Direction
  let dir = "either", setup = "Volatility", doThis, trigger, invalid;
  const up = a.price > a.sma20 && a.sma20_rising, down = a.price < a.sma20 && !a.sma20_rising;
  if (er) {
    setup = "Earnings";
    doThis = `Expect a big move after earnings. Don't guess the side — let the first 15 minutes after the open pick the direction, then trade the break of that range.`;
    trigger = `Break of the first 15-min high (long) or low (short)`; invalid = `Price returns inside the first 15-min range`;
  } else if ((a.broke_hi || a.near_hi) && up && (a.rel_vol ?? 0) >= 1.2) {
    dir = "long"; setup = a.broke_hi ? "Breakout" : "Breakout watch"; score += 6;
    reasons.push(a.broke_hi ? `Closed above its 20-day high (${fmt(a.hi20)})` : `Sitting just under its 20-day high (${fmt(a.hi20)})`);
    doThis = a.broke_hi ? `Look to buy dips that hold above ${fmt(a.hi20)} (old high = new support).` : `Go long only if it breaks above ${fmt(a.hi20)} with volume.`;
    trigger = a.broke_hi ? `Holds above ${fmt(a.hi20)}` : `Break above ${fmt(a.hi20)}`; invalid = `Falls back below ${fmt(Math.max(a.sma20, a.prev_close * 0.98))}`;
  } else if ((a.broke_lo || a.near_lo) && down && (a.rel_vol ?? 0) >= 1.2) {
    dir = "short"; setup = a.broke_lo ? "Breakdown" : "Breakdown watch"; score += 6;
    reasons.push(a.broke_lo ? `Closed below its 20-day low (${fmt(a.lo20)})` : `Sitting just above its 20-day low (${fmt(a.lo20)})`);
    doThis = a.broke_lo ? `Look to short weak bounces that fail under ${fmt(a.lo20)}.` : `Go short only if it breaks below ${fmt(a.lo20)} with volume.`;
    trigger = a.broke_lo ? `Fails under ${fmt(a.lo20)}` : `Break below ${fmt(a.lo20)}`; invalid = `Reclaims ${fmt(Math.min(a.sma20, a.prev_close * 1.02))}`;
  } else if (a.rsi != null && a.rsi >= 78 && a.streak >= 4) {
    dir = "short"; setup = "Overextended"; score += 4;
    reasons.push(`Up ${a.streak} days in a row, RSI ${a.rsi.toFixed(0)} (very stretched) — pullbacks get sharp from here`);
    doThis = `Don't chase. Watch for a failed push to new highs; a break below ${fmt(a.day_low)} is the short signal.`;
    trigger = `Break below ${fmt(a.day_low)}`; invalid = `New high above ${fmt(a.day_high)}`;
  } else if (a.rsi != null && a.rsi <= 22 && a.streak <= -4) {
    dir = "long"; setup = "Oversold bounce"; score += 4;
    reasons.push(`Down ${-a.streak} days in a row, RSI ${a.rsi.toFixed(0)} (very oversold) — snap-back rallies are common`);
    doThis = `Wait for a higher low, then a bounce over ${fmt(a.day_high)} is the long signal.`;
    trigger = `Break above ${fmt(a.day_high)}`; invalid = `New low under ${fmt(a.day_low)}`;
  } else if (up && a.move5 > 0) {
    dir = "long"; setup = "Uptrend";
    reasons.push(`Uptrend: above its rising 20-day average (${fmt(a.sma20)}), +${a.move5.toFixed(1)}% this week`);
    doThis = `Buy pullbacks toward ${fmt(a.sma20)} that hold, or a break of ${fmt(a.day_high)}.`;
    trigger = `Bounce off ${fmt(a.sma20)} or break of ${fmt(a.day_high)}`; invalid = `Close below ${fmt(a.sma20 * 0.98)}`;
  } else if (down && a.move5 < 0) {
    dir = "short"; setup = "Downtrend";
    reasons.push(`Downtrend: below its falling 20-day average (${fmt(a.sma20)}), ${a.move5.toFixed(1)}% this week`);
    doThis = `Short failed bounces toward ${fmt(a.sma20)}, or a break of ${fmt(a.day_low)}.`;
    trigger = `Rejection at ${fmt(a.sma20)} or break of ${fmt(a.day_low)}`; invalid = `Close above ${fmt(a.sma20 * 1.02)}`;
  } else {
    doThis = `No clear side yet — it moves a lot but is chopping. Trade the break of yesterday's range: above ${fmt(a.day_high)} long, below ${fmt(a.day_low)} short.`;
    trigger = `Break of ${fmt(a.day_low)}–${fmt(a.day_high)}`; invalid = `Back inside the range`;
  }
  if (mode === "premarket" && a.pm_pct != null && Math.abs(a.pm_pct) >= 2 && ((dir === "long" && a.pm_pct < 0) || (dir === "short" && a.pm_pct > 0)))
    reasons.push(`Careful: the pre-market gap is against this setup — wait for the first 15–30 minutes to confirm`);
  const expected = er ? Math.max(a.adr * 1.8, 5) : Math.max(a.adr, a.avg_abs_move);
  const conf = score >= 55 ? "high" : score >= 38 ? "medium" : "low";
  return { ticker: c.ticker, name: c.name, sector: c.sector, mcapB: c.mcap ? +(c.mcap / 1e9).toFixed(1) : null,
    score: Math.round(score), confidence: conf, direction: dir, setup, do_this: doThis, because: reasons, trigger, invalidation: invalid,
    expected_move_pct: r2(expected), price: r2(a.price), last_pct: r2(a.last_pct), pm_pct: r2(a.pm_pct),
    adr: r2(a.adr), days_2pct: a.days_2pct, avg_vol: Math.round(a.avg_vol), rel_vol: r2(a.rel_vol), rsi: r2(a.rsi),
    sma20: r2(a.sma20), hi20: r2(a.hi20), lo20: r2(a.lo20), earnings: er };
}

const analysed = [];
let qqq = null, spy = null;
candidates.forEach((c, i) => {
  const a = analyse(c, hist[i]); if (!a) return;
  if (c.ticker === "QQQ") qqq = a; if (c.ticker === "SPY") spy = a;
  if (c.index) return;
  if (a.avg_vol < MIN_VOLUME) return;                                       // must trade 100k+/day on average
  const er = earningsSoon(c.ticker);
  if (a.adr < MIN_MOVE && a.days_2pct < 6 && !(er && !er.later)) return;  // must actually move 2%+
  analysed.push(build(c, a));
});
analysed.sort((a, b) => b.score - a.score);
const picks = analysed.slice(0, PICKS);
console.log(`${analysed.length} stocks qualify; keeping top ${picks.length}`);

/* ---------- 7. headlines for the picks (Yahoo search, free) ---------- */
await pool(picks, 4, async p => {
  const j = await getJSON(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(p.ticker)}&quotesCount=0&newsCount=4`);
  p.news = (j?.news || []).slice(0, 3).map(n => ({ title: n.title, publisher: n.publisher, url: String(n.link || "").startsWith("https://") ? n.link : null, time: n.providerPublishTime }));
});

/* ---------- 8. market read (rule-based) ---------- */
function marketRead(n, a) {
  if (!a) return { symbol: n, read: "no data" };
  const trend = a.price > a.sma20 ? (a.sma20_rising ? "uptrend" : "above a flat 20-day average") : (a.sma20_rising ? "pulling back in an uptrend" : "downtrend");
  return { symbol: n, price: r2(a.price), last_pct: r2(a.last_pct), pm_pct: r2(a.pm_pct), sma20: r2(a.sma20), support: r2(Math.max(a.lo20, Math.min(a.sma20, a.price))), resistance: r2(a.hi20), rsi: r2(a.rsi), trend };
}
const mq = marketRead("QQQ", qqq), ms = marketRead("SPY", spy);
const bias = qqq ? (qqq.price > qqq.sma20 && qqq.sma20_rising ? "up" : qqq.price < qqq.sma20 && !qqq.sma20_rising ? "down" : "chop") : "chop";
const longs = picks.filter(p => p.direction === "long").length, shorts = picks.filter(p => p.direction === "short").length;
const market = { direction: bias, nasdaq: mq, sp500: ms,
  because: `Nasdaq (QQQ): ${mq.trend ?? "unclear trend"}${mq.rsi ? `, RSI ${Math.round(mq.rsi)}` : ""}. Today's scan found ${longs} long setups vs ${shorts} short setups${bias === "up" ? " — favour longs, be pickier with shorts" : bias === "down" ? " — favour shorts, be pickier with longs" : " — mixed tape, take only the cleanest setups"}.` };

/* ---------- 9. scorecard: grade the morning list at the close ---------- */
let scorecard = null;
if (mode === "close") {
  try {
    const am = JSON.parse(await fs.readFile(path.join(DATA, "premarket.json"), "utf8"));
    if (am.date_et === now.date) {
      const byT = new Map(universe.map(u => [u.ticker, u]));
      const graded = am.picks.map(p => { const u = byT.get(p.ticker); const pct = u?.pct ?? null;
        const moved = pct != null && Math.abs(pct) >= MIN_MOVE;
        const right = p.direction === "long" ? pct > 0 : p.direction === "short" ? pct < 0 : null;
        return { ticker: p.ticker, direction: p.direction, day_pct: pct, moved_enough: moved, direction_right: right }; });
      const g = graded.filter(x => x.day_pct != null), d = g.filter(x => x.direction_right != null);
      scorecard = { graded, moved_2pct: g.filter(x => x.moved_enough).length, total: g.length, direction_right: d.filter(x => x.direction_right).length, direction_total: d.length };
    }
  } catch {}
}

const out = { scan: mode, date_et: now.date, generated_at: new Date().toISOString(), engine: "rules-v1",
  settings: { min_volume: MIN_VOLUME, min_move_pct: MIN_MOVE, min_price: MIN_PRICE },
  universe_size: universe.length, analysed: candidates.length, qualified: analysed.length,
  market, scorecard, picks,
  earnings_upcoming: [...earnings.entries()].map(([t, e]) => ({ ticker: t, ...e })).filter(e => universe.find(u => u.ticker === e.ticker))
    .slice(0, 40),
  movers: {
    gainers: [...universe].sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0)).slice(0, 15).map(({ ticker, price, pct, volume }) => ({ ticker, price, pct, volume })),
    losers: [...universe].sort((a, b) => (a.pct ?? 0) - (b.pct ?? 0)).slice(0, 15).map(({ ticker, price, pct, volume }) => ({ ticker, price, pct, volume })),
    active: [...universe].sort((a, b) => b.volume - a.volume).slice(0, 15).map(({ ticker, price, pct, volume }) => ({ ticker, price, pct, volume }))
  }
};
await fs.mkdir(path.join(DATA, "history"), { recursive: true });
await fs.writeFile(path.join(DATA, `${mode}.json`), JSON.stringify(out));
await fs.writeFile(path.join(DATA, "history", `${now.date}-${mode}.json`), JSON.stringify(out));
const hfiles = (await fs.readdir(path.join(DATA, "history"))).filter(f => /^\d{4}-.*\.json$/.test(f)).sort();
for (const f of hfiles.slice(0, Math.max(0, hfiles.length - 60))) await fs.unlink(path.join(DATA, "history", f));
console.log(`Saved data/${mode}.json with ${picks.length} picks.`);

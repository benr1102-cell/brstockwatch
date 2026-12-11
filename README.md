# CIPHER — free daily stock-move scanner

**Cost: $0.** No paid services, no API keys, no AI subscription.

Twice every weekday it scans the whole US market (NYSE, Nasdaq and AMEX) by itself:
- **Pre-market (about 7:30 AM ET):** what's set up to move today.
- **After the close (about 4:30 PM ET):** tomorrow's setups, plus a scorecard showing how the morning list actually did.

**What it keeps:** only stocks that
- trade **at least 100,000 shares a day** on average, and
- actually move: an average daily range of **2% or more**, or 2%+ moves on most recent days, or earnings coming up.

**How it ranks them:** by how big a move is likely (volatility, unusual volume, earnings, pre-market gaps, breakouts and breakdowns). It shows the top 25.

**What each pick tells you:**
- **Do this:** for example, "Go long only if it breaks above 182.40 with volume."
- **Because:** the reasons, for example "volume 3.1x normal", "moves 2%+ on 15 of the last 20 days", "earnings after the close".
- **Trigger** and **Wrong if:** the levels to act on and the level where the idea is dead.
- **Expected move size**, plus the latest headlines.

**Be realistic:** this is a rules-based scanner (math on price, volume and earnings), not a crystal ball. It's good at finding stocks that **will move**. Which **direction** they move is much harder, and the daily scorecard will show you honestly how often it gets that right. Not financial advice.

---

## Setup (about 15 minutes, one time)

1. **Make a free GitHub account** at github.com.
2. **Create a repository:** click **+ → New repository**, name it `cipher`, choose **Public** (needed for free hosting), and click Create.
3. **Upload the files:** on the new repo page, click **uploading an existing file**. Drag in **everything inside this folder**, including the `.github`, `scripts` and `data` folders, then click **Commit changes**.
   - On Windows, if `.github` doesn't appear, turn on File Explorer → View → Show → Hidden items.
   - If the uploader won't take the `.github` folder, use **Add file → Create new file** instead. Name it `.github/workflows/scan.yml` and paste in that file's contents.
4. **Turn on the website:** **Settings → Pages → Source: Deploy from a branch → main → / (root) → Save**. After a minute you'll see your link, something like `https://yourname.github.io/cipher/`.
5. **Run the first scan:** open the **Actions** tab (click "I understand… enable" if asked) → **CIPHER market scan** → **Run workflow**, then pick `close` or `premarket`. It takes about 2–4 minutes. After that it runs every weekday on its own.
6. **Put it on your phone:** open your link.
   - **iPhone:** Safari → Share → **Add to Home Screen**.
   - **Android:** Chrome → ⋮ → **Install app**.

## Tweaks (optional)
In the repo, go to **Settings → Secrets and variables → Actions → Variables** and add any of these:
- `MIN_VOLUME`: minimum average shares per day (default `100000`)
- `MIN_MOVE`: the % move you want (default `2`)
- `MIN_PRICE`: skip stocks under this price (default `1`)

## Optional paid extra
Paste an Anthropic API key in the app's Settings to unlock the voice assistant and AI-written rundowns. Everything else stays free without it.

## Where the data comes from
- Nasdaq's public stock screener and earnings calendar
- Yahoo Finance's daily charts and headlines
- TradingView's free chart widget

All free, with no signup. These are unofficial free sources, so if one changes, a scan can fail. You'll see a red ❌ in the Actions tab when that happens.

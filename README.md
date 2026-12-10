# Last-Minute Eurostar Finder

A phone + Mac web app that hunts for cheap last-minute Eurostar tickets between **Paris Gare du Nord and London St Pancras**, in either direction.

**Open it:** https://01nietzsch.github.io/eurostar-finder/

## Using it

1. **Install it once per device.**
   - iPhone: open the link in Safari → Share → *Add to Home Screen*.
   - Mac: Safari → File → *Add to Dock* (or Chrome → install icon in the address bar).
2. **Paste a Claude API key** the first time (Console → Settings → API keys). Give the key a monthly spend limit. The key is stored only on that device and is sent only to `api.anthropic.com`.
3. **Search**: pick a direction, a day (Today / Tomorrow / This weekend / Next 3 days / a date), a time of day, travellers and an optional budget. Add anything else in plain words, e.g. *"after 6pm, Premier is fine"*. Dictation works.
4. **Book**: every result has a button that opens the listing or Eurostar's booking page, already set to your route, date and travellers. You pay there (Apple Pay or saved card).
5. **Nothing good?** The app drafts one short "looking for a ticket" message (FR + EN). *Copy post & open group* copies it and opens a real Eurostar resale group, so you can post it once yourself.

Follow-ups ("Sunday instead", "under £60") rerun the search with the change. Past searches are kept on the device.

## How it works

```
your request ──► Haiku 5.5: turns it into dates, times, travellers, budget
                    │
                    ▼
       ┌─── Opus 5.5 researcher: Eurostar Snap, sales, resellers (SNCF Connect, Trainline…)
       ├─── Opus 5.5 researcher: resale marketplaces (PasseTonBillet, Kelbillet, Reddit, Gumtree…)
       └─── Opus 5.5 researcher: deals + active Facebook resale groups
                    │   (parallel; Claude web search + web fetch)
                    ▼
       code: check every price against the text of the page it came from,
             drop anything unconfirmed, rank, apply budget/time filters
                    │
                    ▼
       Haiku 5.5: two-line summary ──► results with Book buttons
```

**Reliability rules**

- A researcher may only report a price from a page it actually opened, and must copy the exact text that shows it.
- The app then searches that page's real text (as returned by the API) for the quoted text and the price. Prices that can't be found there are **dropped**, and the app says how many were dropped. Links seen only in search results are shown separately as *unconfirmed leads*.
- Facebook groups are only shown if their URL really appeared in search results.
- Official Eurostar fares are loaded with JavaScript, which the researchers can't run. Instead, the app always shows **one-tap links to Eurostar's live prices** for each of your dates.
- A resale ticket is only the *best pick* if it is at least 15% cheaper than the cheapest new ticket. Resale results always carry a reminder about name changes and safe payment.

**Cost**: about $0.50–1.50 per search, shown under each result. Settings has a faster/cheaper mode (medium effort) and lets you switch the researchers to Sonnet 5.5.

## Files

- `index.html`: layout and styles
- `app.js`: UI, Claude API calls (streaming, retries, pause/continue), history, settings
- `core.js`: prompts, trip parsing, stream parser, price verification, ranking, the "looking for" post
- `tests/`: `node tests/core.test.js` (unit tests) and `node tests/e2e.test.js` (full UI run against a fake API, needs `npm install`)

Independent personal tool, not affiliated with Eurostar.

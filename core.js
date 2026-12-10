/*
 * Last-Minute Eurostar Finder: core logic (no DOM).
 * Prompts, trip handling, streaming parser, evidence checks, ranking.
 * Loaded by index.html in the browser, and by tests.js under Node.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ESF = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Constants                                                           */
  /* ------------------------------------------------------------------ */

  const STATIONS = {
    London: { name: 'London St Pancras International', short: 'London', fr: 'Londres', code: '7015400', ptb: '8267', tz: 'Europe/London', country: 'GB' },
    Paris: { name: 'Paris Gare du Nord', short: 'Paris', fr: 'Paris', code: '8727100', ptb: '4916', tz: 'Europe/Paris', country: 'FR' },
  };

  // USD per million tokens (platform.claude.com pricing, Dec 2026).
  const MODELS = {
    'claude-opus-5-5': { label: 'Opus 5.5', in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-sonnet-5-5': { label: 'Sonnet 5.5', in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    'claude-haiku-5-5': { label: 'Haiku 5.5', in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  };
  const WEB_SEARCH_USD = 0.01;

  const TIME_WINDOWS = {
    any: [null, null],
    morning: ['05:00', '12:00'],
    afternoon: ['12:00', '17:00'],
    evening: ['17:00', '23:59'],
  };

  /* ------------------------------------------------------------------ */
  /* Dates                                                               */
  /* ------------------------------------------------------------------ */

  function partsInTZ(date, tz) {
    const f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const o = {};
    for (const p of f.formatToParts(date)) o[p.type] = p.value;
    return o;
  }
  function ymdInTZ(date, tz) { const p = partsInTZ(date, tz); return `${p.year}-${p.month}-${p.day}`; }
  function hmInTZ(date, tz) { const p = partsInTZ(date, tz); return `${p.hour === '24' ? '00' : p.hour}:${p.minute}`; }
  function ymdToUTC(ymd) { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d); }
  function addDays(ymd, n) { return new Date(ymdToUTC(ymd) + n * 86400000).toISOString().slice(0, 10); }
  function weekday(ymd) { return new Date(ymdToUTC(ymd)).getUTCDay(); } // 0 = Sunday
  function isYMD(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(ymdToUTC(s)); }
  function isHM(s) { return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s); }

  function fmtDay(ymd, lang) {
    return new Intl.DateTimeFormat(lang === 'fr' ? 'fr-FR' : 'en-GB', {
      weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
    }).format(ymdToUTC(ymd)).replace(/\./g, '');
  }
  function fmtDayLong(ymd, lang) {
    return new Intl.DateTimeFormat(lang === 'fr' ? 'fr-FR' : 'en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
    }).format(ymdToUTC(ymd));
  }

  function quickDates(kind, now) {
    now = now || new Date();
    const today = ymdInTZ(now, 'Europe/London');
    const wd = weekday(today);
    switch (kind) {
      case 'today': return [today];
      case 'tomorrow': return [addDays(today, 1)];
      case 'weekend':
        if (wd === 6) return [today, addDays(today, 1)];
        if (wd === 0) return [today];
        return [addDays(today, 6 - wd), addDays(today, 7 - wd)];
      case 'next3':
      default: {
        const start = hmInTZ(now, 'Europe/London') >= '21:00' ? addDays(today, 1) : today;
        return [start, addDays(start, 1), addDays(start, 2)];
      }
    }
  }

  function datesLabel(dates, lang) {
    if (!dates || !dates.length) return '';
    if (dates.length === 1) return fmtDay(dates[0], lang);
    let consecutive = true;
    for (let i = 1; i < dates.length; i++) if (addDays(dates[i - 1], 1) !== dates[i]) consecutive = false;
    if (consecutive && dates.length >= 2) return `${fmtDay(dates[0], lang)} – ${fmtDay(dates[dates.length - 1], lang)}`;
    return dates.map(d => fmtDay(d, lang)).join(', ');
  }

  /* ------------------------------------------------------------------ */
  /* Trip                                                                */
  /* ------------------------------------------------------------------ */

  function paxCount(t) { return (t.adults || 0) + (t.youths || 0) + (t.children || 0) + (t.seniors || 0); }

  function paxLabel(t) {
    const parts = [];
    const add = (n, one, many) => { if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`); };
    add(t.adults, 'adult', 'adults');
    add(t.youths, 'youth', 'youths');
    add(t.seniors, 'senior', 'seniors');
    add(t.children, 'child', 'children');
    return parts.join(', ') || '1 adult';
  }

  function timeLabel(t) {
    if (!t.time_from && !t.time_to) return '';
    for (const [k, w] of Object.entries(TIME_WINDOWS)) {
      if (k !== 'any' && w[0] === t.time_from && w[1] === t.time_to) return k;
    }
    if (t.time_from && (!t.time_to || t.time_to === '23:59')) return `after ${t.time_from}`;
    if (t.time_to && (!t.time_from || t.time_from <= '05:00')) return `before ${t.time_to}`;
    return `${t.time_from}–${t.time_to}`;
  }

  function money(amount, currency, opts) {
    if (amount == null || !isFinite(amount)) return '';
    const whole = Math.abs(amount - Math.round(amount)) < 0.005;
    try {
      return new Intl.NumberFormat('en-GB', {
        style: 'currency', currency: currency || 'EUR',
        minimumFractionDigits: whole && !(opts && opts.cents) ? 0 : 2,
        maximumFractionDigits: 2,
      }).format(amount);
    } catch (e) { return `${amount} ${currency || ''}`.trim(); }
  }

  function tripLabel(t) {
    const bits = [`${t.from} → ${t.to}`, datesLabel(t.dates)];
    const tl = timeLabel(t); if (tl) bits.push(tl);
    bits.push(paxLabel(t));
    if (t.max_price) bits.push(`max ${money(t.max_price, t.currency)}`);
    if (t.travel_class && t.travel_class !== 'any') bits.push(t.travel_class);
    return bits.join(' · ');
  }

  function normalizeTrip(raw, defaults, now) {
    raw = raw || {}; defaults = defaults || {}; now = now || new Date();
    const today = ymdInTZ(now, 'Europe/London');
    const from = raw.from === 'Paris' || raw.from === 'London' ? raw.from
      : (raw.to === 'Paris' ? 'London' : raw.to === 'London' ? 'Paris' : (defaults.from === 'Paris' ? 'Paris' : 'London'));
    const to = from === 'London' ? 'Paris' : 'London';
    let dates = Array.isArray(raw.dates) ? raw.dates.filter(isYMD) : [];
    dates = [...new Set(dates)].filter(d => d >= today && d <= addDays(today, 330)).sort().slice(0, 7);
    if (!dates.length) dates = quickDates('next3', now);
    const int = (v, d) => (v === null || v === undefined || v === '' || !isFinite(+v)) ? d : Math.max(0, Math.min(9, Math.round(+v)));
    const t = {
      from, to, dates,
      time_from: isHM(raw.time_from) ? raw.time_from : null,
      time_to: isHM(raw.time_to) ? raw.time_to : null,
      adults: int(raw.adults, int(defaults.adults, 1)),
      youths: int(raw.youths, 0),
      children: int(raw.children, 0),
      seniors: int(raw.seniors, 0),
      max_price: raw.max_price != null && isFinite(+raw.max_price) && +raw.max_price > 0 ? Math.round(+raw.max_price * 100) / 100 : null,
      currency: raw.currency === 'GBP' ? 'GBP' : (raw.currency === 'EUR' ? 'EUR' : (defaults.currency === 'GBP' ? 'GBP' : 'EUR')),
      travel_class: ['Standard', 'Plus', 'Premier'].includes(raw.travel_class) ? raw.travel_class : 'any',
      notes: typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 300) : '',
    };
    if (t.adults + t.youths + t.seniors === 0) t.adults = 1;
    if (t.time_from && t.time_to && t.time_from > t.time_to) { const x = t.time_from; t.time_from = t.time_to; t.time_to = x; }
    t.label = tripLabel(t);
    return t;
  }

  /* ------------------------------------------------------------------ */
  /* Links                                                               */
  /* ------------------------------------------------------------------ */

  function eurostarRegion(trip, pref) {
    if (pref === 'uk-en' || pref === 'fr-fr') return pref;
    return trip.from === 'Paris' ? 'fr-fr' : 'uk-en';
  }

  function eurostarUrl(trip, date, regionPref) {
    const p = new URLSearchParams();
    p.set('adult', String(trip.adults || 0));
    if (trip.youths) p.set('youth', String(trip.youths));
    if (trip.seniors) p.set('senior', String(trip.seniors));
    if (trip.children) p.set('child', String(trip.children));
    p.set('origin', STATIONS[trip.from].code);
    p.set('destination', STATIONS[trip.to].code);
    p.set('outbound', date);
    return `https://www.eurostar.com/search/${eurostarRegion(trip, regionPref)}?${p.toString()}`;
  }

  function passeTonBilletUrl(trip) {
    const d = (trip.dates && trip.dates[0]) || '';
    const dd = d ? `&departure_date=${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '';
    return `https://www.passetonbillet.fr/en/ticket/buy?departure_city=${STATIONS[trip.from].ptb}&arrival_city=${STATIONS[trip.to].ptb}${dd}`;
  }

  function snapUrl(trip) { return `https://snap.eurostar.com/${trip.from === 'Paris' ? 'fr-fr' : 'uk-en'}`; }

  /* Eurostar Snap fares must be booked at least ~48h ahead (Eurostar assigns the train). */
  function snapPossible(trip, now) {
    const today = ymdInTZ(now || new Date(), 'Europe/London');
    return trip.dates.some(d => d >= addDays(today, 2));
  }

  function facebookGroupSearchUrl(trip) {
    const q = trip.from === 'Paris' ? 'billet eurostar paris londres' : 'eurostar tickets london paris';
    return `https://www.facebook.com/search/groups/?q=${encodeURIComponent(q)}`;
  }

  function safeHttps(u) {
    if (typeof u !== 'string') return null;
    const s = u.trim();
    if (!/^https:\/\//i.test(s)) return null;
    try { const x = new URL(s); return x.protocol === 'https:' ? x.href : null; } catch (e) { return null; }
  }

  function hostOf(u) { try { return new URL(u).host.replace(/^www\./, ''); } catch (e) { return ''; } }

  /* ------------------------------------------------------------------ */
  /* Prompts                                                             */
  /* ------------------------------------------------------------------ */

  function nowBlock(now) {
    now = now || new Date();
    const d = ymdInTZ(now, 'Europe/London');
    return `${fmtDayLong(d)} (${d}), ${hmInTZ(now, 'Europe/London')} London time / ${hmInTZ(now, 'Europe/Paris')} Paris time`;
  }

  function buildPlanPrompt(text, defaults, now, prevTrip) {
    const system = [
      'You turn a traveller\'s request into search parameters for Eurostar trains between London (St Pancras International) and Paris (Gare du Nord). Only this route exists in this app.',
      `Now: ${nowBlock(now)}.`,
      'Rules:',
      '- dates: specific travel dates as YYYY-MM-DD, at most 7, never in the past. "today"/"tonight" = today. "tomorrow" = today + 1. "this weekend" = the coming Saturday and Sunday (if today is Saturday: today and tomorrow; if Sunday: today only). A weekday name = its next occurrence (today if it is today). A range like "Fri to Sun" = every day in it. No date given = keep the defaults\' dates.',
      '- time window (local time at the departure station): morning 05:00-12:00, afternoon 12:00-17:00, evening/tonight 17:00-23:59, "after 6pm" 18:00-23:59, "before 10" 05:00-10:00. Otherwise null.',
      '- direction from the request (e.g. "to London" means from Paris). If absent, keep the defaults\' direction.',
      '- passengers: adults, youths (12-25), seniors (60+), children (4-11). Keep defaults unless the request changes them.',
      '- max_price: a number only if the traveller gives a budget, per person. currency "GBP" if they say £/pounds/quid, "EUR" if €/euros, else the defaults\' currency.',
      '- travel_class: "Standard", "Plus", "Premier" or "any".',
      '- notes: anything else useful for the search (e.g. "return on Sunday", "flexible ticket wanted"), else "".',
      '- clarify: null, unless the request is not about a Paris-London Eurostar trip at all; then a short question.',
      'Reply with JSON only, no prose: {"from":"London|Paris","to":"London|Paris","dates":["YYYY-MM-DD"],"time_from":"HH:MM"|null,"time_to":"HH:MM"|null,"adults":1,"youths":0,"seniors":0,"children":0,"max_price":null,"currency":"EUR","travel_class":"any","notes":"","clarify":null}',
    ].join('\n');
    const lines = [];
    if (prevTrip) {
      lines.push('This is a follow-up. Previous search parameters (keep everything the traveller does not change):');
      lines.push(JSON.stringify(stripTrip(prevTrip)));
    } else {
      lines.push('Defaults from the app (use them for anything the request does not say):');
      lines.push(JSON.stringify(stripTrip(defaults)));
    }
    lines.push('', `Traveller's request: """${String(text || '').slice(0, 600)}"""`);
    return { system, user: lines.join('\n') };
  }

  function stripTrip(t) {
    if (!t) return {};
    const o = {};
    for (const k of ['from', 'to', 'dates', 'time_from', 'time_to', 'adults', 'youths', 'seniors', 'children', 'max_price', 'currency', 'travel_class', 'notes']) {
      if (t[k] !== undefined) o[k] = t[k];
    }
    return o;
  }

  function tripBrief(trip) {
    const tw = timeLabel(trip);
    return [
      `Direction: ${STATIONS[trip.from].name} → ${STATIONS[trip.to].name} (one way)`,
      `Dates: ${trip.dates.map(d => `${fmtDayLong(d)} (${d})`).join('; ')}`,
      `Departure time window: ${tw ? `${tw} (${trip.time_from || '00:00'}–${trip.time_to || '23:59'} local time at ${trip.from})` : 'any time'}`,
      `Passengers: ${paxLabel(trip)}`,
      `Budget: ${trip.max_price ? `up to ${money(trip.max_price, trip.currency)} per person` : 'none stated (cheapest wins)'}`,
      `Class: ${trip.travel_class === 'any' ? 'any' : trip.travel_class}`,
      trip.notes ? `Traveller's notes: ${trip.notes}` : null,
    ].filter(Boolean).join('\n');
  }

  const OUTPUT_SPEC = [
    'OUTPUT. End your reply with exactly one ```json code block and nothing after it:',
    '{',
    '  "options": [{',
    '    "kind": "official" | "reseller" | "resale",',
    '    "source": "site or platform name",',
    '    "url": "https URL of the page you fetched that shows this price (the listing itself when there is one)",',
    '    "price": 70,',
    '    "currency": "EUR" | "GBP",',
    '    "price_basis": "per_person" | "total",',
    '    "date": "YYYY-MM-DD" | null,',
    '    "depart": "HH:MM" | null,',
    '    "arrive": "HH:MM" | null,',
    '    "from": "London" | "Paris",',
    '    "to": "London" | "Paris",',
    '    "travel_class": "Standard" | "Plus" | "Premier" | null,',
    '    "seats": 1 | null,',
    '    "conditions": "short: refund/exchange rules, how the ticket is transferred",',
    '    "name_change": "yes" | "no" | "unknown",',
    '    "indicative": false,',
    '    "nearby_date": false,',
    '    "evidence": "text copied exactly from the fetched page, including the price"',
    '  }],',
    '  "checked": [{"source": "name", "status": "found" | "no_prices" | "blocked" | "nothing_matching", "note": "max 12 words"}],',
    '  "groups": [{"name": "group name", "url": "https URL", "note": "max 12 words"}]',
    '}',
    'Use [] for empty lists. indicative = true for a generic "from"/"starting at" price that is not tied to one train on a requested date. nearby_date = true for a date within 1 day of the requested dates but not one of them. Keep every text field short.',
  ].join('\n');

  const SHARED_RULES = [
    'You are one of three researchers in a team hunting cheap Eurostar tickets for a real traveller who will book within hours. Being right matters more than finding a lot: a wrong price wastes their time and money.',
    '',
    'HOW TO WORK',
    '- Use web_search to discover pages and web_fetch to open the specific pages that may show prices or listings.',
    '- Report a fare or listing ONLY if you opened its page with web_fetch in this conversation and the fetched text shows the price. Copy "evidence" character for character from that fetched text: 30 to 200 characters, containing the price as written on the page. Never paraphrase it, translate it or stitch fragments together.',
    '- Booking engines that need JavaScript or a login (eurostar.com search pages, Trainline and SNCF Connect searches, Facebook) show no prices to you. Do not fetch eurostar.com/search pages: the app already gives the traveller a one-tap link to live Eurostar prices. Note any blocked site in "checked" and move on. Never retry a site more than twice.',
    '- Never invent, estimate or average prices. When unsure that a listing matches the requested direction, date and time, leave it out or set the flags.',
    '- Prices are per person unless the page says otherwise. Keep the currency shown on the page.',
    '- Be quick: you have a limited number of searches and fetches. Stop as soon as your assignment is covered.',
  ].join('\n');

  const TRACKS = [
    {
      id: 'official',
      title: 'Official & resellers',
      searches: 5, fetches: 6,
      brief: (trip) => [
        'YOUR ASSIGNMENT: official and reseller fares.',
        '- Eurostar\'s own fares and Eurostar Snap prices only appear inside their booking engines, which you cannot read, and the app already gives the traveller one-tap links to them. Do not fetch eurostar.com search pages or snap.eurostar.com.',
        '- Look instead for any Eurostar sale or promotion running now for this route (news or deal pages that state a price).',
        '- Third-party sellers (SNCF Connect, Trainline, Omio, Rail Europe, Trip.com, Kombo and similar): look for pages that show prices for the requested dates, such as fare calendars or "cheapest by day" tables. A generic "from €X" price goes in with indicative = true.',
        '- kind = "official" for Eurostar itself, "reseller" for third-party sites.',
        '- Skip second-hand marketplaces and Facebook: two other researchers cover them. groups = [].',
      ].join('\n'),
    },
    {
      id: 'resale',
      title: 'Resale marketplaces',
      searches: 5, fetches: 9,
      brief: (trip) => [
        'YOUR ASSIGNMENT: second-hand tickets resold by individuals.',
        `- Start with PasseTonBillet, a secure resale platform with many Eurostar tickets. This page lists ${trip.from} → ${trip.to} tickets: ${passeTonBilletUrl(trip)} . Fetch it first and check that its heading shows the right direction ("${STATIONS[trip.from].fr} → ${STATIONS[trip.to].fr}"). The first section lists tickets for ${fmtDayLong(trip.dates[0])} ("No resale tickets for this date" means none); "Tickets for other dates" lists the following days. Then fetch the listing page ("/en/ticket/...") of every ticket on a requested or nearby date to confirm its price and conditions.`,
        '- Then look for other active resale sources: Kelbillet, Reddit, public Facebook posts that are visible without login, Gumtree, Leboncoin, and anything else you discover. Search in French and English (for example "billet eurostar Paris Londres 12 décembre", "eurostar ticket for sale London Paris").',
        '- kind = "resale". In conditions say how the ticket is transferred (platform transfer, name change, e-ticket) and any restriction the listing shows (e.g. "return trip required", "Club Eurostar fare").',
        '- groups = [] (another researcher handles groups).',
      ].join('\n'),
    },
    {
      id: 'deals',
      title: 'Deals & groups',
      searches: 5, fetches: 4,
      brief: (trip) => [
        'YOUR ASSIGNMENT: deals and community.',
        '1. Look for any current Eurostar promotion, sale, Snap deal, promo code or discount (youth, senior, Club Eurostar offers) that could apply to this trip. Report a concrete fare as an option only if you fetched a page that shows a price for this route; otherwise describe the deal in a "checked" note.',
        '2. Find 1 to 3 active Facebook groups where people buy, sell or swap Eurostar tickets between Paris and London (French- and English-speaking). Return them in "groups" with their real URL (facebook.com/groups/...). Only use URLs that appeared in your search or fetch results, never ones you guess. Prefer groups that look busy and specific to Eurostar or Paris-London.',
      ].join('\n'),
    },
  ];

  function buildTrackPrompt(trackId, trip, now) {
    const track = TRACKS.find(t => t.id === trackId);
    const system = `${SHARED_RULES}\n\n${OUTPUT_SPEC}`;
    const user = [
      `Today: ${nowBlock(now)}.`,
      '',
      'TRIP',
      tripBrief(trip),
      '',
      track.brief(trip),
      '',
      `You have at most ${track.searches} web searches and ${track.fetches} page fetches. Finish with the JSON block.`,
    ].join('\n');
    return { system, user, track };
  }

  function buildSummaryPrompt(trip, ranked, checked, stats) {
    const pick = ranked.best;
    const list = ranked.main.slice(0, 5).map(o => compactOption(o));
    const system = 'You write the two-line summary at the top of a ticket-search result screen. Use only the data given. Plain text, no markdown, no emoji. Be concrete: prices, times, sources. Never claim anything is booked or guaranteed. The options cover resale tickets, deals and resellers only: Eurostar\'s own fares cannot be read automatically, and the screen shows a button right below your summary that opens every official train with live prices. If few options were found, say that the official trains are one tap away.';
    const user = [
      `Trip: ${trip.label}`,
      `Best pick (chosen by the app): ${pick ? JSON.stringify(compactOption(pick)) : 'none'}`,
      `Confirmed options (cheapest first): ${JSON.stringify(list)}`,
      `Other verified options outside the exact request: ${ranked.other.length}. Unconfirmed leads: ${ranked.leads.length}.`,
      `Sources checked: ${JSON.stringify(checked.slice(0, 12).map(c => `${c.source}: ${c.status}`))}`,
      `Budget: ${trip.max_price ? money(trip.max_price, trip.currency) + ' per person' : 'none'}. Within budget: ${stats.withinBudget}.`,
      '',
      'Reply with JSON only: {"headline": "max 22 words: what was found", "best_reason": "max 20 words: why the best pick, or empty string if none"}',
    ].join('\n');
    return { system, user };
  }

  function compactOption(o) {
    return {
      price: money(o.price, o.currency) + (o.price_basis === 'total' ? ' total' : ''),
      date: o.date, depart: o.depart, arrive: o.arrive, class: o.travel_class,
      source: o.source, kind: o.kind, conditions: o.conditions, name_change: o.name_change,
    };
  }

  function fallbackSummary(trip, ranked) {
    const b = ranked.best;
    if (b) {
      const when = [b.date ? fmtDay(b.date) : null, b.depart].filter(Boolean).join(' ');
      return {
        headline: `Cheapest confirmed: ${money(b.price, b.currency)} ${when ? `on ${when} ` : ''}via ${b.source}. ${ranked.main.length} confirmed option${ranked.main.length === 1 ? '' : 's'} in total.`,
        best_reason: b.kind === 'resale' ? 'Lowest confirmed price. It is a resale ticket, so check the name-change rules before paying.' : 'Lowest confirmed price from an official or reseller source.',
      };
    }
    return {
      headline: 'No confirmed ticket matched this search. Check the live Eurostar prices below or post a "looking for" message.',
      best_reason: '',
    };
  }

  /* ------------------------------------------------------------------ */
  /* Streaming (SSE) + message accumulation                              */
  /* ------------------------------------------------------------------ */

  function createSSEParser(onEvent) {
    let buf = '';
    function flushBlock(block) {
      let event = 'message'; const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        const i = line.indexOf(':');
        const field = i === -1 ? line : line.slice(0, i);
        let value = i === -1 ? '' : line.slice(i + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (!data.length) return;
      const raw = data.join('\n');
      let obj;
      try { obj = JSON.parse(raw); } catch (e) { return; }
      onEvent(event, obj);
    }
    return {
      push(text) {
        buf += text;
        let m;
        while ((m = /\r?\n\r?\n/.exec(buf))) {
          const block = buf.slice(0, m.index);
          buf = buf.slice(m.index + m[0].length);
          flushBlock(block);
        }
      },
      flush() { if (buf.trim()) flushBlock(buf); buf = ''; },
    };
  }

  function createMessageAccumulator(onActivity) {
    const msg = { id: null, model: null, content: [], stop_reason: null, usage: {} };
    const emit = (a) => { if (onActivity) { try { onActivity(a); } catch (e) { /* UI errors never break the stream */ } } };
    return {
      handle(eventName, ev) {
        const type = ev && ev.type;
        if (type === 'message_start') {
          msg.id = ev.message && ev.message.id; msg.model = ev.message && ev.message.model;
          Object.assign(msg.usage, (ev.message && ev.message.usage) || {});
        } else if (type === 'content_block_start') {
          const b = JSON.parse(JSON.stringify(ev.content_block || {}));
          if (b.type === 'text' && typeof b.text !== 'string') b.text = '';
          if (b.type === 'thinking' && typeof b.thinking !== 'string') b.thinking = '';
          if (b.type === 'server_tool_use' || b.type === 'tool_use') {
            Object.defineProperty(b, '_json', { value: '', writable: true, enumerable: false, configurable: true });
            if (!b.input) b.input = {};
          }
          msg.content[ev.index] = b;
          emit({ kind: 'start', block: b });
        } else if (type === 'content_block_delta') {
          const b = msg.content[ev.index]; const d = ev.delta || {};
          if (!b) return;
          if (d.type === 'text_delta') b.text += d.text || '';
          else if (d.type === 'input_json_delta') b._json += d.partial_json || '';
          else if (d.type === 'thinking_delta') b.thinking += d.thinking || '';
          else if (d.type === 'signature_delta') b.signature = (b.signature || '') + (d.signature || '');
          else if (d.type === 'citations_delta') (b.citations || (b.citations = [])).push(d.citation);
        } else if (type === 'content_block_stop') {
          const b = msg.content[ev.index];
          if (!b) return;
          if (Object.prototype.hasOwnProperty.call(b, '_json')) {
            if (b._json) { try { b.input = JSON.parse(b._json); } catch (e) { /* keep {} */ } }
            delete b._json;
          }
          emit({ kind: 'stop', block: b });
        } else if (type === 'message_delta') {
          if (ev.delta && ev.delta.stop_reason) msg.stop_reason = ev.delta.stop_reason;
          if (ev.usage) mergeUsage(msg.usage, ev.usage);
        } else if (type === 'error') {
          const err = new Error((ev.error && ev.error.message) || 'The stream reported an error');
          err.code = (ev.error && ev.error.type) || 'stream_error';
          err.retryable = /overloaded|api_error|rate_limit/i.test(err.code);
          throw err;
        }
      },
      result() { return { ...msg, content: msg.content.filter(Boolean) }; },
    };
  }

  function mergeUsage(into, u) {
    for (const [k, v] of Object.entries(u || {})) {
      if (v && typeof v === 'object' && !Array.isArray(v)) into[k] = Object.assign({}, into[k] || {}, v);
      else if (v !== null && v !== undefined) into[k] = v;
    }
    return into;
  }

  /* Blocks to send back unchanged after pause_turn. */
  function resendable(content) {
    return content.map(b => {
      const c = JSON.parse(JSON.stringify(b));
      if (c.type === 'text' && Array.isArray(c.citations) && !c.citations.length) delete c.citations;
      return c;
    });
  }

  function usageCost(model, u) {
    const p = MODELS[model] || MODELS['claude-opus-5-5'];
    u = u || {};
    const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
    return ((u.input_tokens || 0) * p.in + (u.output_tokens || 0) * p.out +
      (u.cache_read_input_tokens || 0) * p.cacheRead + (u.cache_creation_input_tokens || 0) * p.cacheWrite) / 1e6 +
      searches * WEB_SEARCH_USD;
  }

  /* ------------------------------------------------------------------ */
  /* JSON extraction                                                     */
  /* ------------------------------------------------------------------ */

  function extractJson(text) {
    const s = String(text || '');
    const fences = [...s.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g)];
    for (let i = fences.length - 1; i >= 0; i--) {
      const v = tryParse(fences[i][1]);
      if (v && typeof v === 'object') return v;
    }
    const end = s.lastIndexOf('}');
    if (end === -1) return null;
    for (let i = s.indexOf('{'); i !== -1 && i < end; i = s.indexOf('{', i + 1)) {
      const v = tryParse(s.slice(i, end + 1));
      if (v && typeof v === 'object') return v;
    }
    return null;
  }
  function tryParse(x) { try { return JSON.parse(String(x).trim()); } catch (e) { return null; } }

  /* ------------------------------------------------------------------ */
  /* Evidence + verification                                             */
  /* ------------------------------------------------------------------ */

  function normUrl(u) {
    try {
      const x = new URL(String(u).trim().replace(/&amp;/g, '&'));
      const path = x.pathname.replace(/\/+$/, '') || '/';
      const q = [...x.searchParams].filter(([k]) => !/^(utm_|fbclid$|gclid$|ref$|eaf-)/i.test(k))
        .sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1])).map(([k, v]) => `${k}=${v}`).join('&');
      return (x.host.replace(/^www\./, '').toLowerCase() + path + (q ? `?${q}` : '')).replace(/^m\.facebook\.com/, 'facebook.com');
    } catch (e) { return String(u || '').trim().toLowerCase(); }
  }

  function normText(s) {
    return String(s || '').normalize('NFKC')
      .replace(/[     ]/g, ' ')
      .replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"')
      .replace(/[–—−]/g, '-')
      .replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function priceRegex(price) {
    const n = Number(price);
    if (!isFinite(n) || n <= 0) return null;
    const int = Math.floor(n + 1e-9);
    const cents = Math.round((n - int) * 100);
    const intPat = String(int).replace(/\B(?=(\d{3})+(?!\d))/g, '[ ,. ]?');
    const dec = cents ? `[.,]${String(cents).padStart(2, '0').replace(/0$/, '0?')}` : '(?:[.,]0{1,2})?';
    return new RegExp(`(^|[^\\d.,])${intPat}${dec}(?![\\d]|[.,]\\d)`);
  }

  function collectEvidence(contents) {
    const docs = []; const searchUrls = new Map(); const fetchErrors = []; const cited = [];
    const calls = new Map(); let searches = 0; let fetches = 0;
    for (const content of contents || []) {
      for (const b of content || []) {
        if (!b || !b.type) continue;
        if (b.type === 'server_tool_use') {
          calls.set(b.id, b);
          if (b.name === 'web_search') searches++;
          if (b.name === 'web_fetch') fetches++;
        } else if (b.type === 'web_fetch_tool_result') {
          const c = b.content || {};
          if (c.type === 'web_fetch_result') {
            const doc = c.content || {};
            const src = doc.source || {};
            docs.push({
              url: c.url || (calls.get(b.tool_use_id) && calls.get(b.tool_use_id).input.url) || '',
              title: doc.title || '',
              text: src.type === 'text' ? String(src.data || '') : '',
              retrieved_at: c.retrieved_at || null,
            });
          } else {
            const call = calls.get(b.tool_use_id);
            fetchErrors.push({ url: call && call.input && call.input.url, code: c.error_code || 'error' });
          }
        } else if (b.type === 'web_search_tool_result') {
          if (Array.isArray(b.content)) {
            for (const r of b.content) if (r && r.url) searchUrls.set(normUrl(r.url), { url: r.url, title: r.title || '', page_age: r.page_age || null });
          }
        } else if (b.type === 'text' && Array.isArray(b.citations)) {
          for (const c of b.citations) if (c && c.cited_text) cited.push({ url: c.url || '', text: c.cited_text });
        }
      }
    }
    for (const d of docs) d.norm = normText(d.text);
    return { docs, searchUrls, fetchErrors, cited, searches, fetches };
  }

  const MONTHS_EN = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const MONTHS_FR = ['janv', 'f[ée]v', 'mars', 'avr', 'mai', 'juin', 'juil', 'ao[ûu]t', 'sept', 'oct', 'nov', 'd[ée]c'];
  function dateRegex(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    const mon = `(?:${MONTHS_EN[m - 1]}|${MONTHS_FR[m - 1]})`;
    return new RegExp(`(?:\\b${d}(?:er|st|nd|rd|th)?\\s+${mon}|${mon}[a-zé]*\\.?\\s+${d}(?!\\d)|\\b0?${d}[/.-]0?${m}(?!\\d)|${ymd})`);
  }
  function timeRegex(hm) {
    const [hh, mm] = hm.split(':');
    return new RegExp(`(?:^|[^\\d])${hh.replace(/^0/, '0?')}\\s?[:h.]\\s?${mm}(?!\\d)`);
  }
  const ANY_PRICE = /(?:[€£]\s?\d{1,4}(?:[.,]\d{1,2})?|\d{1,4}(?:[.,]\d{1,2})?\s?(?:€|£|eur\b|gbp\b|euros?\b))/g;
  /* End index of the last price-like token that finishes before position i (or -1). */
  function prevPriceEnd(text, i) {
    const from = Math.max(0, i - 500);
    const seg = text.slice(from, i);
    let end = -1; let m;
    ANY_PRICE.lastIndex = 0;
    while ((m = ANY_PRICE.exec(seg))) { if (from + m.index + m[0].length < i - 1) end = from + m.index + m[0].length; }
    return end;
  }
  /*
   * Is the price at position i tied to the claimed train? On listing pages each ticket's
   * time sits between the previous ticket's price and its own price, so the claimed
   * departure time must appear in that stretch. With no time, the claimed date must
   * appear shortly before the price.
   */
  function priceTiedToTrain(o, text, i) {
    if (!o.depart && !o.date) return true;
    const start = Math.max(prevPriceEnd(text, i), i - (o.depart ? 260 : 300), 0);
    const seg = text.slice(start, i + 120);
    return o.depart ? timeRegex(o.depart).test(seg) : dateRegex(o.date).test(seg);
  }
  function priceInContext(o, text, re, at) {
    if (at != null) return priceTiedToTrain(o, text, at);
    const g = new RegExp(re.source, 'g');
    let m;
    while ((m = g.exec(text))) {
      if (priceTiedToTrain(o, text, m.index + m[1].length)) return true;
      if (g.lastIndex === m.index) g.lastIndex++;
    }
    return false;
  }

  function verifyOption(o, ev) {
    const out = { status: 'unverified', doc: null, note: '' };
    if (!o.url) { out.note = 'no link'; return out; }
    const key = normUrl(o.url);
    const evid = normText(o.evidence);
    const re = priceRegex(o.price);
    let doc = ev.docs.find(d => normUrl(d.url) === key) || null;
    if (!doc && evid.length >= 12) doc = ev.docs.find(d => d.norm.includes(evid)) || null;
    if (doc) {
      out.doc = doc;
      const at = evid.length >= 6 ? doc.norm.indexOf(evid) : -1;
      const pm = re ? re.exec(evid) : null;
      if (at !== -1 && pm && priceInContext(o, doc.norm, re, at + pm.index + pm[1].length)) {
        out.status = 'verified'; out.note = 'quoted text and price found on the page';
      } else if (re && priceInContext(o, doc.norm, re)) {
        out.status = 'on_page'; out.note = 'price found on the page next to this date/time';
      } else if (re && re.test(doc.norm)) {
        out.status = 'lead'; out.note = 'price is on the page, but not clearly for this date/time';
      } else {
        out.note = 'price not found on the page that was opened';
      }
      return out;
    }
    const cite = ev.cited.find(c => normUrl(c.url) === key && re && re.test(normText(c.text)));
    if (cite) { out.status = 'lead'; out.note = 'seen in a search snippet, page not opened'; return out; }
    if (ev.searchUrls.has(key)) { out.status = 'lead'; out.note = 'found in search results, page not opened'; return out; }
    out.note = 'link never appeared in any source';
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Sanitising model output                                             */
  /* ------------------------------------------------------------------ */

  const str = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
  const city = (v) => (v === 'London' || v === 'Paris' ? v : (/lond/i.test(v || '') ? 'London' : /paris/i.test(v || '') ? 'Paris' : null));

  function sanitizeOption(o) {
    if (!o || typeof o !== 'object') return null;
    const url = safeHttps(o.url);
    const price = Number(String(o.price).replace(',', '.'));
    if (!url || !isFinite(price) || price <= 0 || price > 5000) return null;
    let currency = o.currency === 'GBP' || o.currency === 'EUR' ? o.currency : null;
    const ev = String(o.evidence || '');
    const hasGbp = /£|\bgbp\b/i.test(ev); const hasEur = /€|\beur\b|euro/i.test(ev);
    if (hasGbp && !hasEur) currency = 'GBP';
    else if (hasEur && !hasGbp) currency = 'EUR';
    if (!currency) currency = 'EUR';
    const kind = ['official', 'reseller', 'resale'].includes(o.kind) ? o.kind : 'reseller';
    return {
      kind, url, price, currency,
      source: str(o.source, 40) || hostOf(url),
      price_basis: o.price_basis === 'total' ? 'total' : 'per_person',
      date: isYMD(o.date) ? o.date : null,
      depart: isHM(o.depart) ? o.depart : null,
      arrive: isHM(o.arrive) ? o.arrive : null,
      from: city(o.from), to: city(o.to),
      travel_class: ['Standard', 'Plus', 'Premier'].includes(o.travel_class) ? o.travel_class : null,
      seats: Number.isInteger(o.seats) && o.seats > 0 && o.seats < 20 ? o.seats : null,
      conditions: str(o.conditions, 220),
      name_change: ['yes', 'no', 'unknown'].includes(o.name_change) ? o.name_change : 'unknown',
      indicative: o.indicative === true,
      nearby_date: o.nearby_date === true,
      evidence: str(o.evidence, 300),
    };
  }

  function sanitizeTrackOutput(p) {
    p = p && typeof p === 'object' ? p : {};
    return {
      options: Array.isArray(p.options) ? p.options.slice(0, 40) : [],
      checked: (Array.isArray(p.checked) ? p.checked : []).slice(0, 20).map(c => ({
        source: str(c && c.source, 40), status: ['found', 'no_prices', 'blocked', 'nothing_matching'].includes(c && c.status) ? c.status : 'nothing_matching', note: str(c && c.note, 100),
      })).filter(c => c.source),
      groups: (Array.isArray(p.groups) ? p.groups : []).slice(0, 6).map(g => ({ name: str(g && g.name, 90), url: safeHttps(g && g.url), note: str(g && g.note, 100) })).filter(g => g.name && g.url),
    };
  }

  function groupSeen(g, ev) {
    const key = normUrl(g.url);
    if (ev.searchUrls.has(key)) return true;
    if (ev.docs.some(d => normUrl(d.url) === key || d.text.includes(g.url))) return true;
    if (ev.cited.some(c => normUrl(c.url) === key)) return true;
    for (const k of ev.searchUrls.keys()) if (k.startsWith(key) || key.startsWith(k)) return true;
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Merge + rank                                                        */
  /* ------------------------------------------------------------------ */

  function toEurPerPerson(o, trip, gbpToEur) {
    const rate = o.currency === 'GBP' ? (gbpToEur || 1.17) : 1;
    const per = o.price_basis === 'total' ? Math.max(1, paxCount(trip)) : 1;
    return (o.price / per) * rate;
  }

  function fitToTrip(o, trip) {
    if (o.from && o.from !== trip.from) return 'wrong_direction';
    if (o.to && o.to !== trip.to) return 'wrong_direction';
    if (o.indicative) return 'indicative';
    if (!o.date) return 'no_date';
    if (!trip.dates.includes(o.date)) {
      const near = trip.dates.some(d => addDays(d, 1) === o.date || addDays(d, -1) === o.date);
      return near ? 'nearby' : 'other_date';
    }
    if (o.depart && (trip.time_from || trip.time_to)) {
      if ((trip.time_from && o.depart < trip.time_from) || (trip.time_to && o.depart > trip.time_to)) return 'outside_time';
    }
    if (trip.travel_class !== 'any' && o.travel_class && o.travel_class !== trip.travel_class) return 'other_class';
    return 'match';
  }

  const VERIFY_RANK = { verified: 3, on_page: 2, lead: 1, unverified: 0 };
  const KIND_RANK = { official: 3, reseller: 2, resale: 1 };

  function mergeAndRank(trackResults, trip, gbpToEur) {
    const all = []; const checked = []; const groups = []; const dropped = [];
    for (const t of trackResults) {
      if (!t || !t.output) continue;
      for (const raw of t.output.options) {
        const o = sanitizeOption(raw);
        if (!o) { dropped.push({ reason: 'incomplete', source: raw && raw.source }); continue; }
        const v = verifyOption(o, t.evidence);
        if (v.status === 'unverified') { dropped.push({ reason: v.note, source: o.source, price: o.price, currency: o.currency }); continue; }
        o.verify = v.status; o.verifyNote = v.note; o.retrieved_at = (v.doc && v.doc.retrieved_at) || null; o.track = t.id;
        all.push(o);
      }
      for (const c of t.output.checked) checked.push({ ...c, track: t.id });
      for (const g of t.output.groups) if (groupSeen(g, t.evidence)) groups.push(g);
    }

    // de-duplicate (same listing reported twice)
    const byKey = new Map();
    for (const o of all) {
      const k = [normUrl(o.url), o.date, o.depart, o.price, o.currency, o.travel_class].join('|');
      const prev = byKey.get(k);
      if (!prev || VERIFY_RANK[o.verify] > VERIFY_RANK[prev.verify]) byKey.set(k, o);
    }
    const opts = [...byKey.values()];
    const budgetEur = trip.max_price ? trip.max_price * (trip.currency === 'GBP' ? (gbpToEur || 1.17) : 1) : null;
    for (const o of opts) {
      o.eurPP = toEurPerPerson(o, trip, gbpToEur);
      o.fit = fitToTrip(o, trip);
      o.overBudget = budgetEur != null && o.eurPP > budgetEur + 0.5;
      if (o.seats != null && o.seats < paxCount(trip)) o.fewSeats = true;
    }
    const sortFn = (a, b) => a.eurPP - b.eurPP || KIND_RANK[b.kind] - KIND_RANK[a.kind] || (a.date || '').localeCompare(b.date || '') || (a.depart || '').localeCompare(b.depart || '');
    const confirmed = (o) => o.verify === 'verified' || o.verify === 'on_page';

    const main = opts.filter(o => confirmed(o) && o.fit === 'match' && !o.overBudget && !o.fewSeats).sort(sortFn);
    const other = opts.filter(o => confirmed(o) && o.fit !== 'wrong_direction' && o.fit !== 'indicative' && !main.includes(o))
      .filter(o => o.fit !== 'other_date' || isWithinDays(o.date, trip.dates, 3)).sort(sortFn);
    const indicative = opts.filter(o => confirmed(o) && o.fit === 'indicative').sort(sortFn);
    const leads = opts.filter(o => o.verify === 'lead' && o.fit !== 'wrong_direction').sort(sortFn);

    // Best pick: cheapest confirmed match; a resale ticket must save >= 15% over the cheapest official/reseller one.
    let best = main[0] || null;
    if (best && best.kind === 'resale') {
      const firstNew = main.find(o => o.kind !== 'resale');
      if (firstNew && firstNew.eurPP <= best.eurPP * 1.15) best = firstNew;
    }
    const seen = new Set();
    const uniqGroups = groups.filter(g => { const k = normUrl(g.url); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 3);

    return {
      best, main, other, indicative, leads, dropped,
      checked: dedupeChecked(checked), groups: uniqGroups,
      stats: { withinBudget: main.length, total: opts.length },
    };
  }

  function isWithinDays(date, dates, n) {
    if (!date) return false;
    return dates.some(d => Math.abs((ymdToUTC(date) - ymdToUTC(d)) / 86400000) <= n);
  }

  function dedupeChecked(list) {
    const m = new Map();
    const order = { found: 3, nothing_matching: 2, no_prices: 1, blocked: 0 };
    for (const c of list) {
      const k = c.source.toLowerCase();
      const prev = m.get(k);
      if (!prev || order[c.status] > order[prev.status]) m.set(k, c);
    }
    return [...m.values()];
  }

  /* ------------------------------------------------------------------ */
  /* "Looking for a ticket" post                                         */
  /* ------------------------------------------------------------------ */

  function frDates(dates) {
    const f = (d, opts) => new Intl.DateTimeFormat('fr-FR', Object.assign({ timeZone: 'UTC' }, opts)).format(ymdToUTC(d));
    if (dates.length === 1) return `le ${f(dates[0], { weekday: 'long', day: 'numeric', month: 'long' })}`;
    const sameMonth = dates.every(d => d.slice(0, 7) === dates[0].slice(0, 7));
    const consecutive = dates.every((d, i) => i === 0 || addDays(dates[i - 1], 1) === d);
    if (consecutive && sameMonth) return `entre le ${f(dates[0], { weekday: 'long', day: 'numeric' })} et le ${f(dates[dates.length - 1], { weekday: 'long', day: 'numeric', month: 'long' })}`;
    return `le ${dates.map(d => f(d, { day: 'numeric', month: 'long' })).join(', le ')}`;
  }
  function enDates(dates) {
    const f = (d, opts) => new Intl.DateTimeFormat('en-GB', Object.assign({ timeZone: 'UTC' }, opts)).format(ymdToUTC(d));
    if (dates.length === 1) return `on ${f(dates[0], { weekday: 'short', day: 'numeric', month: 'short' })}`;
    const consecutive = dates.every((d, i) => i === 0 || addDays(dates[i - 1], 1) === d);
    if (consecutive) return `between ${f(dates[0], { weekday: 'short', day: 'numeric' })} and ${f(dates[dates.length - 1], { weekday: 'short', day: 'numeric', month: 'short' })}`;
    return `on ${dates.map(d => f(d, { weekday: 'short', day: 'numeric', month: 'short' })).join(' or ')}`;
  }
  function timePhrase(trip, lang) {
    const tl = timeLabel(trip);
    if (!tl) return '';
    const fr = { morning: ' (plutôt le matin)', afternoon: ' (plutôt l\'après-midi)', evening: ' (plutôt le soir)' };
    const en = { morning: ' (ideally in the morning)', afternoon: ' (ideally in the afternoon)', evening: ' (ideally in the evening)' };
    if (lang === 'fr') {
      if (fr[tl]) return fr[tl];
      if (tl.startsWith('after')) return ` (départ après ${trip.time_from.replace(':00', 'h').replace(':', 'h')})`;
      if (tl.startsWith('before')) return ` (départ avant ${trip.time_to.replace(':00', 'h').replace(':', 'h')})`;
      return ` (départ entre ${trip.time_from} et ${trip.time_to})`;
    }
    if (en[tl]) return en[tl];
    return ` (departing ${tl})`;
  }

  function lookingForPost(trip) {
    const n = paxCount(trip);
    const fromFr = STATIONS[trip.from].fr; const toFr = STATIONS[trip.to].fr;
    const budgetFr = trip.max_price ? ` Budget : ${trip.currency === 'GBP' ? '£' + trip.max_price : trip.max_price + ' €'} max par personne.` : '';
    const budgetEn = trip.max_price ? ` Budget up to ${money(trip.max_price, trip.currency)} per person.` : '';
    const fr = `Bonjour ! Je cherche ${n} billet${n > 1 ? 's' : ''} Eurostar ${fromFr} → ${toFr} ${frDates(trip.dates)}${timePhrase(trip, 'fr')}.${budgetFr} Changement de nom possible si le tarif le permet. Merci d'avance !`;
    const en = `Hi! Looking for ${n} Eurostar ticket${n > 1 ? 's' : ''} ${trip.from} → ${trip.to} ${enDates(trip.dates)}${timePhrase(trip, 'en')}.${budgetEn} Happy to do the name change if the fare allows it. Thanks!`;
    return `${fr}\n\n${en}`;
  }

  /* ------------------------------------------------------------------ */
  /* "Keep watching" request handed to Claude (scheduled task + push)    */
  /* ------------------------------------------------------------------ */

  function watchRequest(trip, threshold) {
    const last = trip.dates[trip.dates.length - 1];
    const thr = threshold ? `at or below ${money(threshold, trip.currency)} per person` : 'at any price (every new ticket)';
    return [
      'Please set up a scheduled task that keeps watching for a Eurostar ticket and sends me a push notification when it finds one.',
      `Trip: ${STATIONS[trip.from].name} → ${STATIONS[trip.to].name}, ${trip.dates.map(d => fmtDayLong(d)).join(' or ')}, ${timeLabel(trip) || 'any time'}, ${paxLabel(trip)}, one way.`,
      `Alert me for a ticket ${thr}.`,
      `Run it every hour in the cloud with push notifications on, and turn it off after ${fmtDayLong(last)}.`,
      `Each run: fetch ${passeTonBilletUrl(trip)} (check the heading shows ${STATIONS[trip.from].fr} → ${STATIONS[trip.to].fr}) and open any listing on my dates to confirm it, then do at most 3 quick searches for new resale posts (Kelbillet, Reddit, public Facebook posts, Gumtree). Only report prices seen on a page it opened, only notify about tickets it has not reported before (keep that list in the task's own prompt), and never buy, sign in, post or contact sellers.`,
      `Live Eurostar prices for reference: ${trip.dates.map(d => eurostarUrl(trip, d)).join(' ')}`,
    ].join('\n');
  }

  /* ------------------------------------------------------------------ */
  /* Share text                                                          */
  /* ------------------------------------------------------------------ */

  function shareText(trip, ranked) {
    const lines = [`🚆 ${trip.label}`];
    const top = ranked.main.slice(0, 3);
    if (!top.length) lines.push('No confirmed ticket yet.');
    for (const o of top) {
      lines.push(`• ${money(o.price, o.currency)} · ${o.date ? fmtDay(o.date) : ''} ${o.depart || ''} · ${o.source}${o.kind === 'resale' ? ' (resale)' : ''}\n  ${o.url}`);
    }
    lines.push(`Live Eurostar prices: ${eurostarUrl(trip, trip.dates[0])}`);
    return lines.join('\n');
  }

  return {
    STATIONS, MODELS, TIME_WINDOWS, TRACKS,
    ymdInTZ, hmInTZ, addDays, weekday, fmtDay, fmtDayLong, quickDates, datesLabel, isYMD, isHM,
    paxCount, paxLabel, timeLabel, money, tripLabel, normalizeTrip, stripTrip,
    eurostarUrl, eurostarRegion, passeTonBilletUrl, snapUrl, snapPossible, facebookGroupSearchUrl, safeHttps, hostOf, watchRequest,
    buildPlanPrompt, buildTrackPrompt, buildSummaryPrompt, fallbackSummary, tripBrief,
    createSSEParser, createMessageAccumulator, mergeUsage, resendable, usageCost,
    extractJson, normUrl, normText, priceRegex, collectEvidence, verifyOption,
    sanitizeOption, sanitizeTrackOutput, mergeAndRank, fitToTrip, toEurPerPerson,
    lookingForPost, shareText,
  };
});

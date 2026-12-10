/* Last-Minute Eurostar Finder: UI + API orchestration. Needs core.js (window.ESF). */
(() => {
  'use strict';
  const C = window.ESF;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];

  /* ---------------- small helpers ---------------- */

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'href') { const u = C.safeHttps(v); if (u) { el.setAttribute('href', u); el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener'); } }
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const store = {
    get(k, d) { try { const v = localStorage.getItem('esf.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('esf.' + k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem('esf.' + k); } catch (e) { /* ignore */ } },
  };
  const sleep = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, { once: true });
  });
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const trunc = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const elapsed = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  class AppError extends Error {
    constructor(code, message, status) { super(message); this.code = code; this.status = status; }
  }
  function abortErr() { return new AppError('aborted', 'Search cancelled.'); }
  const isAbort = (e) => e && (e.code === 'aborted' || e.name === 'AbortError');

  /* ---------------- settings ---------------- */

  const DEFAULTS = { from: 'London', adults: 1, currency: 'EUR', region: 'auto', depth: 'high', researchModel: 'claude-opus-5-5', lightModel: 'claude-haiku-5-5' };
  const settings = Object.assign({}, DEFAULTS, store.get('settings', {}));
  const saveSettings = () => store.set('settings', settings);
  const getKey = () => store.get('key', '');

  /* ---------------- form state ---------------- */

  const form = { from: settings.from, when: 'next3', pick: null, time: 'any', adults: settings.adults || 1, currency: settings.currency || 'EUR' };

  function renderForm() {
    $('#cityFrom').textContent = form.from;
    $('#cityTo').textContent = form.from === 'London' ? 'Paris' : 'London';
    for (const b of $$('#whenChips [data-when]')) b.setAttribute('aria-pressed', String(b.dataset.when === form.when));
    for (const b of $$('#timeChips [data-time]')) b.setAttribute('aria-pressed', String(b.dataset.time === form.time));
    $('#pickLabel').textContent = form.when === 'pick' && form.pick ? C.fmtDay(form.pick) : 'Pick a date';
    $('#paxOut').textContent = `${form.adults} ${form.adults === 1 ? 'adult' : 'adults'}`;
    $('#curBtn').textContent = form.currency === 'GBP' ? '£' : '€';
    $('#pickDate').min = C.ymdInTZ(new Date(), 'Europe/London');
  }

  function parseBudget() {
    const v = parseFloat(String($('#budget').value || '').replace(',', '.').replace(/[^\d.]/g, ''));
    return isFinite(v) && v > 0 ? v : null;
  }

  function formTrip() {
    const dates = form.when === 'pick' && form.pick ? [form.pick] : C.quickDates(form.when === 'pick' ? 'next3' : form.when);
    const [tf, tt] = C.TIME_WINDOWS[form.time] || [null, null];
    return C.normalizeTrip({ from: form.from, dates, time_from: tf, time_to: tt, adults: form.adults, max_price: parseBudget(), currency: form.currency }, settings, new Date());
  }

  /* ---------------- Claude API ---------------- */

  const API_URL = 'https://api.anthropic.com/v1/messages';
  let apiVersion = '2026-10-21';
  const apiHeaders = (key) => ({
    'x-api-key': key,
    'anthropic-version': apiVersion,
    'anthropic-dangerous-direct-browser-access': 'true',
    'content-type': 'application/json',
  });

  function friendly(status, msg) {
    if (status === 401) return 'Your API key was rejected. Open Settings and paste a valid key.';
    if (/credit balance/i.test(msg)) return 'Your Claude API credit balance is too low. Add credits in the Claude Console (Billing), then try again.';
    if (/web search|web_search/i.test(msg) && /not enabled|disabled/i.test(msg)) return 'Web search is turned off for your Claude organization. An admin can turn it on in Console → Settings → Capabilities.';
    if (/web fetch|web_fetch/i.test(msg) && /not enabled|disabled/i.test(msg)) return 'Web fetch is turned off for your Claude organization. An admin can turn it on in Console → Settings → Capabilities.';
    if (status === 404 && /model/i.test(msg)) return `This key can't use that model (${msg}). Try another research model in Settings.`;
    return msg || `The API answered ${status}.`;
  }

  async function callClaude(o) {
    const key = getKey();
    if (!key) throw new AppError('no_key', 'Add your Claude API key first.');
    const body = { model: o.model, max_tokens: o.maxTokens || 4000, messages: o.messages };
    if (o.system) body.system = o.system;
    if (o.tools) body.tools = o.tools;
    if (o.effort) body.output_config = { effort: o.effort };
    if (o.thinking) body.thinking = o.thinking;
    if (o.cache) body.cache_control = { type: 'ephemeral' };
    if (o.stream) body.stream = true;
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(API_URL, { method: 'POST', headers: apiHeaders(key), body: JSON.stringify(body), signal: o.signal });
      } catch (e) {
        if (o.signal && o.signal.aborted) throw abortErr();
        if (attempt < 3) { await sleep(1500 * attempt, o.signal); continue; }
        throw new AppError('network', 'The connection dropped. Keep the app open while it searches, then try again.');
      }
      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        let msg = raw.slice(0, 300);
        try { msg = JSON.parse(raw).error.message || msg; } catch (e) { /* not JSON */ }
        if ([429, 500, 502, 503, 504, 529].includes(res.status) && attempt < 4) {
          const ra = Number(res.headers.get('retry-after'));
          await sleep(ra > 0 && ra < 40 ? ra * 1000 : 2500 * attempt * (res.status === 429 ? 2 : 1), o.signal);
          continue;
        }
        if (res.status === 400 && body.cache_control && /cache_control/i.test(msg)) { delete body.cache_control; continue; }
        if (res.status === 400 && body.thinking && /thinking/i.test(msg)) { delete body.thinking; continue; }
        if (res.status === 400 && body.output_config && /output_config|effort/i.test(msg)) { delete body.output_config; continue; }
        if (res.status === 400 && /anthropic-version|api version/i.test(msg) && apiVersion !== '2023-06-01') { apiVersion = '2023-06-01'; continue; }
        const code = res.status === 401 ? 'auth' : res.status === 403 ? 'forbidden' : res.status === 404 ? 'not_found' : 'api';
        throw new AppError(code, friendly(res.status, msg), res.status);
      }
      if (!o.stream) return await res.json();
      return await readStream(res, o.onActivity, o.signal);
    }
  }

  async function readStream(res, onActivity, signal) {
    const acc = C.createMessageAccumulator(onActivity);
    const parser = C.createSSEParser((name, data) => acc.handle(name, data));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        parser.push(dec.decode(value, { stream: true }));
      }
      parser.push(dec.decode());
      parser.flush();
    } catch (e) {
      if (signal && signal.aborted) throw abortErr();
      const err = new AppError(e.code || 'stream', e.message || 'The connection was interrupted.');
      err.retryable = true;
      throw err;
    }
    const msg = acc.result();
    if (!msg.stop_reason) { const err = new AppError('stream', 'The answer was cut off.'); err.retryable = true; throw err; }
    return msg;
  }

  /* One assistant turn with server tools; continues after pause_turn. */
  async function runToolTurn(o) {
    const contents = []; const usages = [];
    let assistantSoFar = []; let last = null;
    for (let i = 0; i < 6; i++) {
      const messages = assistantSoFar.length ? [...o.messages, { role: 'assistant', content: assistantSoFar }] : o.messages;
      last = await callClaude({ ...o, messages, stream: true });
      contents.push(last.content); usages.push(last.usage);
      if (last.stop_reason !== 'pause_turn') break;
      assistantSoFar = assistantSoFar.concat(C.resendable(last.content));
    }
    return { contents, usages, last };
  }

  const textOf = (msg) => (msg && msg.content ? msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n') : '');

  async function lightCall(run, system, user, maxTokens) {
    const msg = await callClaude({
      model: settings.lightModel, system, messages: [{ role: 'user', content: user }],
      maxTokens: maxTokens || 1000, effort: 'low', thinking: { type: 'disabled' }, signal: run.ctl.signal,
    });
    run.usage.push({ model: settings.lightModel, u: msg.usage });
    return msg;
  }

  /* ---------------- exchange rate (for sorting only) ---------------- */

  async function gbpToEur() {
    const today = C.ymdInTZ(new Date(), 'Europe/London');
    const cached = store.get('fx', null);
    if (cached && cached.d === today && cached.v > 0.8 && cached.v < 1.6) return cached.v;
    const urls = ['https://api.frankfurter.dev/v1/latest?base=GBP&symbols=EUR', 'https://api.frankfurter.app/latest?from=GBP&to=EUR'];
    for (const u of urls) {
      try {
        const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
        const r = await fetch(u, { signal: ctl.signal }); clearTimeout(t);
        const j = await r.json();
        const v = j && j.rates && j.rates.EUR;
        if (v > 0.8 && v < 1.6) { store.set('fx', { d: today, v }); return v; }
      } catch (e) { /* try next */ }
    }
    return (cached && cached.v) || 1.17;
  }

  /* ---------------- progress UI ---------------- */

  const P = {
    timer: null,
    show(label) {
      $('#progress').hidden = false;
      $('#pTrip').textContent = label;
      $('#pSteps').replaceChildren();
      $('#pLive').replaceChildren();
      const t0 = Date.now();
      clearInterval(this.timer);
      this.timer = setInterval(() => { $('#pTime').textContent = elapsed(Date.now() - t0); }, 500);
      $('#pTime').textContent = '0:00';
    },
    hide() { clearInterval(this.timer); $('#progress').hidden = true; },
    trip(trip) {
      $('#pTrip').textContent = trip.label;
      $('#pLive').replaceChildren(h('p', { class: 'small muted', style: 'margin:0 0 6px' }, 'While you wait, live official prices:'), liveStrip(trip));
    },
    row(id, title) {
      let el = $(`#pSteps [data-id="${id}"]`);
      if (!el) {
        el = h('div', { class: 'step', 'data-id': id }, h('span', { class: 'dot' }), h('div', { style: 'flex:1;min-width:0' }, h('b', { text: title }), h('div', { class: 'act', text: 'Waiting…' })), h('span', { class: 'cnt num' }));
        $('#pSteps').append(el);
      }
      return {
        set(o) {
          if (o.state) el.className = `step ${o.state}`;
          if (o.act !== undefined) $('.act', el).textContent = o.act;
          if (o.cnt !== undefined) $('.cnt', el).textContent = o.cnt;
        },
      };
    },
  };

  function activityOf(a) {
    const b = a.block || {};
    if (a.kind === 'stop' && b.type === 'server_tool_use') {
      if (b.name === 'web_search') return { act: `Searching “${trunc(b.input && b.input.query, 70)}”`, s: 1 };
      if (b.name === 'web_fetch') return { act: `Reading ${C.hostOf(b.input && b.input.url) || 'a page'}`, f: 1 };
    }
    if (a.kind === 'start' && b.type === 'web_fetch_tool_result' && b.content && b.content.type !== 'web_fetch_result') return { act: `Couldn't open that page (${(b.content && b.content.error_code) || 'error'})` };
    if (a.kind === 'start' && (b.type === 'thinking' || b.type === 'redacted_thinking')) return { act: 'Thinking…' };
    if (a.kind === 'start' && b.type === 'text') return { act: 'Taking notes…' };
    return null;
  }

  /* ---------------- research pipeline ---------------- */

  async function planTrip(run, text, base, prevTrip) {
    const row = P.row('plan', 'Understanding your request · Haiku');
    if (!text.trim()) { row.set({ state: 'done', act: 'Using your selections' }); return { trip: base }; }
    row.set({ state: 'run', act: `“${trunc(text, 80)}”` });
    const { system, user } = C.buildPlanPrompt(text, base, new Date(), prevTrip);
    const msg = await lightCall(run, system, user, 900);
    const j = C.extractJson(textOf(msg));
    if (!j) throw new AppError('plan', 'I could not understand that request. Try rephrasing, e.g. “Paris to London Friday evening”.');
    if (j.clarify) { row.set({ state: 'fail', act: 'Needs a detail' }); return { clarify: trunc(j.clarify, 200) }; }
    const trip = C.normalizeTrip(j, Object.assign({}, settings, { from: base.from, currency: base.currency }), new Date());
    row.set({ state: 'done', act: trip.label });
    return { trip };
  }

  async function runTrack(run, track, trip) {
    const row = P.row(track.id, `${track.title} · ${C.MODELS[settings.researchModel] ? C.MODELS[settings.researchModel].label : settings.researchModel}`);
    row.set({ state: 'run', act: 'Starting…', cnt: '' });
    const { system, user } = C.buildTrackPrompt(track.id, trip, new Date());
    const loc = C.STATIONS[trip.from];
    const tools = [
      { type: 'web_search_20250305', name: 'web_search', max_uses: track.searches, user_location: { type: 'approximate', city: trip.from, country: loc.country, timezone: loc.tz } },
      { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: track.fetches, max_content_tokens: 9000 },
    ];
    const n = { s: 0, f: 0 };
    const onActivity = (a) => {
      const x = activityOf(a);
      if (!x) return;
      if (x.s) n.s++;
      if (x.f) n.f++;
      row.set({ act: x.act, cnt: n.s || n.f ? `${n.s} 🔎 ${n.f} 📄` : '' });
    };
    let out = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        out = await runToolTurn({ model: settings.researchModel, system, messages: [{ role: 'user', content: user }], tools, maxTokens: 32000, effort: settings.depth, cache: true, signal: run.ctl.signal, onActivity });
        break;
      } catch (e) {
        if (isAbort(e) || !e.retryable || attempt === 2) { row.set({ state: 'fail', act: trunc(e.message, 90) }); throw e; }
        row.set({ act: 'Connection hiccup, retrying…' });
      }
    }
    for (const u of out.usages) run.usage.push({ model: settings.researchModel, u });
    const text = out.contents.flat().filter(b => b.type === 'text').map(b => b.text).join('\n');
    let parsed = C.extractJson(text);
    if (!parsed && text.trim()) {
      row.set({ act: 'Tidying the notes…' });
      try {
        const fix = await lightCall(run, 'Return the final JSON object contained in or described by this research note. Keep only data that is in the text. Reply with JSON only.', text.slice(-14000), 4000);
        parsed = C.extractJson(textOf(fix));
      } catch (e) { if (isAbort(e)) throw e; }
    }
    const output = C.sanitizeTrackOutput(parsed);
    const evidence = C.collectEvidence(out.contents);
    const found = output.options.length;
    row.set({ state: 'done', act: `${found ? `${found} price${found === 1 ? '' : 's'} reported` : 'Nothing matching'} · ${evidence.docs.length} page${evidence.docs.length === 1 ? '' : 's'} read`, cnt: `${evidence.searches} 🔎 ${evidence.fetches} 📄` });
    return { id: track.id, title: track.title, output, evidence };
  }

  async function summarize(run, trip, ranked) {
    const row = P.row('sum', 'Summary · Haiku');
    row.set({ state: 'run', act: 'Writing the summary…' });
    try {
      const { system, user } = C.buildSummaryPrompt(trip, ranked, ranked.checked, ranked.stats);
      const msg = await lightCall(run, system, user, 400);
      const j = C.extractJson(textOf(msg));
      if (j && typeof j.headline === 'string' && j.headline.trim()) {
        row.set({ state: 'done', act: 'Done' });
        return { headline: trunc(j.headline.trim(), 220), best_reason: trunc((j.best_reason || '').trim(), 180) };
      }
    } catch (e) { if (isAbort(e)) throw e; }
    row.set({ state: 'done', act: 'Done' });
    return C.fallbackSummary(trip, ranked);
  }

  let current = null; // the search shown
  let running = null; // the search in progress
  let lastRequest = null;
  let wakeLock = null;

  async function startSearch(req) {
    if (!getKey()) { showOnboarding(true); $('#obKey').focus(); toast('Add your API key first'); return; }
    if (running) running.ctl.abort();
    lastRequest = req;
    const run = { id: uid(), ctl: new AbortController(), t0: Date.now(), usage: [] };
    running = run;
    $('#errorBox').hidden = true;
    $('#results').hidden = true;
    $('#followup').hidden = true;
    $('#btnGo').disabled = true;
    P.show(req.followUp ? 'Updating your search' : 'Reading your request');
    $('#progress').scrollIntoView({ behavior: 'smooth', block: 'start' });
    try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { wakeLock = null; }

    try {
      const base = req.trip ? C.normalizeTrip(req.trip, settings, new Date()) : (req.followUp && current ? current.trip : formTrip());
      const planned = await planTrip(run, req.trip ? '' : (req.text || ''), base, req.followUp && current ? current.trip : null);
      if (planned.clarify) { P.hide(); showError('One detail needed', planned.clarify, false); return; }
      const trip = planned.trip;
      P.trip(trip);
      const fx = gbpToEur();
      const results = await Promise.all(C.TRACKS.map(t => runTrack(run, t, trip).catch(e => ({ id: t.id, title: t.title, error: e }))));
      if (run.ctl.signal.aborted) throw abortErr();
      const ok = results.filter(r => !r.error);
      const failed = results.filter(r => r.error);
      if (!ok.length) throw failed[0].error;
      const ranked = C.mergeAndRank(ok, trip, await fx);
      const summary = await summarize(run, trip, ranked);
      const entry = {
        id: run.id, ts: Date.now(), query: req.text || '', trip, ranked: slim(ranked), summary,
        failed: failed.map(f => ({ title: f.title, message: trunc(f.error.message, 140) })),
        cost: run.usage.reduce((s, x) => s + C.usageCost(x.model, x.u), 0),
        ms: Date.now() - run.t0, models: { research: settings.researchModel, light: settings.lightModel, depth: settings.depth },
        pages: ok.reduce((s, r) => s + r.evidence.docs.length, 0), searches: ok.reduce((s, r) => s + r.evidence.searches, 0),
      };
      saveHistory(entry);
      current = entry;
      P.hide();
      renderResults(entry);
      if (req.followUp) $('#fuText').value = '';
    } catch (e) {
      P.hide();
      if (isAbort(e)) { if (running === run) toast('Search cancelled'); }
      else showError(e.code === 'auth' ? 'API key rejected' : 'The search stopped', e.message || String(e), true, e.code);
    } finally {
      if (running === run) running = null;
      $('#btnGo').disabled = false;
      try { if (wakeLock) await wakeLock.release(); } catch (e) { /* ignore */ }
      wakeLock = null;
    }
  }

  function slim(r) {
    const keep = (o) => { const c = Object.assign({}, o); delete c.track; return c; };
    return {
      best: r.best ? keep(r.best) : null, main: r.main.map(keep), other: r.other.map(keep), indicative: r.indicative.map(keep),
      leads: r.leads.map(keep), dropped: r.dropped, checked: r.checked, groups: r.groups, stats: r.stats,
    };
  }

  function showError(title, msg, canRetry, code) {
    $('#errTitle').textContent = title;
    $('#errMsg').textContent = msg;
    $('#errRetry').hidden = !canRetry;
    $('#errSettings').hidden = !(code === 'auth' || code === 'not_found' || code === 'forbidden' || code === 'no_key');
    $('#errorBox').hidden = false;
    $('#errorBox').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ---------------- results UI ---------------- */

  function liveStrip(trip) {
    return h('div', { class: 'live' }, trip.dates.map(d => h('a', { href: C.eurostarUrl(trip, d, settings.region) },
      h('small', { text: 'Live Eurostar prices ↗' }), h('b', { text: C.fmtDay(d) }))));
  }

  const KIND = { official: 'Official', reseller: 'Reseller', resale: 'Resale' };
  const FIT = { nearby: 'Day before/after', outside_time: 'Outside your times', other_class: 'Other class', no_date: 'Date not shown', other_date: 'Other date' };

  function bookLink(o, trip) {
    if (o.kind === 'official' && /eurostar/i.test(o.source + ' ' + o.url) && o.date && !/snap\./i.test(o.url)) return { url: C.eurostarUrl(trip, o.date, settings.region), label: 'Book on Eurostar' };
    if (o.kind === 'resale') return { url: o.url, label: `View listing on ${trunc(o.source, 18)}` };
    return { url: o.url, label: `Book on ${trunc(o.source, 22)}` };
  }

  function ticket(o, trip, opts) {
    opts = opts || {};
    const pax = C.paxCount(trip);
    const sub = o.price_basis === 'total' ? (pax > 1 ? `total · ${C.money(o.price / pax, o.currency)} pp` : 'total') : (pax > 1 ? 'per person' : '');
    const approx = o.currency !== 'EUR' && o.eurPP ? `≈ ${C.money(o.eurPP, 'EUR')}` : '';
    const tags = [];
    if (opts.best) tags.push(h('span', { class: 'tag best', text: 'Best pick' }));
    tags.push(h('span', { class: 'tag', text: KIND[o.kind] || 'Seller' }));
    if (o.verify === 'verified' || o.verify === 'on_page') tags.push(h('span', { class: 'tag ok', text: '✓ Price on source page' }));
    if (o.verify === 'lead') tags.push(h('span', { class: 'tag warn', text: 'Unconfirmed' }));
    if (FIT[o.fit]) tags.push(h('span', { class: 'tag warn', text: FIT[o.fit] }));
    if (o.overBudget) tags.push(h('span', { class: 'tag warn', text: 'Over budget' }));
    if (o.fewSeats) tags.push(h('span', { class: 'tag warn', text: `Only ${o.seats} seat${o.seats === 1 ? '' : 's'}` }));
    const when = [o.date ? C.fmtDay(o.date) : (o.indicative ? 'Any date (“from” price)' : 'Date not shown'),
      o.depart ? `${o.depart}${o.arrive ? ` → ${o.arrive}` : ''}` : null].filter(Boolean).join(' · ');
    const srcLine = [o.source, o.travel_class, o.seats ? `${o.seats} seat${o.seats === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ');
    const cond = [o.conditions, o.kind === 'resale' ? `Name change: ${o.name_change === 'yes' ? 'allowed' : o.name_change === 'no' ? 'not allowed' : 'unknown'}` : null].filter(Boolean).join(' · ');
    const link = o.indicative && o.kind === 'official' ? { url: C.eurostarUrl(trip, trip.dates[0], settings.region), label: 'Check live price' } : bookLink(o, trip);
    const checkedAt = o.retrieved_at ? new Date(o.retrieved_at) : null;
    return h('article', { class: `card ticket${opts.best ? ' best' : ''}` },
      h('div', { class: 'stub' },
        h('span', { class: 'p num', text: C.money(o.price, o.currency) }),
        sub || approx ? h('span', { class: 'pp num', text: [sub, approx].filter(Boolean).join(' · ') }) : null,
        h('span', { class: 'when num', text: when })),
      h('div', { class: 'tbody' },
        h('div', { class: 'tags' }, tags),
        h('div', { class: 'src', text: srcLine }),
        cond ? h('p', { class: 'cond', text: cond }) : null,
        opts.reason ? h('p', { class: 'reason', text: opts.reason }) : null,
        o.kind === 'resale' ? h('p', { class: 'cond warn', text: 'Resale: pay through the platform only, and check the ticket can go in your name.' }) : null,
        h('div', { class: 'tact' }, h('a', { class: `btn ${opts.best ? 'primary' : ''}`, href: link.url }, `${link.label} ↗`)),
        h('details', { class: 'more' }, h('summary', { text: 'How this price was checked' }),
          o.evidence ? h('div', { class: 'quote', text: `“${o.evidence}”` }) : null,
          h('div', { text: `${o.verifyNote || ''}${checkedAt && !isNaN(checkedAt) ? ` · page read ${checkedAt.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}` }),
          h('a', { href: o.url, class: 'small' }, `Source: ${C.hostOf(o.url)} ↗`))));
  }

  function officialCard(trip) {
    const rows = trip.dates.map(d => h('a', { class: 'btn offbtn', href: C.eurostarUrl(trip, d, settings.region) },
      h('span', {}, h('b', { text: C.fmtDay(d) }), h('small', { text: `Every train · Standard, Plus, Premier · ${C.paxLabel(trip)}` })),
      h('span', { class: 'go', text: 'Live prices ↗' })));
    const snap = C.snapPossible(trip) ? h('a', { class: 'btn offbtn', href: C.snapUrl(trip) },
      h('span', {}, h('b', { text: 'Eurostar Snap' }), h('small', { text: 'Up to 50% off if you let Eurostar pick the train. Book at least 48 h ahead.' })),
      h('span', { class: 'go', text: 'Open ↗' })) : null;
    return h('section', { class: 'card official' },
      h('h3', { text: 'Official Eurostar trains' }),
      h('p', { class: 'small muted', text: 'Around 15 trains a day. Eurostar shows its prices only on its own website, so they open there with your trip already filled in.' }),
      h('div', { class: 'offlist' }, rows, snap));
  }

  function watchCard(trip, ranked, prominent) {
    const suggested = trip.max_price || (ranked.best ? Math.max(10, Math.floor((ranked.best.currency === trip.currency ? ranked.best.price : ranked.best.eurPP) * 0.9)) : null);
    const input = h('input', { class: 'input', inputmode: 'decimal', placeholder: 'Any price', 'aria-label': 'Alert me at or below this price per person', autocomplete: 'off' });
    if (suggested) input.value = String(Math.round(suggested));
    const link = h('a', { class: 'btn primary block', href: 'https://claude.ai/new' }, 'Set it up in Claude ↗');
    const text = () => { const v = parseFloat(String(input.value).replace(',', '.')); return C.watchRequest(trip, isFinite(v) && v > 0 ? v : null); };
    const refresh = () => link.setAttribute('href', `https://claude.ai/new?q=${encodeURIComponent(text())}`);
    input.addEventListener('input', refresh);
    link.addEventListener('click', () => { refresh(); try { navigator.clipboard.writeText(text()).catch(() => {}); } catch (e) { /* ignore */ } });
    refresh();
    return h('section', { class: 'card community' },
      prominent ? h('h3', { text: 'Keep watching and notify me' }) : null,
      h('p', { text: 'Claude checks every hour in the cloud, even with your phone off, and sends you a push notification when a ticket at or below your price appears. It stops after your travel date.' }),
      h('div', { class: 'lbl', style: 'margin-top:0' }, h('label', { text: `Alert me at or below (${trip.currency === 'GBP' ? '£' : '€'} per person)` })),
      input,
      h('div', { style: 'margin-top:10px' }, link),
      h('p', { class: 'small', style: 'margin:10px 0 0', text: 'Opens Claude with the request already written: just send it. If the message box is empty, paste: the request is on your clipboard.' }));
  }

  function fold(title, count, kids, open) {
    const d = h('details', { class: 'fold' }, h('summary', {}, title, count != null ? h('span', { class: 'muted n', text: `(${count})` }) : null), h('div', {}, kids));
    if (open) d.open = true;
    return d;
  }

  function communityCard(trip, groups, prominent) {
    const ta = h('textarea', { class: 'input', 'aria-label': 'Looking-for-a-ticket post' });
    ta.value = C.lookingForPost(trip);
    const copy = () => {
      try { navigator.clipboard.writeText(ta.value).then(() => toast('Post copied. Paste it in the group.'), () => toast('Copy failed: select the text and copy it')); } catch (e) { toast('Select the text and copy it'); }
    };
    const btns = groups.map(g => h('a', { class: 'btn', href: g.url, onclick: copy }, h('span', {}, h('b', { text: `Copy post & open ${trunc(g.name, 60)} ↗` }), g.note ? h('span', { class: 'small muted', style: 'display:block', text: g.note }) : null)));
    btns.push(h('a', { class: 'btn', href: C.facebookGroupSearchUrl(trip), onclick: copy }, groups.length ? 'Copy post & search other groups ↗' : 'Copy post & find Eurostar groups on Facebook ↗'));
    btns.push(h('a', { class: 'btn', href: C.passeTonBilletUrl(trip) }, 'Set an alert on PasseTonBillet ↗'));
    const card = h('section', { class: 'card community' },
      prominent ? h('h3', { text: 'Nothing good yet? Ask the community' }) : null,
      h('p', { text: 'A ready-to-post “looking for a ticket” message in French and English. Edit it if you like, then post it once, in one group.' }),
      ta,
      h('div', { class: 'gbtns' }, btns),
      h('p', { class: 'small', style: 'margin:10px 0 0', text: 'Safety: never pay by bank transfer or PayPal "friends". Check that the fare allows a name change before paying.' }));
    return card;
  }

  function renderResults(entry) {
    const { trip, ranked, summary } = entry;
    const root = $('#results');
    root.replaceChildren();
    root.hidden = false;
    $('#followup').hidden = false;
    const hasBest = !!ranked.best;

    root.append(h('section', { class: 'card summary' },
      h('p', { class: 'trip', text: trip.label }),
      h('h2', { text: summary.headline }),
      entry.demo ? h('p', { class: 'small warn', style: 'margin:8px 0 0', text: 'Example layout with sample data, not a live search.' }) : null));

    root.append(officialCard(trip));

    if (hasBest) {
      root.append(h('div', { class: 'sec' }, 'Best resale ticket or deal found'));
      root.append(ticket(ranked.best, trip, { best: true, reason: summary.best_reason }));
    } else {
      root.append(h('section', { class: 'card empty' }, h('b', { text: 'No resale ticket or deal matched this exact request' }),
        h('span', { class: 'muted', text: ranked.other.length ? 'Close options are below: other times or the day before/after. Official trains are in the card above.' : 'Official trains are in the card above. You can also keep watching, or post a message, below.' })));
    }
    const rest = ranked.main.filter(o => !hasBest || !sameOpt(o, ranked.best));
    if (rest.length) {
      root.append(h('div', { class: 'sec' }, 'Other confirmed options', h('span', { class: 'n', text: `(${rest.length})` })));
      for (const o of rest.slice(0, 8)) root.append(ticket(o, trip));
    }
    if (ranked.other.length) root.append(fold('Close alternatives: other times, nearby days, over budget', ranked.other.length, ranked.other.slice(0, 10).map(o => ticket(o, trip)), !hasBest));
    if (ranked.indicative.length) root.append(fold('“From” prices (not tied to a train)', ranked.indicative.length, ranked.indicative.slice(0, 6).map(o => ticket(o, trip))));
    if (ranked.leads.length) root.append(fold('Unconfirmed leads (worth a look)', ranked.leads.length, [h('p', { class: 'small muted', style: 'margin:0 0 8px', text: 'Found in search results, but the page wasn’t opened, so the price isn’t confirmed.' }), ranked.leads.slice(0, 6).map(o => ticket(o, trip))]));

    const cheapOk = hasBest && (!trip.max_price || !ranked.best.overBudget);
    const watch = watchCard(trip, ranked, !cheapOk);
    root.append(cheapOk ? fold('Keep watching and notify me', null, watch) : watch);
    const comm = communityCard(trip, ranked.groups || [], !cheapOk);
    root.append(cheapOk ? fold('Ask the community (Facebook groups)', null, comm) : comm);

    const srcItems = (ranked.checked || []).map(c => h('li', {}, h('span', { text: c.source }), h('span', { text: `${({ found: 'found prices', no_prices: 'no prices visible', blocked: 'blocked / login', nothing_matching: 'nothing matching' })[c.status] || c.status}${c.note ? ` · ${c.note}` : ''}` })));
    const notes = [];
    if (ranked.dropped && ranked.dropped.length) notes.push(h('p', { class: 'small muted', text: `${ranked.dropped.length} reported price${ranked.dropped.length === 1 ? ' was' : 's were'} left out because ${ranked.dropped.length === 1 ? 'it' : 'they'} couldn't be found on the source page.` }));
    for (const f of entry.failed || []) notes.push(h('p', { class: 'small warn', text: `${f.title} researcher stopped early: ${f.message}` }));
    root.append(fold('Sources checked', srcItems.length, [h('ul', { class: 'srcs' }, srcItems), notes]));

    const when = new Date(entry.ts);
    root.append(h('p', { class: 'meta num', text: `Searched ${when.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · ${elapsed(entry.ms || 0)} · ${entry.pages || 0} pages read · ≈ $${(entry.cost || 0).toFixed(2)}` }));
    root.append(h('div', { class: 'rowbtns' },
      h('button', { class: 'btn', onclick: () => share(entry) }, 'Share'),
      h('button', { class: 'btn', onclick: () => startSearch({ text: '', followUp: false, trip: entry.trip }) }, 'Search again'),
      h('button', { class: 'btn', onclick: newSearch }, 'New search')));
    root.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const sameOpt = (a, b) => a && b && a.url === b.url && a.price === b.price && a.date === b.date && a.depart === b.depart;

  async function share(entry) {
    const text = C.shareText(entry.trip, entry.ranked);
    try {
      if (navigator.share) { await navigator.share({ title: 'Eurostar tickets', text }); return; }
    } catch (e) { if (e && e.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(text); toast('Copied: paste it in WhatsApp or anywhere'); } catch (e) { toast('Could not copy'); }
  }

  function newSearch() {
    $('#results').hidden = true; $('#followup').hidden = true; $('#errorBox').hidden = true;
    current = null;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------------- history ---------------- */

  function saveHistory(entry) {
    const list = store.get('history', []).filter(e => e.id !== entry.id);
    list.unshift(entry);
    while (list.length > 25 || !store.set('history', list)) { list.pop(); if (!list.length) break; }
  }
  function openHistory() {
    const list = store.get('history', []);
    const ul = $('#histList');
    ul.replaceChildren();
    if (!list.length) ul.append(h('li', { class: 'muted', style: 'padding:12px 2px', text: 'No searches yet.' }));
    for (const e of list) {
      const best = e.ranked && e.ranked.best;
      ul.append(h('li', {}, h('button', { onclick: () => { closeSheets(); current = e; renderResults(e); } },
        h('span', { style: 'min-width:0' }, h('b', { style: 'display:block;font-size:15px', text: e.trip.label }),
          h('span', { class: 'small muted', text: new Date(e.ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })),
        h('span', { class: 'hp num', text: best ? C.money(best.price, best.currency) : '—' }))));
    }
    openSheet('#historySheet');
  }

  /* ---------------- sheets: settings, onboarding ---------------- */

  let lastFocus = null;
  function openSheet(sel) { lastFocus = document.activeElement; $(sel).hidden = false; const f = $(`${sel} [data-close]`); if (f) f.focus(); }
  function closeSheets() { for (const s of $$('.sheet')) s.hidden = true; if (lastFocus && lastFocus.focus) lastFocus.focus(); }

  function renderSettings() {
    for (const seg of $$('#settingsSheet .seg')) {
      const k = seg.dataset.setting;
      for (const b of $$('button', seg)) b.setAttribute('aria-pressed', String(settings[k] === b.dataset.v));
    }
    $('#setKey').value = getKey();
  }

  async function testKey(key) {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } });
    if (res.status === 401) return { ok: false, msg: 'This key was rejected. Check that you copied all of it.' };
    if (!res.ok) return { ok: false, msg: `The API answered ${res.status}. The key is saved, try a search.` , soft: true };
    const j = await res.json();
    const ids = new Set((j.data || []).map(m => m.id));
    const missing = [settings.researchModel, settings.lightModel].filter(m => !ids.has(m));
    return { ok: true, msg: missing.length ? `Key works, but ${missing.join(', ')} isn't listed for it. Pick another research model if searches fail.` : 'Key works ✓ Opus 5.5 and Haiku 5.5 are available.' };
  }

  async function saveKey(raw, msgEl) {
    const key = String(raw || '').trim();
    if (!/^sk-ant-/.test(key)) { msgEl.textContent = 'That doesn’t look like a Claude API key (it starts with sk-ant-).'; msgEl.className = 'small err'; return false; }
    msgEl.textContent = 'Checking…'; msgEl.className = 'small muted';
    let r;
    try { r = await testKey(key); } catch (e) { r = { ok: false, soft: true, msg: 'Couldn’t reach the API to test the key. It’s saved; try a search.' }; }
    if (!r.ok && !r.soft) { msgEl.textContent = r.msg; msgEl.className = 'small err'; return false; }
    store.set('key', key);
    msgEl.textContent = r.msg; msgEl.className = `small ${r.ok ? 'ok' : 'warn'}`;
    showOnboarding(false);
    return true;
  }

  function showOnboarding(on) { $('#onboard').hidden = !on; }

  /* ---------------- install tip ---------------- */

  function installTip() {
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (standalone || store.get('tipDismissed', false)) return;
    const ua = navigator.userAgent;
    const iOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const android = /Android/.test(ua);
    const macSafari = /Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua) && !iOS;
    const chrome = /Chrome|Chromium|Edg/.test(ua) && !android;
    let msg = '';
    if (iOS) msg = 'Install on your iPhone: tap Share, then “Add to Home Screen”.';
    else if (android) msg = 'Install: tap ⋮ then “Add to Home screen”.';
    else if (macSafari) msg = 'Install on your Mac: in Safari choose File → Add to Dock.';
    else if (chrome) msg = 'Install on your computer: click the install icon in the address bar (or ⋮ → Cast, save and share → Install).';
    if (!msg) return;
    $('#installTipText').textContent = msg;
    $('#installTip').hidden = false;
  }

  /* ---------------- example (for layout checks: #demo) ---------------- */

  function demoEntry() {
    const now = new Date();
    const trip = C.normalizeTrip({ from: 'Paris', dates: C.quickDates('weekend', now), adults: 1, currency: 'EUR' }, settings, now);
    const d0 = trip.dates[0]; const d1 = trip.dates[1] || C.addDays(d0, 1);
    const mk = (o) => Object.assign({ verify: 'verified', verifyNote: 'price confirmed on the page', fit: 'match', price_basis: 'per_person', from: 'Paris', to: 'London', name_change: 'unknown', retrieved_at: now.toISOString() }, o);
    const best = mk({ kind: 'resale', source: 'PasseTonBillet', url: 'https://www.passetonbillet.fr/en/ticket/example1', price: 70, currency: 'EUR', eurPP: 70, date: d0, depart: '14:10', arrive: '15:30', travel_class: 'Standard', conditions: 'Transferred through the platform', evidence: '14:10 Paris 15:30 Londres 70 € Eurostar · Standard' });
    const main = [best, mk({ kind: 'resale', source: 'PasseTonBillet', url: 'https://www.passetonbillet.fr/en/ticket/example2', price: 72, currency: 'EUR', eurPP: 72, date: d1, depart: '21:02', arrive: '22:30', travel_class: 'Standard', conditions: 'Adult fare', evidence: '21:02 Paris 22:30 Londres 72 €' }),
      mk({ kind: 'official', source: 'Eurostar', url: 'https://www.eurostar.com/uk-en', price: 135.5, currency: 'GBP', eurPP: 158, date: d1, depart: '13:09', arrive: '14:30', travel_class: 'Standard', conditions: 'Exchangeable', evidence: '£135.50' })];
    return {
      id: 'demo', demo: true, ts: now.getTime(), query: '', trip,
      ranked: { best, main, other: [], indicative: [], leads: [], dropped: [{ reason: 'not on page' }], checked: [{ source: 'PasseTonBillet', status: 'found', note: '2 listings this weekend' }, { source: 'Eurostar Snap', status: 'no_prices', note: 'needs JavaScript' }], groups: [], stats: { withinBudget: 3, total: 3 } },
      summary: { headline: 'Two resale tickets at €70 and €72 this weekend; the cheapest official fare is £135.50 on Sunday.', best_reason: 'Cheapest confirmed ticket, sold through a platform that transfers it safely.' },
      failed: [], cost: 0, ms: 0, pages: 0,
    };
  }

  /* ---------------- wire up ---------------- */

  function init() {
    renderForm();
    showOnboarding(!getKey());
    installTip();

    $('#btnSwap').addEventListener('click', (e) => {
      form.from = form.from === 'London' ? 'Paris' : 'London';
      e.currentTarget.classList.toggle('spin');
      renderForm();
    });
    for (const b of $$('#whenChips button[data-when]')) b.addEventListener('click', () => { form.when = b.dataset.when; renderForm(); });
    $('#pickDate').addEventListener('change', (e) => { if (C.isYMD(e.target.value)) { form.when = 'pick'; form.pick = e.target.value; renderForm(); } });
    for (const b of $$('#timeChips button[data-time]')) b.addEventListener('click', () => { form.time = b.dataset.time; renderForm(); });
    $('#paxMinus').addEventListener('click', () => { form.adults = Math.max(1, form.adults - 1); renderForm(); });
    $('#paxPlus').addEventListener('click', () => { form.adults = Math.min(9, form.adults + 1); renderForm(); });
    $('#curBtn').addEventListener('click', () => { form.currency = form.currency === 'EUR' ? 'GBP' : 'EUR'; renderForm(); });
    const extra = $('#extra');
    extra.addEventListener('input', () => { extra.style.height = 'auto'; extra.style.height = Math.min(160, extra.scrollHeight + 2) + 'px'; });
    extra.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#btnGo').click(); } });
    $('#btnGo').addEventListener('click', () => startSearch({ text: extra.value.trim(), followUp: false }));
    $('#btnCancel').addEventListener('click', () => { if (running) running.ctl.abort(); });
    $('#fuForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const t = $('#fuText').value.trim();
      if (!t || !current) return;
      startSearch({ text: t, followUp: true });
    });
    $('#errRetry').addEventListener('click', () => { if (lastRequest) startSearch(lastRequest); });
    $('#errSettings').addEventListener('click', () => { renderSettings(); openSheet('#settingsSheet'); });

    $('#btnSettings').addEventListener('click', () => { renderSettings(); openSheet('#settingsSheet'); });
    $('#btnHistory').addEventListener('click', openHistory);
    for (const s of $$('.sheet')) {
      s.addEventListener('click', (e) => { if (e.target === s || e.target.closest('[data-close]')) closeSheets(); });
    }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });
    for (const seg of $$('#settingsSheet .seg')) {
      seg.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        settings[seg.dataset.setting] = b.dataset.v;
        if (seg.dataset.setting === 'from') { form.from = b.dataset.v; renderForm(); }
        saveSettings(); renderSettings();
      });
    }
    $('#setKeyShow').addEventListener('click', (e) => { const i = $('#setKey'); i.type = i.type === 'password' ? 'text' : 'password'; e.currentTarget.textContent = i.type === 'password' ? 'Show' : 'Hide'; });
    $('#setKeySave').addEventListener('click', () => saveKey($('#setKey').value, $('#setKeyMsg')));
    $('#setKeyRemove').addEventListener('click', () => { store.del('key'); $('#setKey').value = ''; $('#setKeyMsg').textContent = 'Key removed from this device.'; showOnboarding(true); });
    $('#setClearHist').addEventListener('click', () => { store.del('history'); toast('History cleared'); });
    $('#obSave').addEventListener('click', () => saveKey($('#obKey').value, $('#obMsg')).then(ok => { if (ok) { $('#obKey').value = ''; toast('Key saved. You’re ready.'); } }));
    $('#obKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#obSave').click(); });
    $('#installTipClose').addEventListener('click', () => { $('#installTip').hidden = true; store.set('tipDismissed', true); });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && running && navigator.wakeLock && !wakeLock) {
        navigator.wakeLock.request('screen').then(w => { wakeLock = w; }, () => {});
      }
    });

    if (location.hash === '#demo') renderResults(demoEntry());
  }

  // Remember the travellers count between visits.
  window.addEventListener('pagehide', () => { settings.adults = form.adults; settings.currency = form.currency; saveSettings(); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

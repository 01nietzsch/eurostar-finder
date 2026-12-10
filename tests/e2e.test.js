/* End-to-end UI test with a fake Claude API. Run: node tests/e2e.test.js */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const core = fs.readFileSync(path.join(root, 'core.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
html = html.replace(/<script src="core.js[^"]*"><\/script>/, () => `<script>${core}</script>`).replace(/<script src="app.js[^"]*"><\/script>/, () => `<script>${app}</script>`);

const sse = (events) => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
function streamResponse(text) {
  const enc = new TextEncoder();
  const chunks = []; for (let i = 0; i < text.length; i += 97) chunks.push(text.slice(i, i + 97));
  const body = new ReadableStream({ async pull(ctl) { const c = chunks.shift(); if (c === undefined) { ctl.close(); return; } await new Promise(r => setTimeout(r, 1)); ctl.enqueue(enc.encode(c)); } });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'content-type': 'application/json' } });

function turn(blocks, stop, usage) {
  const ev = [{ type: 'message_start', message: { id: 'm', model: 'claude-opus-5-5', usage: { input_tokens: 20000, cache_read_input_tokens: 5000 } } }];
  blocks.forEach((b, i) => {
    if (b.type === 'text') {
      ev.push({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
      ev.push({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } });
    } else if (b.type === 'server_tool_use') {
      ev.push({ type: 'content_block_start', index: i, content_block: { type: 'server_tool_use', id: b.id, name: b.name, input: {} } });
      ev.push({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    } else {
      ev.push({ type: 'content_block_start', index: i, content_block: b });
    }
    ev.push({ type: 'content_block_stop', index: i });
  });
  ev.push({ type: 'message_delta', delta: { stop_reason: stop || 'end_turn' }, usage: Object.assign({ output_tokens: 1500, server_tool_use: { web_search_requests: 2, web_fetch_requests: 2 } }, usage || {}) });
  ev.push({ type: 'message_stop' });
  return sse(ev);
}
const fetchRes = (id, url, text) => [
  { type: 'server_tool_use', id, name: 'web_fetch', input: { url } },
  { type: 'web_fetch_tool_result', tool_use_id: id, content: { type: 'web_fetch_result', url, retrieved_at: '2026-12-10T17:00:00Z', content: { type: 'document', title: 't', source: { type: 'text', media_type: 'text/plain', data: text } } } },
];
const searchRes = (id, q, urls) => [
  { type: 'server_tool_use', id, name: 'web_search', input: { query: q } },
  { type: 'web_search_tool_result', tool_use_id: id, content: urls.map(u => ({ type: 'web_search_result', url: u, title: 'r', encrypted_content: 'enc', page_age: null })) },
];
const jsonBlock = (o) => ({ type: 'text', text: 'Findings below.\n```json\n' + JSON.stringify(o) + '\n```' });

const calls = [];
let officialPaused = false;
let scenario = 'normal';

async function fakeFetch(url, init) {
  url = String(url);
  if (url.includes('frankfurter')) return json({ rates: { EUR: 1.2 } });
  if (url.includes('/v1/models')) return json({ data: [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }, { id: 'claude-sonnet-5-5' }] });
  if (!url.endsWith('/v1/messages')) throw new TypeError('unexpected url ' + url);
  const body = JSON.parse(init.body);
  const h = init.headers;
  assert.equal(h['anthropic-dangerous-direct-browser-access'], 'true');
  assert.ok(h['x-api-key'].startsWith('sk-ant-'));
  calls.push(body);
  const user = body.messages[0].content;
  if (body.model === 'claude-haiku-5-5') {
    assert.equal(body.stream, undefined);
    if (/search parameters/.test(body.system)) {
      if (scenario === 'clarify') return json({ content: [{ type: 'text', text: '{"clarify":"Which city are you leaving from?"}' }], usage: { input_tokens: 500, output_tokens: 30 } });
      return json({ content: [{ type: 'text', text: '{"from":"Paris","to":"London","dates":["2026-12-12","2026-12-13"],"time_from":null,"time_to":null,"adults":1,"youths":0,"seniors":0,"children":0,"max_price":100,"currency":"EUR","travel_class":"any","notes":"","clarify":null}' }], usage: { input_tokens: 600, output_tokens: 80 } });
    }
    if (/summary/.test(body.system)) return json({ content: [{ type: 'text', text: '{"headline":"Resale ticket at €70 on Saturday 14:10; official fares start higher.","best_reason":"Cheapest confirmed and sold through a secure platform."}' }], usage: { input_tokens: 900, output_tokens: 60 } });
    if (/Return the final JSON/.test(body.system)) return json({ content: [{ type: 'text', text: '{"options":[],"checked":[{"source":"Trainline","status":"no_prices","note":"JS"}],"groups":[]}' }], usage: { input_tokens: 900, output_tokens: 60 } });
    throw new Error('unknown haiku call');
  }
  // research tracks (Opus, streaming, server tools)
  assert.equal(body.stream, true);
  assert.equal(body.output_config.effort, 'high');
  assert.deepEqual(body.tools.map(t => t.type), ['web_search_20250305', 'web_fetch_20250910']);
  if (/YOUR ASSIGNMENT: official/.test(user)) {
    if (scenario === 'normal' && !officialPaused) {
      officialPaused = true;
      return streamResponse(turn([...searchRes('s1', 'eurostar snap paris london', ['https://snap.eurostar.com/uk-en'])], 'pause_turn'));
    }
    if (scenario === 'normal') {
      assert.equal(body.messages.length, 2, 'pause_turn continuation must resend assistant content');
      assert.equal(body.messages[1].role, 'assistant');
      assert.ok(body.messages[1].content.some(b => b.type === 'web_search_tool_result'));
    }
    return streamResponse(turn([
      ...fetchRes('f1', 'https://snap.eurostar.com/uk-en', 'Snap deals Paris to London Sunday 13 December from £64'),
      { type: 'text', text: 'No usable JSON here, only notes: Trainline needs JavaScript.' },
    ]));
  }
  if (/YOUR ASSIGNMENT: second-hand/.test(user)) {
    if (scenario === 'allfail') return json({ error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Claude API.' } }, 400);
    return streamResponse(turn([
      ...fetchRes('f2', 'https://www.passetonbillet.fr/en/ticket/buy?departure_station=22598&arrival_station=4916', 'Saturday, December 12, 2026 14:10 Paris 15:30 Londres 70 € Eurostar Standard Sunday, December 13, 2026 21:02 Paris 22:30 Londres 72 €'),
      ...fetchRes('f3', 'https://www.passetonbillet.fr/en/ticket/oWJo1NBQ', 'Ticket 14:10 Paris → 15:30 Londres samedi 12 décembre 70 € Eurostar Standard Aucune condition exigée'),
      ...searchRes('s2', 'billet eurostar paris londres', ['https://www.kelbillet.com/annonce/999']),
      jsonBlock({
        options: [
          { kind: 'resale', source: 'PasseTonBillet', url: 'https://www.passetonbillet.fr/en/ticket/oWJo1NBQ', price: 70, currency: 'EUR', date: '2026-12-12', depart: '14:10', arrive: '15:30', from: 'Paris', to: 'London', travel_class: 'Standard', conditions: 'Transfer via platform', name_change: 'yes', evidence: '14:10 Paris → 15:30 Londres samedi 12 décembre 70 €' },
          { kind: 'resale', source: 'PasseTonBillet', url: 'https://www.passetonbillet.fr/en/ticket/buy?departure_station=22598&arrival_station=4916', price: 72, currency: 'EUR', date: '2026-12-13', depart: '21:02', from: 'Paris', to: 'London', evidence: '21:02 Paris 22:30 Londres 72 €' },
          { kind: 'resale', source: 'Kelbillet', url: 'https://www.kelbillet.com/annonce/999', price: 45, currency: 'EUR', date: '2026-12-12', from: 'Paris', to: 'London', evidence: '45 €' },
          { kind: 'resale', source: 'Imaginary', url: 'https://made-up.example/t', price: 20, currency: 'EUR', date: '2026-12-12', from: 'Paris', to: 'London', evidence: '20 €' },
          { kind: 'resale', source: '<img src=x onerror=alert(1)>', url: 'javascript:alert(1)', price: 1, currency: 'EUR', evidence: '1 €' },
        ],
        checked: [{ source: 'PasseTonBillet', status: 'found', note: '2 matching' }, { source: 'Leboncoin', status: 'blocked', note: 'bot protection' }],
        groups: [],
      }),
    ]));
  }
  if (/YOUR ASSIGNMENT: deals/.test(user)) {
    return streamResponse(turn([
      ...searchRes('s3', 'groupe facebook billets eurostar', ['https://www.facebook.com/groups/billetseurostar']),
      jsonBlock({ options: [], checked: [{ source: 'Eurostar deals page', status: 'no_prices', note: 'no current sale' }], groups: [{ name: 'Billets Eurostar à vendre', url: 'https://www.facebook.com/groups/billetseurostar', note: 'active' }, { name: 'Made up group', url: 'https://www.facebook.com/groups/notreal' }] }),
    ]));
  }
  throw new Error('unknown track');
}

async function run() {
  const dom = new JSDOM(html, {
    url: 'https://01nietzsch.github.io/eurostar-finder/',
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = fakeFetch;
      w.TextDecoder = TextDecoder; w.TextEncoder = TextEncoder;
      w.matchMedia = () => ({ matches: false, addEventListener() {} });
      w.Element.prototype.scrollIntoView = function () {};
      w.scrollTo = () => {};
      w.localStorage.setItem('esf.key', JSON.stringify('sk-ant-test-key'));
      w.alert = () => { throw new Error('XSS: alert called'); };
      w.__errors = [];
      w.addEventListener('error', (e) => w.__errors.push(String(e.message || e.error)));
    },
  });
  const w = dom.window; const d = w.document;
  const $ = (s) => d.querySelector(s);
  const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 5000)) { if (fn()) return; await new Promise(r => setTimeout(r, 20)); } throw new Error('timeout waiting for ' + (label || fn)); };
  await waitFor(() => $('#cityFrom').textContent === 'London', 2000, 'init');

  assert.equal($('#onboard').hidden, true, 'onboarding hidden when a key exists');
  // 1) swap + chips + text search
  $('#btnSwap').click();
  assert.equal($('#cityFrom').textContent, 'Paris');
  d.querySelector('[data-when="weekend"]').click();
  assert.equal(d.querySelector('[data-when="weekend"]').getAttribute('aria-pressed'), 'true');
  $('#extra').value = 'this weekend, budget 100 euros';
  $('#btnGo').click();
  await waitFor(() => !$('#results').hidden || !$('#errorBox').hidden, 8000, 'results');
  assert.equal($('#errorBox').hidden, true, 'no error: ' + $('#errMsg').textContent);
  const R = $('#results');
  const txt = R.textContent;
  assert.match(txt, /Resale ticket at €70 on Saturday 14:10/);
  const best = R.querySelector('.ticket.best');
  assert.ok(best, 'best pick rendered');
  assert.match(best.textContent, /€70/);
  assert.match(best.textContent, /Sat 12 Dec · 14:10 → 15:30/);
  assert.match(best.textContent, /Price on source page/);
  const bookA = [...best.querySelectorAll('a.btn')].find(a => /View listing/.test(a.textContent));
  assert.equal(bookA.getAttribute('href'), 'https://www.passetonbillet.fr/en/ticket/oWJo1NBQ');
  assert.equal(bookA.getAttribute('target'), '_blank');
  assert.match(txt, /€72/, 'second confirmed option shown');
  assert.ok(!/€20\b/.test(txt.replace(/€20\d/g, '')), 'hallucinated €20 listing must not be shown');
  assert.match(txt, /Unconfirmed leads/); assert.match(txt, /€45/);
  assert.match(txt, /2 reported prices were left out/);
  assert.ok(!R.innerHTML.includes('<img src=x'), 'no injected markup');
  assert.ok(![...R.querySelectorAll('a')].some(a => /^javascript:/i.test(a.getAttribute('href') || '')), 'no javascript: links');
  const live = [...R.querySelectorAll('.official a.offbtn')].map(a => a.getAttribute('href')).filter(u => /eurostar\.com\/search/.test(u));
  assert.deepEqual(live, [
    'https://www.eurostar.com/search/fr-fr?adult=1&origin=8727100&destination=7015400&outbound=2026-12-12',
    'https://www.eurostar.com/search/fr-fr?adult=1&origin=8727100&destination=7015400&outbound=2026-12-13']);
  // community: verified group only, plus search link
  const gl = [...R.querySelectorAll('.gbtns a')].map(a => a.textContent);
  assert.ok(gl.some(t => /Billets Eurostar à vendre/.test(t)));
  assert.ok(!gl.some(t => /Made up group/.test(t)), 'invented group filtered out');
  assert.match(R.querySelector('.community textarea').value, /^Bonjour ! Je cherche 1 billet Eurostar Paris → Londres entre le samedi 12 et le dimanche 13 décembre\. Budget : 100 € max par personne\./);
  // keep-watching card hands a ready request to Claude
  const watchA = [...R.querySelectorAll('a')].find(a => /Set it up in Claude/.test(a.textContent));
  assert.ok(watchA, 'watch button');
  const wq = decodeURIComponent(watchA.getAttribute('href').split('?q=')[1]);
  assert.match(wq, /Paris Gare du Nord → London St Pancras International/);
  assert.match(wq, /at or below €100 per person/);
  assert.match(R.textContent, /Official Eurostar trains/);
  // sources + cost meta
  assert.match(txt, /Leboncoin/); assert.match(txt, /≈ \$\d+\.\d\d/);
  assert.equal($('#followup').hidden, false);
  // repair call happened for the official track (no JSON in its text)
  assert.ok(calls.some(c => /Return the final JSON/.test(c.system || '')), 'JSON repair used');
  // history saved
  const hist = JSON.parse(w.localStorage.getItem('esf.history'));
  assert.equal(hist.length, 1); assert.equal(hist[0].ranked.best.price, 70);

  // 2) follow-up keeps previous trip as context
  const before = calls.length;
  $('#fuText').value = 'Sunday instead';
  $('#fuForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await waitFor(() => calls.length > before + 3 && !$('#results').hidden, 8000, 'follow-up');
  const planCall = calls.slice(before).find(c => /search parameters/.test(c.system || ''));
  assert.match(planCall.messages[0].content, /This is a follow-up/);
  assert.match(planCall.messages[0].content, /"from":"Paris"/);

  // 3) clarify path
  scenario = 'clarify';
  $('#extra').value = 'something odd';
  $('#btnGo').click();
  await waitFor(() => !$('#errorBox').hidden, 5000, 'clarify');
  assert.match($('#errMsg').textContent, /Which city/);

  // 4) all researchers fail on credit balance → readable error (two others still run, so craft: resale fails)
  scenario = 'allfail';
  $('#extra').value = '';
  $('#btnGo').click();
  await waitFor(() => !$('#results').hidden || !$('#errorBox').hidden, 8000, 'partial');
  assert.equal($('#errorBox').hidden, true);
  assert.match($('#results').textContent, /Resale marketplaces researcher stopped early: Your Claude API credit balance is too low/);

  // 5) no key → onboarding
  w.localStorage.removeItem('esf.key');
  $('#btnGo').click();
  assert.equal($('#onboard').hidden, false);

  // 6) demo route renders
  w.location.hash = '#demo';
  assert.deepEqual(w.__errors, []);
  console.log('e2e: all checks passed;', calls.length, 'API calls simulated');
  w.close();
}
run().catch(e => { console.error('E2E FAILED:', e && e.stack || e); process.exit(1); });

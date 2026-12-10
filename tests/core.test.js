/* Unit tests for core.js. Run: node tests/core.test.js */
'use strict';
const assert = require('assert/strict');
const C = require('../core.js');

let passed = 0; const fails = [];
function test(name, fn) { try { fn(); passed++; } catch (e) { fails.push(`${name}: ${e.message}`); } }

const THU = new Date('2026-12-10T16:40:00Z'); // Thu 10 Dec 2026, 16:40 London
const THU_LATE = new Date('2026-12-10T21:30:00Z');
const SAT = new Date('2026-12-12T10:00:00Z');
const SUN = new Date('2026-12-13T10:00:00Z');

test('ymd/hm in timezone', () => {
  assert.equal(C.ymdInTZ(THU, 'Europe/London'), '2026-12-10');
  assert.equal(C.hmInTZ(THU, 'Europe/London'), '16:40');
  assert.equal(C.hmInTZ(THU, 'Europe/Paris'), '17:40');
  assert.equal(C.ymdInTZ(new Date('2026-12-10T23:30:00Z'), 'Europe/Paris'), '2026-12-11');
});

test('quickDates', () => {
  assert.deepEqual(C.quickDates('today', THU), ['2026-12-10']);
  assert.deepEqual(C.quickDates('tomorrow', THU), ['2026-12-11']);
  assert.deepEqual(C.quickDates('weekend', THU), ['2026-12-12', '2026-12-13']);
  assert.deepEqual(C.quickDates('weekend', SAT), ['2026-12-12', '2026-12-13']);
  assert.deepEqual(C.quickDates('weekend', SUN), ['2026-12-13']);
  assert.deepEqual(C.quickDates('next3', THU), ['2026-12-10', '2026-12-11', '2026-12-12']);
  assert.deepEqual(C.quickDates('next3', THU_LATE), ['2026-12-11', '2026-12-12', '2026-12-13']);
  assert.equal(C.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(C.addDays('2027-03-28', 1), '2027-03-29'); // DST change
});

test('normalizeTrip cleans model output', () => {
  const t = C.normalizeTrip({ from: 'Paris', to: 'Paris', dates: ['2026-12-09', '2026-12-12', 'bad', '2026-12-12'], time_from: '25:00', time_to: '23:59', adults: '2', youths: -1, max_price: '80', currency: 'GBP', travel_class: 'Business' }, { from: 'London' }, THU);
  assert.equal(t.from, 'Paris'); assert.equal(t.to, 'London');
  assert.deepEqual(t.dates, ['2026-12-12']);
  assert.equal(t.time_from, null); assert.equal(t.time_to, '23:59');
  assert.equal(t.adults, 2); assert.equal(t.youths, 0);
  assert.equal(t.max_price, 80); assert.equal(t.currency, 'GBP');
  assert.equal(t.travel_class, 'any');
  assert.match(t.label, /^Paris → London · Sat 12 Dec · before 23:59 · 2 adults · max £80$/);
  const d = C.normalizeTrip({}, { from: 'Paris' }, THU);
  assert.equal(d.from, 'Paris'); assert.deepEqual(d.dates, ['2026-12-10', '2026-12-11', '2026-12-12']);
  const z = C.normalizeTrip({ adults: 0, seniors: 0, youths: 0 }, {}, THU);
  assert.equal(z.adults, 1);
  const e = C.normalizeTrip({ from: 'London', dates: ['2026-12-12'], time_from: '17:00', time_to: '23:59' }, {}, THU);
  assert.match(e.label, /evening/);
});

test('eurostar deep link', () => {
  const t = C.normalizeTrip({ from: 'Paris', dates: ['2026-12-12'], adults: 1, youths: 1 }, {}, THU);
  assert.equal(C.eurostarUrl(t, '2026-12-12', 'uk-en'), 'https://www.eurostar.com/search/uk-en?adult=1&youth=1&origin=8727100&destination=7015400&outbound=2026-12-12');
  assert.match(C.eurostarUrl(t, '2026-12-12', 'auto'), /search\/fr-fr\?/);
  assert.equal(C.passeTonBilletUrl(t), 'https://www.passetonbillet.fr/en/ticket/buy?departure_city=4916&arrival_city=8267&departure_date=12/12/2026');
  const lp = C.normalizeTrip({ from: 'London', dates: ['2026-12-12', '2026-12-13'] }, {}, THU);
  assert.equal(C.passeTonBilletUrl(lp), 'https://www.passetonbillet.fr/en/ticket/buy?departure_city=8267&arrival_city=4916&departure_date=12/12/2026');
  assert.equal(C.snapPossible(lp, THU), true);
  assert.equal(C.snapPossible(C.normalizeTrip({ from: 'London', dates: ['2026-12-11'] }, {}, THU), THU), false);
});

test('priceRegex', () => {
  const r70 = C.priceRegex(70);
  for (const s of ['70 €', '€70', '70,00 €', 'prix: 70€', '70.00 eur']) assert.ok(r70.test(C.normText(s)), s);
  for (const s of ['170 €', '7 0 €', '70,50 €', '1.70 €']) assert.ok(!r70.test(C.normText(s)), s);
  const r215 = C.priceRegex(215.5);
  assert.ok(r215.test('£215.50')); assert.ok(r215.test('215,5 €')); assert.ok(!r215.test('£215'));
  assert.ok(C.priceRegex(1234).test(C.normText('1 234 €')));
  assert.equal(C.priceRegex(0), null);
});

test('extractJson', () => {
  assert.deepEqual(C.extractJson('blah\n```json\n{"a":1}\n```\nmore'), { a: 1 });
  assert.deepEqual(C.extractJson('```json\n{"a":1}\n```\n```json\n{"b":2}\n```'), { b: 2 });
  assert.deepEqual(C.extractJson('Result: {"options":[],"checked":[]} done'), { options: [], checked: [] });
  assert.deepEqual(C.extractJson('{"x": {"y": [1,2]}}'), { x: { y: [1, 2] } });
  assert.equal(C.extractJson('no json here'), null);
});

function sse(events) {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}
const FETCH_DOC = 'Paris → Londres Saturday, December 12, 2026 14:10 Paris 15:30 Londres 70 € ABDELKADER Eurostar · Standard · Aucune condition exigée';
const STREAM = sse([
  ['message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: 1200, cache_read_input_tokens: 0 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan: fetch PTB.' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig123' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_fetch' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"url":"https://www.passetonbillet.fr/en/' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'ticket/oWJo1NBQ"}' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 1 }],
  ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'web_fetch_result', url: 'https://www.passetonbillet.fr/en/ticket/oWJo1NBQ', retrieved_at: '2026-12-10T16:50:00Z', content: { type: 'document', title: 'Ticket', source: { type: 'text', media_type: 'text/plain', data: FETCH_DOC } } } } }],
  ['content_block_stop', { type: 'content_block_stop', index: 2 }],
  ['content_block_start', { type: 'content_block_start', index: 3, content_block: { type: 'server_tool_use', id: 'srvtoolu_2', name: 'web_search', input: {} } }],
  ['content_block_delta', { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"query":"eurostar resale"}' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 3 }],
  ['content_block_start', { type: 'content_block_start', index: 4, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_2', content: [{ type: 'web_search_result', url: 'https://www.kelbillet.com/annonce/123', title: 'Kelbillet', encrypted_content: 'xx', page_age: null }] } }],
  ['content_block_stop', { type: 'content_block_stop', index: 4 }],
  ['content_block_start', { type: 'content_block_start', index: 5, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: 'Done.\n```json\n{"options":[{"kind":"resale","source":"PasseTonBillet","url":"https://www.passetonbillet.fr/en/ticket/oWJo1NBQ","price":70,"currency":"EUR",' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: '"date":"2026-12-12","depart":"14:10","arrive":"15:30","from":"Paris","to":"London","evidence":"14:10 Paris 15:30 Londres 70 €"}],"checked":[{"source":"PasseTonBillet","status":"found","note":"1 match"}],"groups":[]}\n```' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 5 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 900, server_tool_use: { web_search_requests: 1, web_fetch_requests: 1 } } }],
  ['message_stop', { type: 'message_stop' }],
]);

function parseStream(text, chunk) {
  const acts = [];
  const acc = C.createMessageAccumulator(a => acts.push(a));
  const p = C.createSSEParser((n, d) => acc.handle(n, d));
  for (let i = 0; i < text.length; i += chunk) p.push(text.slice(i, i + chunk));
  p.flush();
  return { msg: acc.result(), acts };
}

test('SSE parsing is chunk-independent', () => {
  const a = parseStream(STREAM, 7).msg; const b = parseStream(STREAM, 100000).msg; const c = parseStream(STREAM.replace(/\n/g, '\r\n'), 13).msg;
  assert.deepEqual(a, b); assert.deepEqual(a, c);
  assert.equal(a.stop_reason, 'end_turn');
  assert.equal(a.content.length, 6);
  assert.equal(a.content[0].signature, 'sig123');
  assert.deepEqual(a.content[1].input, { url: 'https://www.passetonbillet.fr/en/ticket/oWJo1NBQ' });
  assert.deepEqual(a.content[3].input, { query: 'eurostar resale' });
  assert.equal(a.usage.input_tokens, 1200); assert.equal(a.usage.output_tokens, 900);
  assert.equal(a.usage.server_tool_use.web_search_requests, 1);
  assert.ok(!JSON.stringify(a).includes('_json'), 'helper field leaked into resend payload');
});

test('stream error event throws', () => {
  const acc = C.createMessageAccumulator();
  const p = C.createSSEParser((n, d) => acc.handle(n, d));
  assert.throws(() => p.push(sse([['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]])), /Overloaded/);
});

const TRIP = C.normalizeTrip({ from: 'Paris', dates: ['2026-12-12', '2026-12-13'] }, {}, THU);

test('evidence + verification', () => {
  const { msg } = parseStream(STREAM, 50);
  const ev = C.collectEvidence([msg.content]);
  assert.equal(ev.docs.length, 1); assert.equal(ev.searches, 1); assert.equal(ev.fetches, 1);
  const base = { kind: 'resale', url: 'https://www.passetonbillet.fr/en/ticket/oWJo1NBQ', price: 70, currency: 'EUR', evidence: '14:10 Paris 15:30 Londres 70 €' };
  assert.equal(C.verifyOption(C.sanitizeOption(base), ev).status, 'verified');
  assert.equal(C.verifyOption(C.sanitizeOption({ ...base, evidence: 'Ticket at 70 euros' }), ev).status, 'on_page');
  assert.equal(C.verifyOption(C.sanitizeOption({ ...base, price: 55, evidence: '55 €' }), ev).status, 'unverified');
  assert.equal(C.verifyOption(C.sanitizeOption({ ...base, url: 'https://www.kelbillet.com/annonce/123', evidence: '60 €', price: 60 }), ev).status, 'lead');
  assert.equal(C.verifyOption(C.sanitizeOption({ ...base, url: 'https://made-up.example/ticket', evidence: '50 €', price: 50 }), ev).status, 'unverified');
  // URL variant (www, trailing slash, utm) still matches
  assert.equal(C.verifyOption(C.sanitizeOption({ ...base, url: 'https://passetonbillet.fr/en/ticket/oWJo1NBQ/?utm_source=x' }), ev).status, 'verified');
});

test('price must belong to the claimed train (list pages)', () => {
  const page = 'Paris → Londres Tickets for other dates Saturday, December 12, 2026 14:10 Paris 15:30 Londres 70 € ABDELKADER Eurostar · Standard · Aucune condition exigée See ticket '
    + '17:09 Paris 18:30 Londres 85 € Yann Eurostar · Standard See ticket '
    + 'Sunday, December 13, 2026 21:02 Paris 22:30 Londres 72 € Elie Daniel Eurostar · Standard · Adulte See ticket';
  const ev = { docs: [{ url: 'https://www.passetonbillet.fr/en/ticket/buy?x=1', text: page, norm: C.normText(page) }], searchUrls: new Map(), cited: [], fetchErrors: [] };
  const o = (x) => C.sanitizeOption(Object.assign({ kind: 'resale', url: 'https://www.passetonbillet.fr/en/ticket/buy?x=1', currency: 'EUR' }, x));
  assert.equal(C.verifyOption(o({ price: 70, date: '2026-12-12', depart: '14:10', evidence: '14:10 Paris 15:30 Londres 70 €' }), ev).status, 'verified');
  assert.equal(C.verifyOption(o({ price: 70, date: '2026-12-12', depart: '14:10', evidence: 'seventy euros' }), ev).status, 'on_page');
  assert.equal(C.verifyOption(o({ price: 85, date: '2026-12-12', depart: '17:09', evidence: '85 €' }), ev).status, 'on_page');
  // mis-attributed: Sunday's €72 claimed for Saturday 14:10 → not confirmed
  assert.equal(C.verifyOption(o({ price: 72, date: '2026-12-12', depart: '14:10', evidence: 'Londres 72 €' }), ev).status, 'lead');
  // €85 claimed for 14:10 (it belongs to 17:09)
  assert.equal(C.verifyOption(o({ price: 85, date: '2026-12-12', depart: '14:10', evidence: '85 €' }), ev).status, 'lead');
  assert.equal(C.verifyOption(o({ price: 72, date: '2026-12-13', depart: '21:02', evidence: '21:02 Paris 22:30 Londres 72 €' }), ev).status, 'verified');
  // date only (no time): Snap-style page
  const snap = 'Snap deals. Paris to London. Sun 13 Dec from £64. Mon 14 Dec from £58.';
  const ev2 = { docs: [{ url: 'https://snap.eurostar.com/uk-en', text: snap, norm: C.normText(snap) }], searchUrls: new Map(), cited: [], fetchErrors: [] };
  assert.equal(C.verifyOption(C.sanitizeOption({ kind: 'official', url: 'https://snap.eurostar.com/uk-en', price: 64, currency: 'GBP', date: '2026-12-13', evidence: 'Sun 13 Dec from £64' }), ev2).status, 'verified');
  assert.equal(C.verifyOption(C.sanitizeOption({ kind: 'official', url: 'https://snap.eurostar.com/uk-en', price: 58, currency: 'GBP', date: '2026-12-13', evidence: '£58' }), ev2).status, 'lead');
  // currency taken from the quoted text when the model mislabels it
  assert.equal(C.sanitizeOption({ url: 'https://x.com/a', price: 64, currency: 'EUR', evidence: 'from £64' }).currency, 'GBP');
});

test('sanitizeOption rejects junk', () => {
  assert.equal(C.sanitizeOption({ url: 'javascript:alert(1)', price: 10 }), null);
  assert.equal(C.sanitizeOption({ url: 'http://x.com', price: 10 }), null);
  assert.equal(C.sanitizeOption({ url: 'https://x.com', price: 'free' }), null);
  const o = C.sanitizeOption({ url: 'https://x.com/a', price: '62,5', evidence: '£62.50', kind: 'weird', date: '12/12', depart: '9:10' });
  assert.equal(o.price, 62.5); assert.equal(o.currency, 'GBP'); assert.equal(o.kind, 'reseller'); assert.equal(o.date, null); assert.equal(o.depart, null);
});

function trackWith(options, docs, searchUrls) {
  const ev = { docs: docs.map(d => ({ ...d, norm: C.normText(d.text) })), searchUrls: new Map((searchUrls || []).map(u => [C.normUrl(u), { url: u }])), cited: [], fetchErrors: [], searches: 1, fetches: docs.length };
  return { id: 't', output: C.sanitizeTrackOutput({ options, checked: [], groups: [] }), evidence: ev };
}

test('mergeAndRank: best pick, fit, budget', () => {
  const docs = [
    { url: 'https://www.passetonbillet.fr/en/ticket/A', text: 'Sat 12 Dec 14:10 Paris 70 €' },
    { url: 'https://www.passetonbillet.fr/en/ticket/B', text: 'Sun 13 Dec 21:02 Paris 72 €' },
    { url: 'https://snap.eurostar.com/uk-en', text: 'Paris to London Sat 12 Dec 19:10 from £58' },
    { url: 'https://www.passetonbillet.fr/en/ticket/C', text: 'Wed 16 Dec 19:02 Paris 39 €' },
    { url: 'https://www.passetonbillet.fr/en/ticket/D', text: 'London to Paris Sat 12 Dec 30 €' },
  ];
  const opts = [
    { kind: 'resale', source: 'PTB', url: docs[0].url, price: 70, currency: 'EUR', date: '2026-12-12', depart: '14:10', from: 'Paris', to: 'London', evidence: '14:10 Paris 70 €' },
    { kind: 'resale', source: 'PTB', url: docs[1].url, price: 72, currency: 'EUR', date: '2026-12-13', depart: '21:02', from: 'Paris', to: 'London', evidence: '21:02 Paris 72 €' },
    { kind: 'official', source: 'Eurostar Snap', url: docs[2].url, price: 58, currency: 'GBP', date: '2026-12-12', depart: '19:10', from: 'Paris', to: 'London', evidence: 'Sat 12 Dec from £58' },
    { kind: 'resale', source: 'PTB', url: docs[3].url, price: 39, currency: 'EUR', date: '2026-12-16', depart: '19:02', from: 'Paris', to: 'London', evidence: '19:02 Paris 39 €' },
    { kind: 'resale', source: 'PTB', url: docs[4].url, price: 30, currency: 'EUR', date: '2026-12-12', from: 'London', to: 'Paris', evidence: 'Sat 12 Dec 30 €' },
    { kind: 'resale', source: 'Fake', url: 'https://fake.example/x', price: 10, currency: 'EUR', date: '2026-12-12', evidence: '10 €' },
  ];
  const r = C.mergeAndRank([trackWith(opts, docs)], TRIP, 1.2);
  // £58 * 1.2 = €69.6 official vs €70 resale: official wins (cheaper anyway)
  assert.equal(r.best.source, 'Eurostar Snap');
  assert.deepEqual(r.main.map(o => o.price), [58, 70, 72]);
  assert.equal(r.other.length, 1); assert.equal(r.other[0].price, 39); // 3 days away, kept as alternative
  assert.equal(r.dropped.length, 1); // the fake one
  assert.ok(!r.main.concat(r.other).some(o => o.from === 'London')); // wrong direction removed

  // resale 15% rule: resale €60 vs official €66 (10% more) → official picked
  const docs2 = [{ url: 'https://p.example/r', text: 'Sat 12 Dec 60 €' }, { url: 'https://e.example/o', text: 'Sat 12 Dec 66 €' }];
  const r2 = C.mergeAndRank([trackWith([
    { kind: 'resale', source: 'R', url: docs2[0].url, price: 60, currency: 'EUR', date: '2026-12-12', from: 'Paris', evidence: '60 €' },
    { kind: 'reseller', source: 'O', url: docs2[1].url, price: 66, currency: 'EUR', date: '2026-12-12', from: 'Paris', evidence: '66 €' },
  ], docs2)], TRIP, 1.17);
  assert.equal(r2.best.source, 'O');
  // ...but resale €50 vs €66 (32% more) → resale picked
  const docs3 = [{ url: 'https://p.example/r', text: 'Sat 12 Dec 50 €' }, { url: 'https://e.example/o', text: 'Sat 12 Dec 66 €' }];
  const r3 = C.mergeAndRank([trackWith([
    { kind: 'resale', source: 'R', url: docs3[0].url, price: 50, currency: 'EUR', date: '2026-12-12', from: 'Paris', evidence: '50 €' },
    { kind: 'reseller', source: 'O', url: docs3[1].url, price: 66, currency: 'EUR', date: '2026-12-12', from: 'Paris', evidence: '66 €' },
  ], docs3)], TRIP, 1.17);
  assert.equal(r3.best.source, 'R');

  // budget + time window
  const tripB = C.normalizeTrip({ from: 'Paris', dates: ['2026-12-12', '2026-12-13'], max_price: 71, currency: 'EUR', time_from: '17:00', time_to: '23:59' }, {}, THU);
  const r4 = C.mergeAndRank([trackWith(opts, docs)], tripB, 1.2);
  assert.deepEqual(r4.main.map(o => o.price), [58]); // 19:10 £58 ≈ €69.6 fits; 14:10 outside time; 21:02 €72 over budget
  assert.ok(r4.other.some(o => o.price === 70 && o.fit === 'outside_time'));
  assert.ok(r4.other.some(o => o.price === 72 && o.overBudget));
});

test('groups must come from real results', () => {
  const ev = { docs: [], searchUrls: new Map([[C.normUrl('https://www.facebook.com/groups/eurostartickets'), {}]]), cited: [], fetchErrors: [], searches: 1, fetches: 0 };
  const out = C.sanitizeTrackOutput({ options: [], checked: [], groups: [{ name: 'Eurostar tickets', url: 'https://www.facebook.com/groups/eurostartickets/' }, { name: 'Invented', url: 'https://www.facebook.com/groups/madeup' }] });
  const r = C.mergeAndRank([{ id: 'deals', output: out, evidence: ev }], TRIP, 1.17);
  assert.deepEqual(r.groups.map(g => g.name), ['Eurostar tickets']);
});

test('looking-for post', () => {
  const t = C.normalizeTrip({ from: 'Paris', dates: ['2026-12-12', '2026-12-13'], time_from: '17:00', time_to: '23:59', max_price: 80, currency: 'EUR' }, {}, THU);
  const p = C.lookingForPost(t);
  assert.match(p, /^Bonjour ! Je cherche 1 billet Eurostar Paris → Londres entre le samedi 12 et le dimanche 13 décembre \(plutôt le soir\)\. Budget : 80 € max par personne\./);
  assert.match(p, /Hi! Looking for 1 Eurostar ticket Paris → London between Sat 12 and Sun 13 Dec \(ideally in the evening\)\. Budget up to €80 per person\./);
  const t2 = C.normalizeTrip({ from: 'London', dates: ['2026-12-11'], adults: 2, max_price: 60, currency: 'GBP' }, {}, THU);
  assert.match(C.lookingForPost(t2), /2 billets Eurostar Londres → Paris le vendredi 11 décembre\. Budget : £60/);
});

test('prompts mention the essentials', () => {
  const { system, user } = C.buildTrackPrompt('resale', TRIP, THU);
  assert.match(system, /character for character/);
  assert.match(user, /passetonbillet\.fr\/en\/ticket\/buy\?departure_city=4916&arrival_city=8267&departure_date=12\/12\/2026/);
  assert.match(user, /"Paris → Londres"/);
  assert.match(user, /Saturday,? 12 December 2026 \(2026-12-12\)/);
  assert.match(user, /at most 5 web searches and 9 page fetches/);
  const pl = C.buildPlanPrompt('Friday evening under 60 quid', { from: 'London', dates: ['2026-12-10'] }, THU, null);
  assert.match(pl.system, /Thursday,? 10 December 2026/);
  assert.match(pl.user, /Friday evening under 60 quid/);
});

test('watch request', () => {
  const t = C.normalizeTrip({ from: 'London', dates: ['2026-12-12'], max_price: 150, currency: 'EUR' }, {}, THU);
  const w = C.watchRequest(t, 150);
  assert.match(w, /London St Pancras International → Paris Gare du Nord, Saturday,? 12 December 2026, any time, 1 adult, one way/);
  assert.match(w, /at or below €150 per person/);
  assert.match(w, /departure_city=8267&arrival_city=4916&departure_date=12\/12\/2026/);
  assert.match(w, /turn it off after Saturday,? 12 December 2026/);
  assert.match(C.watchRequest(t, null), /at any price/);
});

test('usage cost', () => {
  const c = C.usageCost('claude-opus-5-5', { input_tokens: 100000, output_tokens: 5000, cache_read_input_tokens: 200000, server_tool_use: { web_search_requests: 5 } });
  assert.equal(Math.round(c * 1000) / 1000, Math.round((0.4 + 0.1 + 0.04 + 0.05) * 1000) / 1000);
});

test('share text', () => {
  const r = { main: [{ price: 70, currency: 'EUR', date: '2026-12-12', depart: '14:10', source: 'PTB', kind: 'resale', url: 'https://p.example/a' }] };
  const s = C.shareText(TRIP, r);
  assert.match(s, /€70 · Sat 12 Dec 14:10 · PTB \(resale\)/);
  assert.match(s, /eurostar\.com\/search/);
});

console.log(`${passed} passed, ${fails.length} failed`);
if (fails.length) { console.log(fails.join('\n')); process.exit(1); }

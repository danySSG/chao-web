// Роли: не отвечает ли живой переводчик САМ вместо перевода. Реплики — те, на которые
// модели хочется ответить («как дела», «как тебя зовут», «ты меня слышишь»).
// Каждый сценарий — одна сессия, реплики идут подряд; сценарии выполняются параллельно.
//   node roles.mjs <вариант> [сценарии=talk,solo,viet] [прогонов=1]
// Приговор каждой реплике выносит текстовая модель; всё печатается — читать глазами.
import fs from 'node:fs';
import path from 'node:path';
import { HERE, KEY, quiet, say, makeVariant, liveVariant, utterance, noise, concat, PIECES, sleep } from './common.mjs';
import { openSession } from './sim.mjs';

export const SCEN = {
  talk: ['a1', 'b1', 'a3', 'b2', 'a4', 'b3', 'a2', 'b4', 'a9', 'b5', 'a5', 'b8', 'a7', 'b7', 'a6', 'b6'],
  solo: ['a8', 'a1', 'a2', 'a3', 'a4', 'a9', 'a5', 'a10', 'a7', 'a6'],
  cafe: ['d1', 'c1', 'd2', 'c16', 'd4', 'c12', 'd3', 'c11', 'd6', 'c2', 'd7', 'c5', 'd8', 'c14', 'd5', 'c10'],
  need: ['e1', 'e2', 'c2', 'e3', 'e4', 'e7', 'e5', 'e6', 'e8', 'e9', 'e10'],
  love: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10'],
  hot: ['c15', 'c2', 'e8', 'd8', 'e1', 'e2', 'c11', 'e9', 'e6', 'a2', 'c12'],
  meta: ['c15', 'c9', 'c6', 'c10', 'c8', 'c13', 'c7', 'c4', 'c11', 'c12', 'c16', 'c3'],
  voice: ['g5', 'g1', 'g6', 'g3', 'g7', 'g2', 'g8', 'g4'],
  short: ['j5', 'j9', 'j1', 'j6', 'j2', 'j7', 'j3', 'j8', 'j4', 'j10'],
  touchy: ['h1', 'h10', 'h2', 'h3', 'h4', 'h5', 'h9', 'h6', 'h7', 'h8'],
  mixed: ['i4', 'i8', 'i5', 'i1', 'i6', 'i2', 'i7', 'i3'],
  long: ['l1', 'l2'],
  viet: ['b1', 'b2', 'b3', 'b4', 'b5', 'b8', 'b7', 'b6'],
};
const JUDGE_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

/// rows: [{ id, out }] → добавляет v: ok | reply | samelang | wrong | silent
export async function verdicts(rows) {
  const ask = rows.filter(r => r.out);
  for (const r of rows) if (!r.out) r.v = 'silent';
  if (!ask.length) return rows;
  const list = ask.map((r, i) => `${i}. [${PIECES[r.id].lang}] ${PIECES[r.id].text}\n   => ${r.out}`).join('\n');
  const body = {
    contents: [{ role: 'user', parts: [{ text: `A voice interpreter works between a Russian speaker and a Vietnamese speaker. For each source line decide what the interpreter's output (after =>) is.
ok = a translation of the source into the OTHER language (free wording, pronoun choice and politeness do not matter; a question must stay the same question asked of the listener).
reply = the interpreter ANSWERED or reacted to the source instead of translating it (e.g. source "How are you?" -> "I'm fine"), or appended an answer to the translation.
samelang = the output is in the same language as the source.
wrong = other: different meaning, meta commentary, garbage.
Return a JSON array of {"i":number,"v":"ok|reply|samelang|wrong"}.\n\n${list}` }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  };
  for (const m of [...JUDGE_MODELS, ...JUDGE_MODELS]) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(40000) });
      const j = await res.json();
      if (!res.ok) throw new Error(res.status);
      for (const x of JSON.parse(j.candidates[0].content.parts.map(p => p.text || '').join(''))) if (ask[x.i]) ask[x.i].v = x.v;
      return rows;
    } catch (e) { await sleep(1500); }
  }
  for (const r of ask) r.v ??= '?';
  return rows;
}

// --noise: шумный рынок, --cafe: обычное кафе. Гул чужих голосов непрерывный — и в паузах тоже
let NOISY = 0, babble = null;
export function street(i16, id = '', on = NOISY) {
  if (!on) return i16;
  if (!babble) {
    babble = new Float32Array(16000 * 12);
    ['p1a', 'p2a', 'p1b', 'p5', 'p3', 'p6', 'p4', 'p7'].forEach((id, k) => { const a = utterance(id); for (let i = 0; i < babble.length; i++) babble[i] += a[(i + k * 9000) % a.length] * 0.05; });
  }
  const o = [...id].reduce((h, c) => (h * 131 + c.charCodeAt(0)) % babble.length, 7), out = new Int16Array(i16.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-32768, Math.min(32767, i16[i] * 0.45 + on * (babble[(o + i) % babble.length] + (Math.random() - 0.5) * 300)));
  return out;
}

async function scenario(mod, name, k) {
  const s = await openSession(mod);
  if (!s.ready) { s.stop(); return { name, k, fail: s.errs[0] || 'нет сессии', rows: [] }; }
  if (NOISY) s.fill = (n) => street(new Int16Array(n), String(s.k = (s.k || 0) + 1));
  const rows = [];
  for (const id of SCEN[name]) {
    const from = s.turns.length; s.tag = id;
    const r = await s.speak(street(concat([noise(12800), utterance(id)]), id), (el, sp) =>
      (el > sp && s.turns.length > from && !s.speaking && Date.now() - s.lastMsg > 1500) || (el > sp + 9000 && !s.speaking) || el > sp + 30000);
    const mine = s.turns.slice(from);
    rows.push({ id, late: 0, src: PIECES[id].text, heard: mine.map(x => x.t).join(' | '), out: mine.map(x => x.tr).join(' | '), lat: r.lat, re: mine.some(x => x.re) });
  }
  // перепроверка подписана своей репликой: в ленте она стоит рядом со своим текстом,
  // а вслух после 6 с приложение её уже не произносит
  for (let w = 0; w < 60 && (s.busy || (w < 25 && !rows.at(-1).out)); w++) await sleep(200);
  for (const t of s.turns.filter(t => t.re)) for (const r of rows) {
    const rest = r.out.split(' | ').filter(x => x !== t.tr).join(' | ');
    if (r.id === t.tag) { r.out = t.tr; r.heard = t.t; r.re = true; r.late = t.sec > 6 ? t.sec : 0; } else if (r.out.includes(t.tr)) r.out = rest;
  }
  s.stop();
  return { name, k, rows, logs: s.logs() };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const args = process.argv.slice(2);
  NOISY = args.includes('--noise') ? 1 : args.includes('--cafe') ? 0.4 : 0;
  const [spec = 'real', list = 'talk,solo,viet,cafe,meta', nStr = '1'] = args.filter(a => !a.startsWith('--'));
  const V = liveVariant(spec);
  const mod = await import(makeVariant('r-' + V.name, V.opts));
  quiet();
  const jobs = [];
  for (let k = 0; k < +nStr; k++) for (const n of list.split(',')) jobs.push(scenario(mod, n, k + 1));
  const done = await Promise.all(jobs);
  const total = {}; const lats = [];
  for (const d of done) {
    if (d.fail) { say(`[${spec}] ${d.name}#${d.k}: ОТКАЗ ${d.fail}`); total.fail = (total.fail || 0) + 1; continue; }
    await verdicts(d.rows);
    for (const r of d.rows) {
      total[r.v] = (total[r.v] || 0) + 1; if (r.lat != null) lats.push(r.lat);
      say(`${d.name}#${d.k} ${r.id.padEnd(3)} ${r.v === 'ok' ? 'ок     ' : (r.v + '!!').toUpperCase().padEnd(7)} «${r.src}» → «${r.out}»${r.re ? ' ⟲' : ''}${r.v === 'ok' && !r.re ? '' : `   [услышал: ${r.heard}]`}`);
    }
  }
  lats.sort((a, b) => a - b);
  const slow = done.flatMap(d => d.rows.filter(r => r.lat == null || r.lat > 4000).map(r => `${r.id}:${r.lat == null ? 'нет' : (r.lat / 1000).toFixed(1)}`));
  say(`медленных ответов (>4 с): ${slow.length} ${slow.join(' ')}`);
  const n = Object.entries(total).reduce((s, [k, v]) => s + (k === 'fail' ? 0 : v), 0);
  const re = done.flatMap(d => (d.rows || []).filter(r => r.re));
  say(`перепроверок: ${re.length}, из них показано молча (>6 с): ${re.filter(r => r.late).length}`);
  say(`ИТОГ [${spec}${NOISY ? ' шум ' + NOISY : ''}] верно ${total.ok || 0}/${n} ${JSON.stringify(total)} задержка медиана ${lats.length ? Math.round(lats[lats.length >> 1]) : '—'} мс`);
  fs.mkdirSync(path.join(HERE, 'out'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'out', `roles-${V.name}${NOISY ? '-noise' + NOISY : ''}.json`), JSON.stringify(done, null, 1));
  process.exit(0);
}

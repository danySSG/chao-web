// Живой режим в полевых условиях: не речь, две реплики без паузы, раздумье посреди
// фразы, ответ поверх перевода. Каждый случай — что сказали и что вышло; читать глазами.
//   node wild.mjs <вариант> [группы=sound,glue,think] [--cafe|--noise]     TRACE=1 — с журналом
import { LOGS, quiet, say, makeVariant, liveVariant, utterance, noise, concat, PIECES, sleep } from './common.mjs';
import { openSession } from './sim.mjs';
import { street } from './roles.mjs';
export const N = (s) => new Int16Array(s * 16000);
export const SOUND = {
  мотоцикл: () => { const a = N(5); let ph = 0; for (let i = 0; i < a.length; i++) { const t = i / 16000, env = Math.exp(-((t - 2.5) ** 2) / 1.3); ph += (95 + 25 * Math.sin(t)) / 16000; a[i] = 9000 * env * ((ph % 1 < 0.3 ? 1 : -0.4) * 0.7 + (Math.random() - 0.5)); } return a; },
  музыка: () => { const a = N(5), n = [262, 330, 392, 523, 440, 349]; for (let i = 0; i < a.length; i++) { const b = Math.floor(i / 6000), t = i / 16000, d = Math.exp(-(i % 6000) / 4000); a[i] = 5000 * d * (Math.sin(6.283 * n[b % 6] * t) + 0.5 * Math.sin(6.283 * n[(b * 2) % 6] / 2 * t)); } return a; },
  ветер: () => { const a = N(4); let y = 0; for (let i = 0; i < a.length; i++) { y = y * 0.985 + (Math.random() - 0.5) * 900; a[i] = y * (1 + Math.sin(i / 9000)) * 1.5; } return a; },
  шорох: () => { const a = N(2); for (let i = 0; i < a.length; i++) a[i] = (Math.random() - 0.5) * 3000 * (0.5 + 0.5 * Math.sin(i / 1500)); return a; },
};
const gap = (ms) => noise(Math.round(ms * 16)), U = utterance;
export const CASES = {
  sound: Object.entries(SOUND).map(([k, f]) => [k, () => f(), 'ничего']),
  // двое говорят почти без паузы — в одной реплике два языка
  glue: [['j5', 'j9', 500], ['g6', 'g3', 400], ['i6', 'd7', 700], ['b2', 'c3', 500], ['a3', 'b2', 900], ['p7', 'g7', 600], ['i7', 'g3', 250], ['g8', 'd7', 300], ['f3', 'j7', 300]].map(([a, b, ms]) => [`${a}+${b} через ${ms}`, () => concat([U(a), gap(ms), U(b)]), `${PIECES[a].text} | ${PIECES[b].text}`]),
  // задумался посреди фразы дольше порога
  think: [['p2a', 'p2b', 1300], ['p2a', 'p2b', 1700], ['p1a', 'p1b', 1500], ['p2a', 'p2b', 2300], ['p1a', 'p1b', 2300], ['p1a', 'p1b', 3000], ['e4', 'g6', 2000]].map(([a, b, ms]) => [`${a}…${ms}…${b}`, () => concat([U(a), gap(ms), U(b)]), `${PIECES[a].text} | ${PIECES[b].text}`]),
};
if (process.argv[1]?.endsWith('wild.mjs')) {
  const [spec = 'real', list = 'sound,glue,think'] = process.argv.slice(2).filter(a => !a.startsWith('--')), LVL = process.argv.includes('--cafe') ? 0.4 : process.argv.includes('--noise') ? 1 : 0, V = liveVariant(spec);
  const mod = await import(makeVariant('w-' + V.name + list, V.opts)); quiet();
  const s = await openSession(mod); if (!s.ready) { say('нет сессии', s.errs); process.exit(1); }
  if (LVL) s.fill = (n) => street(new Int16Array(n), String(s.k = (s.k || 0) + 1), LVL);
  await s.speak(street(noise(48000), 'z', LVL), (e, d) => e > d);
  for (const g of list.split(',')) for (const [name, make, src] of CASES[g]) {
    const from = s.turns.length, sus = s.suspects || 0, a = street(make(), name, LVL), lf = LOGS.length, t0 = Date.now(); s.tag = name;
    const r = await s.speak(a, (el, sp) => (el > sp && s.turns.length > from && !s.speaking && !s.busy && Date.now() - s.lastMsg > 2500) || (el > sp + 9000 && !s.speaking) || el > sp + 30000);
    say(`${g} ${name}\n    было:  ${src}\n    вышло: ${s.turns.slice(from).map(t => `«${t.tr}»${t.re ? ' ⟲' : ''} [${t.t}]`).join('\n           ') || '—'}${(s.suspects || 0) > sus ? `  (перепроверок ${s.suspects - sus})` : ''}`);
    if (process.env.TRACE) for (const [at, l] of LOGS.slice(lf)) say(`      ${((at - t0 - a.length / 16) / 1000).toFixed(1)} с  ${l.slice(0, 170)}`);
  }
  s.stop(); process.exit(0);
}

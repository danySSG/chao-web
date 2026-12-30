// Одна волна на 13 минут: сервер закрывает соединение примерно раз в 10 минут,
// приложение само обновляет сессию каждые 15 ходов. Ни одна реплика не должна пропасть.
//   node longrun.mjs [минут=13]
import { LOGS, quiet, say, makeVariant, utterance, noise, concat, PIECES, sleep } from './common.mjs';
import { openSession } from './sim.mjs';
import { verdicts } from './roles.mjs';
const min = +(process.argv[2] || 13), mod = await import(makeVariant('long', {})); quiet();
const s = await openSession(mod), t0 = Date.now(), rows = [];
const ids = ['c3', 'g4', 'e4', 'g2', 'c1', 'd2', 'g5', 'g1', 'e5', 'b5', 'i7', 'g3', 'h7', 'd7', 'f10', 'd6', 'e2', 'b8', 'c16', 'b7'];
for (let k = 0; Date.now() - t0 < min * 60000; k++) {
  const id = ids[k % ids.length], from = s.turns.length; s.tag = id;
  const r = await s.speak(concat([noise(8000), utterance(id)]), (el, sp) => (el > sp && s.turns.length > from && !s.speaking && !s.busy && Date.now() - s.lastMsg > 1500) || (el > sp + 9000 && !s.speaking));
  const mine = s.turns.slice(from); rows.push({ id, out: mine.map(x => x.tr).join(' | '), heard: mine.map(x => x.t).join(' | '), at: ((Date.now() - t0) / 60000).toFixed(1), lat: r.lat });
  await s.speak(noise(16000 * [2, 12, 5, 25][k % 4]), (e, d) => e > d);
}
s.stop(); await verdicts(rows);
for (const r of rows) say(`${r.at} мин ${r.id.padEnd(3)} ${r.v} ${r.lat ?? '—'} мс${r.v === 'ok' ? '' : ` «${PIECES[r.id].text}» → «${r.out}» [${r.heard}]`}`);
say(`ИТОГ: ${rows.filter(r => r.v === 'ok').length}/${rows.length}`); say(s.logs().filter(l => !/ход \d+\/|пульс/.test(l)).join('\n')); process.exit(0);

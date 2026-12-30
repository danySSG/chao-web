// Детектор реплик js/vad.js без сети: на каждой фразе набора ровно одна реплика,
// начало не срезано, конец — через положенную паузу. Тишина, кафе, рынок.
//   node vadcheck.mjs [endMs=1200]
import { PIECES, PHRASES, utterance, noise, concat } from './common.mjs';
import { street } from './roles.mjs';
import { TurnDetector } from '../../js/vad.js';
const endMs = +(process.argv[2] || 1200);
for (const [name, lvl] of [['тишина', 0], ['кафе', 0.4], ['рынок', 1]]) {
  let ok = 0, n = 0, falseStarts = 0; const bad = [], ends = [];
  for (const id of [...Object.keys(PIECES), 'p1', 'p2']) {
    const say = utterance(id), pre = 48000, a = street(concat([noise(pre), say, noise(48000)]), id, lvl);
    const d = new TurnDetector(endMs), turns = []; let cur = null;
    for (let i = 0; i < a.length; i += 1365) for (const e of d.feed(a.slice(i, i + 1365))) {
      if (e.audio) { cur ??= { n: 0 }; cur.n += e.audio.length; } else { turns.push({ n: cur.n, endAt: i + 1365 }); cur = null; }
    }
    if (cur) turns.push({ n: cur.n, endAt: Infinity });
    n++;
    const last = turns.at(-1), startAt = turns[0] ? turns[0].endAt - turns[0].n : 0, lag = last ? (last.endAt - pre - say.length) / 16 : NaN;
    const good = turns.length === 1 && startAt < pre + 1600 && lag > 0 && lag < endMs + 700;
    if (good) { ok++; ends.push(lag); } else bad.push(`${id}: реплик ${turns.length}, начало ${Math.round((startAt - pre) / 16)} мс, конец через ${Math.round(lag)} мс`);
  }
  for (let k = 0; k < 20; k++) { const d = new TurnDetector(endMs); for (let i = 0; i < 40; i++) for (const e of d.feed(street(noise(1600), 'q' + k + i, lvl))) if (e.end) falseStarts++; }
  ends.sort((a, b) => a - b);
  console.log(`${name}: верно ${ok}/${n}, конец через ${Math.round(ends[ends.length >> 1])} мс (медиана), ложных реплик за 80 с фона: ${falseStarts}`);
  bad.slice(0, 12).forEach(x => console.log('   ' + x));
}

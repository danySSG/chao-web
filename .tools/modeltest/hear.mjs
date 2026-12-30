// Тот же набор реплик и тот же шум, что в roles.mjs, но через перевод ЗАПИСИ (REST,
// gemini.translateAudio) — путь обычного микрофона. Сравнение слуха двух путей.
//   node hear.mjs <модель> <сценарии> [--noise]
import { quiet, say, makeVariant, utterance, noise, concat, PIECES, sleep, wav } from './common.mjs';
import { SCEN, street, verdicts } from './roles.mjs';
const [model, list] = process.argv.slice(2), NOISY = process.argv.includes('--noise') ? 1 : process.argv.includes('--cafe') ? 0.4 : 0;
const mod = await import(makeVariant('h-' + model, { chainDialog: [model] }));
quiet();
const ids = [...new Set(list.split(',').flatMap(n => SCEN[n] || [n]))], rows = [], lat = [];
const q = [...ids];
await Promise.all([0, 1, 2].map(async (w) => { await sleep(w * 5000); while (q.length) {
  const id = q.shift(), a = street(concat([noise(4800), utterance(id), noise(4800)]), id, NOISY), t = Date.now();
  try { const r = await mod.gemini.translateAudio(wav(a)); lat.push(Date.now() - t); rows.push({ id, heard: `${r.sourceLanguage}: ${r.transcript}`, out: (r.translation || '').trim() }); }
  catch (e) { rows.push({ id, heard: 'ОШИБКА ' + e.message.slice(0, 60), out: '' }); }
  await sleep(Math.max(0, t + 15500 - Date.now()));   // 3 потока ≈ 11 запросов в минуту: лимит 15
} }));
await verdicts(rows);
for (const r of rows) if (r.v !== 'ok') say(`${r.id.padEnd(3)} ${(r.v + '!!').toUpperCase()} «${PIECES[r.id].text}» → «${r.out}»   [услышал: ${r.heard}]`);
lat.sort((a, b) => a - b);
say(`ИТОГ [запись ${model}${NOISY ? ' шум ' + NOISY : ''}] верно ${rows.filter(r => r.v === 'ok').length}/${rows.length}, ответ за ${lat[lat.length >> 1]} мс (медиана), ${lat[Math.floor(lat.length * .9)]} мс (90%)`);
process.exit(0);

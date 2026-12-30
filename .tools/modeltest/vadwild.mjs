// Детектор реплик без сети, полевые условия: тихий и дальний голос, шумодав айфона
// (в паузах почти цифровая тишина), автоусиление, звуки, которые речью не являются.
//   node vadwild.mjs
import { PIECES, utterance, noise, concat } from './common.mjs';
import { TurnDetector } from '../../js/vad.js';
const rms = (a) => 10 * Math.log10(a.reduce((s, x) => s + x * x, 0) / a.length / 1073741824 + 1e-12);
const scale = (a, db) => a.map(x => Math.max(-32768, Math.min(32767, Math.round(x * 10 ** (db / 20)))));
const run = (a, d = new TurnDetector(1200)) => { const t = []; let n = 0; for (let i = 0; i < a.length; i += 1365) for (const e of d.feed(a.slice(i, i + 1365))) { if (e.audio) n += e.audio.length; else { t.push({ ...e, n }); n = 0; } } if (n) t.push({ open: true, n }); return t; };
/// Автоусиление: медленно тянет уровень к -23 дБ, в тишине раскручивается до +24 дБ
const agc = (a) => { let g = 1; const o = new Int16Array(a.length); for (let i = 0; i < a.length; i += 160) { const f = a.subarray(i, i + 160), l = rms(f) + 20 * Math.log10(g); const st = l > -23 ? -0.6 : 0.05; g = Math.max(0.2, Math.min(16, g * 10 ** (st / 20))); for (let k = 0; k < f.length; k++) o[i + k] = Math.max(-32768, Math.min(32767, f[k] * g)); } return o; };
const ids = Object.keys(PIECES);
console.log('уровень записей, дБ:', ids.slice(0, 6).map(id => `${id} ${Math.round(rms(utterance(id)))}`).join(', '));
for (const level of [-25, -35, -40, -45, -50, -55]) for (const floor of [-75, -62, -52]) {
  if (floor > level - 8) continue;
  let one = 0, none = 0, many = 0, cut = 0;
  for (const id of ids) {
    const u = utterance(id), say = scale(u, level - rms(u)), amp = 32768 * 10 ** (floor / 20) * Math.sqrt(3), bed = noise(say.length + 96000, amp);
    const a = bed.map((x, i) => x + (i >= 48000 && i < 48000 + say.length ? say[i - 48000] : 0));
    const t = run(a); if (!t.length) none++; else if (t.length > 1) many++; else { one++; if (t[0].n / 16 < u.length / 16 - 100) cut++; }
  }
  console.log(`голос ${level} дБ, фон ${floor}: одна реплика ${one}/${ids.length}, не услышал ${none}, порвал ${many}, обрезал ${cut}`);
}
{ let one = 0, none = 0, many = 0; for (const id of ids) { const u = utterance(id), t = run(agc(concat([noise(64000, 60), scale(u, -14), noise(64000, 60)]))); if (!t.length) none++; else if (t.length > 1) many++; else one++; } console.log(`автоусиление: одна ${one}/${ids.length}, не услышал ${none}, порвал/лишние ${many}`); }
// Не речь: проезжающий мотоцикл, хлопки, музыка, ветер
const N = (s) => new Int16Array(s * 16000), sound = {
  мотоцикл: () => { const a = N(6); let ph = 0; for (let i = 0; i < a.length; i++) { const t = i / 16000, env = Math.exp(-((t - 3) ** 2) / 1.6); ph += (95 + 25 * Math.sin(t)) / 16000; const f = ph % 1; a[i] = 9000 * env * ((f < 0.3 ? 1 : -0.4) * 0.7 + (Math.random() - 0.5)); } return a; },
  хлопки: () => { const a = N(4); for (const s of [0.5, 1.1, 1.8, 2.6]) for (let k = 0; k < 1600; k++) a[Math.floor(s * 16000) + k] = (Math.random() - 0.5) * 40000 * Math.exp(-k / 250); return a; },
  музыка: () => { const a = N(8), n = [262, 330, 392, 523, 440, 349]; for (let i = 0; i < a.length; i++) { const b = Math.floor(i / 6000), t = i / 16000, d = Math.exp(-(i % 6000) / 4000); a[i] = 5000 * d * (Math.sin(6.283 * n[b % 6] * t) + 0.5 * Math.sin(6.283 * n[(b * 2) % 6] / 2 * t)); } return a; },
  ветер: () => { const a = N(6); let y = 0; for (let i = 0; i < a.length; i++) { y = y * 0.985 + (Math.random() - 0.5) * 900; a[i] = y * (1 + Math.sin(i / 9000)) * 1.5; } return a; },
};
for (const [name, f] of Object.entries(sound)) { const t = run(concat([noise(48000), f(), noise(48000)])); console.log(`${name}: принял за речь ${t.length} раз ${t.map(x => `${x.sec?.toFixed(1)} с +${x.over} дБ`).join(', ')}`); }

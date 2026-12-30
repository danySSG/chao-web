// Живой режим без сети: поддельный сервер отвечает как скажем. Проверяет, что ответ
// модели от себя не звучит и не показывается, а реплика уходит на перевод записью.
//   node unit_live.mjs
import { makeVariant, noise, concat, utterance, b64, sleep, quiet, say, LOGS } from './common.mjs';
let sock; const sent = [];
class FakeWS {
  static OPEN = 1; constructor() { this.readyState = 1; this.bufferedAmount = 0; sock = this; FakeWS.n = (FakeWS.n || 0) + 1; setTimeout(() => this.onopen?.(), 5); }
  send(t) { const m = JSON.parse(t); sent.push(m); if (m.setup) { this.setup = m.setup; setTimeout(() => this.msg({ setupComplete: {} }), 5); } if (m.realtimeInput?.activityEnd) FakeWS.onEnd?.(this); }
  msg(o) { this.onmessage?.({ data: JSON.stringify(o) }); }
  close() { this.readyState = 3; }
}
globalThis.WebSocket = FakeWS;
const mod = await import(makeVariant('unit', {})); quiet();
const A = Buffer.alloc(4800).toString('base64');
const answer = (heard, out, { parts = 1 } = {}) => (ws) => setTimeout(() => {
  if (heard) ws.msg({ serverContent: { inputTranscription: { text: heard } } });
  ws.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] }, outputTranscription: { text: out } } });
  for (let i = 1; i < parts; i++) ws.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] } } });
  ws.msg({ serverContent: { generationComplete: true } }); ws.msg({ serverContent: { turnComplete: true } });
}, 30);
async function play(id, onEnd, { wait = 300, speech, then } = {}) {
  const r = { audio: 0, turns: [], suspects: [], silent: [] }; sent.length = 0; FakeWS.n = 0; FakeWS.onEnd = onEnd; LOGS.length = 0;
  const live = new mod.LiveSession({ onAudio: () => r.audio++, onTurn: (a, b) => r.turns.push([a, b]), onSuspect: (t, pcm) => r.suspects.push([t, pcm]), onSilentTurn: (t) => r.silent.push(t), onState() {}, onError: (e) => r.err = e });
  live.start(); await sleep(40);
  const a = speech || concat([noise(16000), utterance(id), noise(16000 * 2)]);
  for (let i = 0; i < a.length; i += 1600) { live.sendAudio(b64(a.slice(i, i + 1600))); }
  if (then) { await sleep(300); for (let i = 0; i < then.length; i += 1600) live.sendAudio(b64(then.slice(i, i + 1600))); }
  await sleep(wait); r.conns = FakeWS.n; r.starts = sent.filter(m => m.realtimeInput?.activityStart).length; r.ends = sent.filter(m => m.realtimeInput?.activityEnd).length; r.setup = sent.find(m => m.setup)?.setup; live.stop(); return r;
}
let bad = 0; const ok = (name, c, x) => { if (!c) bad++; say(`${c ? 'ок    ' : 'ПРОВАЛ'} ${name}${c ? '' : '  ' + JSON.stringify(x, (k, v) => (v instanceof Int16Array ? `pcm ${v.length}` : v)).slice(0, 300)}`); };
let r;
r = await play('a1', answer('Привет! Как дела?', 'Xin chào, bạn khỏe không?', { parts: 3 }));
ok('перевод звучит целиком и попадает в ленту', r.audio === 3 && r.turns.length === 1 && !r.suspects.length, r);
ok('одна реплика — одно начало и один конец', r.starts === 1 && r.ends === 1, r);
ok('серверный детектор речи выключен', r.setup.realtimeInputConfig?.automaticActivityDetection?.disabled === true, r.setup);
r = await play('c2', answer('Я хочу снять квартиру на месяц', 'Давайте поищем подходящие варианты.', { parts: 3 }));
ok('ответ от себя по-русски: не звучит, не в ленте, запись на перевод, чистая сессия', r.audio === 0 && !r.turns.length && r.suspects.length === 1 && r.suspects[0][1]?.length > 30000 && r.conns === 2, r);
r = await play('c15', answer('Алло, меня слышно?', 'Да.'));
ok('короткий ответ «Да.» на русский вопрос — тоже не перевод', r.audio === 0 && r.suspects.length === 1, r);
r = await play('b2', answer('Anh tên là gì?', 'Bạn tên là gì?'));
ok('повтор вьетнамской фразы по-вьетнамски — не перевод', r.audio === 0 && r.suspects.length === 1, r);
r = await play('b1', answer('Да', 'Да.'));
ok('«Dạ», записанное как «Да», → «Да» — перевод, звучит', r.audio === 1 && r.turns.length === 1, r);
r = await play('a1', answer('Привет! Как дела?', '<no speech detected>'));
ok('служебная пометка модели не звучит', r.audio === 0 && r.suspects.length === 1, r);
r = await play('a1', answer('', 'Xin chào!'));
ok('расшифровка не пришла — переводу верим', r.audio === 1 && r.turns.length === 1, r);
r = await play('a1', () => {}, { wait: 5600 });
ok('сервер молчит 5 с — запись на перевод другим путём, новая сессия', r.suspects.length === 1 && r.suspects[0][1] && r.conns === 2, r);
r = await play('a1', () => {}, { wait: 5600, speech: concat([noise(16000), utterance('a1'), noise(16000 * 1.35 | 0), utterance('a5'), noise(32000)]) });
ok('раздумье дольше порога: фраза перепроверяется целиком', r.suspects.length === 1 && r.suspects[0][1]?.length > (utterance('a1').length + utterance('a5').length) * 0.9, r);
r = await play('a1', (ws) => { answer('Привет! Как дела?', 'Xin chào, bạn khỏe không?')(ws); setTimeout(() => answer('', 'Извините, произошла системная ошибка.')(ws), 120); });
ok('лишний ход без реплики: не звучит и не в ленте', r.audio === 1 && r.turns.length === 1 && !r.suspects.length, r);
r = await play('d2', (ws) => { ws.msg({ serverContent: { inputTranscription: { text: 'Anh uống gì? Cà phê hay trà?' } } }); ws.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] }, outputTranscription: { text: 'Что вы будете' } } }); }, { wait: 4800 });
ok('перевод оборвался на полуслове — реплика переводится заново целиком', r.audio === 1 && r.suspects.length === 1 && r.suspects[0][1]?.length > 20000 && r.conns === 2, r);
{ // шумный рынок: голос всего на ~9 дБ громче гула
  const { street } = await import('./roles.mjs'), loud = (id) => { const a = concat([noise(48000), utterance(id), noise(48000)]); return street(a, id, 1); };
  r = await play('c10', answer('thịt tôi thật tối', 'Я очень смуглый.'), { speech: loud('c10') });
  ok('шумно, коротко, «расслышан» вьетнамский — не звучит, проверка по записи', r.audio === 0 && !r.turns.length && r.suspects.length === 1 && r.suspects[0][1]?.length > 10000, r);
  r = await play('a3', answer('Как тебя зовут?', 'Bạn tên là gì?'), { speech: loud('a3') });
  ok('шумно, но расслышан русский — звучит сразу', r.audio === 1 && r.turns.length === 1 && !r.suspects.length, r);
}
{ // «ход завершён» первой реплики приходит уже после конца второй, а на вторую сервер не отвечает
  let k = 0;
  r = await play('a1', (ws) => { if (k++) return; answer('Привет! Как дела?', 'Xin chào, bạn khỏe không?')(ws);
    const real = ws.msg.bind(ws); ws.msg = (o) => (o.serverContent?.turnComplete ? setTimeout(() => real(o), 400) : real(o)); }, { wait: 6200, then: concat([utterance('a5'), noise(32000)]) });
  ok('опоздавшее «ход завершён» не снимает новую реплику с контроля', r.turns.length === 1 && r.suspects.length === 1 && r.suspects[0][1]?.length > utterance('a5').length * 0.9, r);
}
r = await play('a1', (ws) => setTimeout(() => { ws.readyState = 3; ws.onclose?.({ code: 1006, reason: '' }); }, 60), { wait: 900 });
ok('связь оборвалась до ответа: реплика не потеряна, переведена по записи', r.suspects.length === 1 && r.suspects[0][1]?.length > 20000 && r.conns === 2, r);
r = await play('', () => {}, { speech: noise(16000 * 10) });
ok('тишина: на сервер не ушло ничего', r.starts === 0 && !sent.some(m => m.realtimeInput?.audio), r);
say(bad ? `ПРОВАЛОВ: ${bad}` : 'все проверки прошли'); process.exit(bad ? 1 : 0);

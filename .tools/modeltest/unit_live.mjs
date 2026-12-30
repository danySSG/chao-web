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
async function play(id, onEnd, { wait = 300, speech, then, script, found = false } = {}) {
  const r = { audio: 0, turns: [], suspects: [], silent: [] }; sent.length = 0; FakeWS.n = 0; FakeWS.onEnd = onEnd; LOGS.length = 0;
  const live = new mod.LiveSession({ onAudio: () => r.audio++, onTurn: (a, b) => r.turns.push([a, b]), onSuspect: async (t, pcm, o) => { r.suspects.push([t, pcm, o]); return found; }, onInterrupted: () => { r.cut = (r.cut || 0) + 1; }, onSilentTurn: (t) => r.silent.push(t), onState() {}, onError: (e) => r.err = e });
  live.start(); await sleep(40);
  if (script) await script(live, r);
  const a = script ? new Int16Array(0) : speech || concat([noise(16000), utterance(id), noise(16000 * 2)]);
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
r = await play('j6', answer('Да', 'Да.'));
ok('«Dạ», записанное как «Да», → «Да» — перевод, звучит', r.audio === 1 && r.turns.length === 1, r);
r = await play('a1', answer('Привет! Как дела?', '<no speech detected>'));
ok('служебная пометка модели не звучит, сессия та же', r.audio === 0 && r.suspects.length === 1 && r.conns === 1, r);
r = await play('g6', (ws) => { const au = { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] } }; ws.msg({ serverContent: { inputTranscription: { text: 'Можно подешевле?' } } }); ws.msg({ serverContent: { ...au, outputTranscription: { text: '{pau' } } }); ws.msg({ serverContent: { ...au, outputTranscription: { text: 'se} Có thể' } } }); ws.msg({ serverContent: { ...au, outputTranscription: { text: ' bớt không ạ?' } } }); ws.msg({ serverContent: { generationComplete: true } }); ws.msg({ serverContent: { turnComplete: true } }); });
ok('пометка {pause} перед переводом: перевод звучит, в ленте без пометки', r.audio === 3 && r.turns.length === 1 && r.turns[0][1] === 'Có thể bớt không ạ?' && !r.suspects.length, r);
r = await play('a1', answer('', 'Xin chào!'));
ok('расшифровка не пришла — переводу верим', r.audio === 1 && r.turns.length === 1, r);
r = await play('a1', () => {}, { wait: 5600 });
ok('сервер молчит 5 с — запись на проверку другим путём', r.suspects.length === 1 && r.suspects[0][1] && r.suspects[0][2]?.unsure, r);
r = await play('a1', () => {}, { wait: 5600, speech: concat([noise(16000), utterance('a1'), noise(16000 * 1.35 | 0), utterance('a5'), noise(32000)]) });
ok('раздумье дольше порога: фраза перепроверяется целиком', r.suspects.length === 1 && r.suspects[0][1]?.length > (utterance('a1').length + utterance('a5').length) * 0.9, r);
r = await play('a1', (ws) => { answer('Привет! Как дела?', 'Xin chào, bạn khỏe không?')(ws); setTimeout(() => answer('', 'Извините, произошла системная ошибка.')(ws), 120); });
ok('лишний ход без реплики: не звучит и не в ленте', r.audio === 1 && r.turns.length === 1 && !r.suspects.length, r);
r = await play('d2', (ws) => { ws.msg({ serverContent: { inputTranscription: { text: 'Anh uống gì? Cà phê hay trà?' } } }); ws.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] }, outputTranscription: { text: 'Что вы будете' } } }); }, { wait: 4800 });
r.suspects = r.suspects.filter(x => !x[2]?.missed);
ok('перевод оборвался на полуслове — реплика переводится заново целиком', r.audio === 1 && r.suspects.length === 1 && r.suspects[0][1]?.length > 20000 && r.conns === 2, r);
{ // шумный рынок: голос всего на ~9 дБ громче гула
  const { street } = await import('./roles.mjs'), loud = (id) => { const a = concat([noise(48000), utterance(id), noise(48000)]); return street(a, id, 1); };
  r = await play('c10', answer('thịt tôi thật tối', 'Я очень смуглый.'), { speech: loud('c10') });
  ok('шумно, коротко, «расслышан» вьетнамский — не звучит, проверка по записи', r.audio === 0 && !r.turns.length && r.suspects.length === 1 && r.suspects[0][1]?.length > 10000, r);
  r = await play('a3', answer('Как тебя зовут?', 'Bạn tên là gì?'), { speech: loud('a3') });
  ok('шумно, но расслышан русский — звучит сразу', r.audio === 1 && r.turns.length === 1 && r.suspects.every(x => x[2]?.missed), r);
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
// --- 31.12: очерёдность реплик
const { SOUND } = await import('./wild.mjs'), U = utterance, gap = (ms) => noise(ms * 16), feed = (live, a) => { for (let i = 0; i < a.length; i += 1600) live.sendAudio(b64(a.slice(i, i + 1600))); };
const say2 = (a, ms, b) => concat([noise(48000), U(a), gap(ms), U(b), noise(32000)]);
r = await play('', answer('Сколько?', 'Bao nhiêu?'), { speech: say2('j5', 500, 'j9') });
ok('двое в одной реплике, расслышан один: не звучит, запись целиком на перевод, сессия та же', r.audio === 0 && !r.turns.length && r.suspects.length === 1 && r.suspects[0][1]?.length > 24000 && r.conns === 1, r);
ok('…перевод живой модели остаётся про запас', r.suspects[0]?.[2]?.spare?.text === 'Bao nhiêu?', r.suspects[0]?.[2]);
r = await play('', answer('Привет! Я Миша, я из России, живу в Дананге уже год.', 'Xin chào! Tôi là Misha, tôi đến từ Nga, sống ở Đà Nẵng được một năm rồi.'), { speech: concat([noise(48000), U('c3'), noise(32000)]) });
ok('один человек с паузами внутри — обычный перевод', r.audio === 1 && r.turns.length === 1 && !r.suspects.length, r);
r = await play('', answer('Пойдём сегодня гулять?', 'Hôm nay mình đi dạo nhé?'), { speech: say2('f3', 400, 'j7') });
ok('после вопроса прозвучало короткое «Không»: вопрос звучит сразу, ответ второго ищем по записи', r.audio === 1 && r.turns.length === 1 && r.suspects.length === 1 && r.suspects[0][2]?.missed === 'ru', r);
r = await play('p1a', answer('Mấy chai nước lớn này thường bán ba mươi nghìn một chai, nhưng nếu anh lấy cả thùng', 'Эти бутылки обычно bán ba mươi nghìn một chai, но если nếu anh lấy cả thùng возьмёте ящик'));
ok('смесь двух языков: в ленту не попадает, запись на перевод', !r.turns.length && r.suspects.length === 1 && r.cut === 1, r);
{ let k = 0; // перевод начала пошёл, а человек продолжил фразу
  r = await play('', (ws) => { if (k++) { answer('И можно ли расплатиться картой?', 'Có thể thanh toán bằng thẻ không ạ?')(ws); return; }
    ws.msg({ serverContent: { inputTranscription: { text: 'Подскажите, сколько стоит такси до аэропорта?' } } });
    ws.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] }, outputTranscription: { text: 'Cho em hỏi, taxi' } } });
    setTimeout(() => { ws.msg({ serverContent: { interrupted: true } }); ws.msg({ serverContent: { turnComplete: true } }); }, 20); },
    { speech: concat([noise(48000), U('p2a'), noise(20800)]), then: concat([U('p2b'), noise(32000)]) });
  ok('фразу продолжили поверх начатого перевода: вся целиком — на перевод, обрывка в ленте нет', !r.turns.length && r.suspects.length === 1 && r.suspects[0][1]?.length > (U('p2a').length + U('p2b').length) && /такси.*картой/.test(r.suspects[0][0]), r); }
{ let k = 0; // перебили ответ, который уже отдан на перевод по записи
  const au = (t) => ({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] }, outputTranscription: { text: t } }), stop = (ws, ms) => setTimeout(() => { ws.msg({ serverContent: { interrupted: true } }); ws.msg({ serverContent: { turnComplete: true } }); }, ms);
  r = await play('', (ws) => { k++;
    if (k === 1) { ws.msg({ serverContent: { inputTranscription: { text: 'Подскажите, сколько стоит такси до аэропорта?' } } }); ws.msg({ serverContent: au('Cho em hỏi, taxi') }); stop(ws, 20); }
    else if (k === 2) { ws.msg({ serverContent: { inputTranscription: { text: 'И можно ли расплатиться картой?' } } }); ws.msg({ serverContent: au('Có thể thanh toán') }); stop(ws, 20); }
    else answer('Как тебя зовут?', 'Bạn tên là gì?')(ws); },
    { script: async (live) => { feed(live, concat([noise(48000), U('p2a'), noise(20800)])); await sleep(100); feed(live, concat([U('p2b'), noise(20800)])); await sleep(100); feed(live, concat([U('a3'), noise(20800)])); } });
  ok('перебит ответ, уже отданный на перевод: второй раз не переводится', r.suspects.length === 1 && r.turns.length === 1, r); }
r = await play('g6', (ws) => { ws.msg({ serverContent: { inputTranscription: { text: 'Можно подешевле?' } } }); for (let i = 0; i < 14; i++) ws.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] } } }); ws.msg({ serverContent: { generationComplete: true } }); ws.msg({ serverContent: { turnComplete: true } }); });
ok('голос без текста: звучит, а текст добавляется в ленту молча', r.audio === 14 && r.suspects.length === 1 && r.suspects[0][2]?.mute, r);
r = await play('', () => {}, { speech: concat([noise(48000), SOUND.мотоцикл(), noise(48000)]), wait: 5600 });
ok('мотоцикл: ни карточки, ни новой сессии, ни запроса', !r.suspects.length && r.conns === 1, r);
r = await play('', () => {}, { speech: concat([noise(48000), SOUND.музыка(), noise(48000)]), wait: 5600 });
ok('музыка: проверка по записи, сессия та же', r.suspects.length === 1 && r.suspects[0][2]?.unsure && r.conns === 1, r);
r = await play('a1', () => {}, { wait: 6200, found: true });
ok('сервер завис на настоящей речи: перевод по записи и новая сессия', r.suspects.length === 1 && r.conns === 2, r);
r = await play('', (ws) => { ws.msg({ serverContent: { inputTranscription: { text: 'Как тебя зовут?' } } }); ws.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: A } }] }, outputTranscription: { text: 'Bạn tên là gì?' } } }); ws.msg({ serverContent: { generationComplete: true } }); }, { speech: concat([noise(16000), U('a3'), noise(32000)]) });
ok('текст в ленте сразу, не дожидаясь конца озвучки', r.turns.length === 1, r);
{ // связь поднимается 6 с, а человек уже говорит 20 с
  const real = FakeWS.prototype.send; FakeWS.prototype.send = function (t) { const m = JSON.parse(t); if (m.setup) { this.setup = m.setup; sent.push(m); setTimeout(() => this.msg({ setupComplete: {} }), 600); return; } real.call(this, t); };
  r = await play('', () => {}, { speech: concat([noise(16000), U('l1'), noise(32000)]), wait: 900 });
  ok('связи не было, пока говорили: реплика целиком по записи, обрывок серверу не ушёл', r.suspects.length === 1 && r.suspects[0][1]?.length > U('l1').length * 0.95 && r.starts === 0, r);
  FakeWS.prototype.send = real; }
r = await play('', () => {}, { script: async (live) => { const a = concat([noise(16000), U('l1'), noise(32000)]); feed(live, a.slice(0, 160000)); sock.readyState = 3; sock.onclose({ code: 1006, reason: '' }); await sleep(700); feed(live, a.slice(160000)); }, wait: 300 });
ok('связь оборвалась посреди реплики: переведена целиком, хвост в новую сессию не ушёл', r.suspects.length === 1 && r.suspects[0][1]?.length > U('l1').length * 0.95 && r.starts === 1, r);
{ // собеседник ответил, не дослушав перевод: 1.5 с тишины под громкий динамик, потом его речь
  const over = (echo) => async (live) => { feed(live, noise(48000)); live.lastOut = 'Mật khẩu wifi là gì vậy ạ?'; live.pause(); const a = concat([echo ? U('b7').slice(0, 24000).map(x => x / 4) : noise(24000), U('d7')]);
    for (let i = 0; i < a.length; i += 1600) { const t = i / 16; if (t < 2000) live.overhear(b64(a.slice(i, i + 1600)), 1); else if (t < 2400) live.overhear(b64(a.slice(i, i + 1600)), t < 2150 ? 0 : -1); else { if (t < 2500) live.resume(); live.sendAudio(b64(a.slice(i, i + 1600))); } } feed(live, noise(32000)); };
  r = await play('', answer('Em không biết nữa, để em hỏi lại nha.', 'Я не знаю, сейчас спрошу.'), { script: over(false) });
  ok('ответ поверх перевода, эха нет: ни слова не потеряно, обычный путь', r.turns.length === 1 && !r.suspects.length && sent.filter(m => m.realtimeInput?.audio).reduce((n, m) => n + m.realtimeInput.audio.data.length * 3 / 8, 0) > U('d7').length, r);
  r = await play('', answer('lại nha', 'Повторите, пожалуйста.'), { script: over(true) });
  ok('то же, но динамик слышен микрофону: обрывок не переводится, запись с подсказкой — обычной модели', !r.turns.length && r.audio === 0 && r.suspects.length === 1 && /Mật khẩu/.test(r.suspects[0][2]?.voice) && r.suspects[0][1]?.length > U('d7').length, r);
  r = await play('', answer('Mật khẩu wifi là gì vậy', 'Какой пароль от вайфая?'), { script: over(false) });
  ok('поверх перевода услышан он сам — не звучит и не в ленте', !r.turns.length && r.audio === 0 && !r.suspects.length, r); }
say(bad ? `ПРОВАЛОВ: ${bad}` : 'все проверки прошли'); process.exit(bad ? 1 : 0);

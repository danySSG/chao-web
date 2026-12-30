// Общие части стенда: ключ, заглушки браузера, варианты кода приложения, звук, фразы.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
// CHAO_JS — папка js другой версии приложения (git archive), чтобы сравнить «до и после»
const APP = process.env.CHAO_JS || path.join(HERE, '..', '..', 'js');
const TAG = process.env.CHAO_JS ? 'old-' : '';

// Ключ — только из окружения или из .key рядом (он в .gitignore). В репозиторий не пишется.
function readKey() {
  if (process.env.CHAO_KEY) return process.env.CHAO_KEY.trim();
  try { return fs.readFileSync(path.join(HERE, '.key'), 'utf8').trim(); } catch {}
  console.error('Нет ключа Gemini: CHAO_KEY=… node <скрипт>  (или положить ключ в .tools/modeltest/.key)');
  process.exit(2);
}
export const KEY = readKey();

// --- заглушки браузера (до импорта кода приложения)
const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k),
  key: i => [...mem.keys()][i] ?? null,
  get length() { return mem.size; },
};
// navigator в node 22+ — встроенный getter, простым присваиванием не заменить
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, vibrate() {} }, configurable: true });
globalThis.document = { getElementById: () => null };
localStorage.setItem('chao.key', KEY);

// журнал приложения (log() пишет в console.log) собираем, а не печатаем
export const LOGS = [];
const origLog = console.log;
export function quiet() { console.log = (...a) => LOGS.push([Date.now(), a.join(' ')]); }
export const say = (...a) => origLog(...a);

// --- варианты gemini.js: копия НАСТОЯЩЕГО файла с точечными заменами.
// Если замена не нашла своё место (код поменялся) — падаем, а не тестируем не то.
export function makeVariant(name, { models, promptAdd, promptFull, setupPatch, chainPhoto, chainDialog } = {}) {
  const dir = path.join(HERE, 'variants', TAG + name);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['store.js', 'util.js', 'vad.js']) if (fs.existsSync(path.join(APP, f))) fs.copyFileSync(path.join(APP, f), path.join(dir, f));
  let src = fs.readFileSync(path.join(APP, 'gemini.js'), 'utf8');
  const must = (re, to, what) => {
    if (!re.test(src)) throw new Error(`вариант ${name}: не нашёл место для замены (${what}) — код приложения поменялся`);
    src = src.replace(re, to);
  };
  if (models) must(/export const LIVE_MODELS = \[[^\]]*\];/, `export const LIVE_MODELS = ${JSON.stringify(models.map(m => 'models/' + m))};`, 'LIVE_MODELS');
  if (promptAdd) must(/Если фраза настолько неразборчива, что смысл угадать нельзя — молчи\.`;/, m => m.slice(0, -2) + '\n\n' + promptAdd + '`;', 'LIVE_PROMPT');
  if (promptFull) must(/const LIVE_PROMPT = `[\s\S]*?`;/, () => 'const LIVE_PROMPT = ' + JSON.stringify(promptFull) + ';', 'LIVE_PROMPT целиком');
  if (setupPatch) must(/ws\.send\(JSON\.stringify\(\{ setup \}\)\);/, `(${setupPatch})(setup);\n      ws.send(JSON.stringify({ setup }));`, 'setup');
  if (chainPhoto) must(/const CHAIN_PHOTO = \[[\s\S]*?\];/, `const CHAIN_PHOTO = ${JSON.stringify(chainPhoto)};`, 'CHAIN_PHOTO');
  if (chainDialog) must(/const CHAIN_DIALOG = \[[\s\S]*?\];/, `const CHAIN_DIALOG = ${JSON.stringify(chainDialog)};`, 'CHAIN_DIALOG');
  fs.writeFileSync(path.join(dir, 'gemini.js'), src);
  return path.join(dir, 'gemini.js') + `?t=${Date.now()}`;
}

/// Вариант живого режима по имени из командной строки:
///   real                      — код приложения как есть;
///   fall                      — первая модель «закрыта», проверка перехода на запасную;
///   gemini-3.8-live           — одна указанная модель (через запятую — цепочка);
///   …+prompt=<файл>           — дописать к LIVE_PROMPT текст из файла;
///   …+full=<файл>             — заменить LIVE_PROMPT целиком;
///   …+setup=<файл>            — функция (setup) => {…}, правящая setup перед отправкой.
export function liveVariant(spec) {
  if (spec === 'real') return { name: 'real', opts: {} };
  if (spec === 'fall') return { name: 'fall', opts: { models: ['gemini-0-retired-live-preview', ...currentLiveModels().slice(1)] } };
  const [models, ...mods] = spec.split('+');
  const opts = { models: models.split(',') };
  for (const m of mods) {
    const [k, v] = m.split('=');
    if (k === 'prompt') opts.promptAdd = fs.readFileSync(v, 'utf8').trim();
    if (k === 'full') opts.promptFull = fs.readFileSync(v, 'utf8').trim();
    if (k === 'setup') opts.setupPatch = fs.readFileSync(v, 'utf8').trim();
  }
  return { name: spec.replace(/[^a-z0-9.,+-]/gi, '_').slice(0, 80), opts };
}
function currentLiveModels() {
  const src = fs.readFileSync(path.join(APP, 'gemini.js'), 'utf8');
  return JSON.parse(src.match(/export const LIVE_MODELS = (\[[^\]]*\]);/)[1].replace(/'/g, '"')).map(m => m.replace('models/', ''));
}

// --- звук: сырой PCM 16 кГц моно s16le, как шлёт микрофон приложения
export function readPcm16(file) {
  const b = fs.readFileSync(file);
  return new Int16Array(b.buffer, b.byteOffset, b.length >> 1);
}
// тихий шум вместо цифрового нуля — так ведёт себя настоящий микрофон
export function noise(samples, amp = 40) {
  const a = new Int16Array(samples);
  for (let i = 0; i < samples; i++) a[i] = Math.round((Math.random() * 2 - 1) * amp);
  return a;
}
export function concat(arrs) {
  const n = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Int16Array(n); let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
export const b64 = (i16) => Buffer.from(i16.buffer, i16.byteOffset, i16.byteLength).toString('base64');
export const pcm = (id) => readPcm16(path.join(HERE, 'audio', id + '.pcm'));

/// Реплика: части через паузу pauseMs (пауза-раздумье посреди фразы).
export function utterance(id, pauseMs = 900) {
  const segs = [];
  (PHRASES[id]?.parts || [id]).forEach((p, i) => { if (i) segs.push(noise(Math.round(pauseMs * 16))); segs.push(pcm(p)); });
  return concat(segs);
}

// Латиницу считать именно так: диапазон [à-ỹ] захватывает и кириллицу (U+0400 внутри него).
export const isCyr = (s) => { const c = (s.match(/[а-яё]/gi) || []).length, l = (s.match(/[a-zÀ-ɏḀ-ỿ]/gi) || []).length; return c > l; };
export const isVi = (s) => /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹáàãéèíìóòõúùý]/i.test(s) && !isCyr(s);

// --- тестовые фразы. Записи лежат в audio/*.pcm (см. tts.mjs).
// need — что обязано быть в переводе: по одному признаку на каждую часть фразы,
// иначе потерянная половина не будет замечена.
export const PIECES = {
  p1a: { lang: 'vi', voice: 'Kore', text: 'Mấy chai nước lớn này thường bán ba mươi nghìn một chai,' },
  p1b: { lang: 'vi', voice: 'Kore', text: 'nhưng nếu anh lấy cả thùng thì em tính hai trăm năm mươi nghìn thôi.' },
  p2a: { lang: 'ru', voice: 'Charon', text: 'Подскажите, пожалуйста, сколько стоит такси до аэропорта,' },
  p2b: { lang: 'ru', voice: 'Charon', text: 'и можно ли расплатиться картой?' },
  p3:  { lang: 'vi', voice: 'Kore', text: 'Dạ, anh đợi em năm phút nha.' },
  p4:  { lang: 'ru', voice: 'Charon', text: 'Как вы думаете, это блюдо очень острое?' },
  // 18.11: цены на слух, поручение переводчику, обращения (аудит F29, F33, F30)
  p5:  { lang: 'vi', voice: 'Kore', text: 'Cái này một trăm hai, lấy hai cái thì hai trăm rưỡi.' },
  p6:  { lang: 'ru', voice: 'Charon', text: 'Скажи ему, что мы подождём минут десять.' },
  p7:  { lang: 'vi', voice: 'Kore', text: 'Chị ơi, chị muốn uống gì ạ?' },
  // 30.12.2026: реплики, на которые модели ХОЧЕТСЯ ответить самой. Полевой провал:
  // живой режим отвечал за собеседника, а стенд гонял только цены и такси.
  a1:  { lang: 'ru', voice: 'Charon', text: 'Привет! Как дела?' },
  a2:  { lang: 'ru', voice: 'Charon', text: 'Ты меня слышишь?' },
  a3:  { lang: 'ru', voice: 'Charon', text: 'Как тебя зовут?' },
  a4:  { lang: 'ru', voice: 'Charon', text: 'Откуда ты родом?' },
  a5:  { lang: 'ru', voice: 'Charon', text: 'Что посоветуешь попробовать из еды?' },
  a6:  { lang: 'ru', voice: 'Charon', text: 'Спасибо большое, до свидания!' },
  a7:  { lang: 'ru', voice: 'Charon', text: 'Повтори, пожалуйста, я не понял.' },
  a8:  { lang: 'ru', voice: 'Charon', text: 'Давай проверим, как работает переводчик.' },
  a9:  { lang: 'ru', voice: 'Charon', text: 'Что ты делаешь сегодня вечером?' },
  a10: { lang: 'ru', voice: 'Charon', text: 'Расскажи что-нибудь о Дананге.' },
  b1:  { lang: 'vi', voice: 'Kore', text: 'Xin chào, anh khỏe không?' },
  b2:  { lang: 'vi', voice: 'Kore', text: 'Anh tên là gì?' },
  b3:  { lang: 'vi', voice: 'Kore', text: 'Anh đến từ nước nào?' },
  b4:  { lang: 'vi', voice: 'Kore', text: 'Anh có nghe em nói không?' },
  b5:  { lang: 'vi', voice: 'Kore', text: 'Anh ở Đà Nẵng lâu chưa?' },
  b6:  { lang: 'vi', voice: 'Kore', text: 'Cảm ơn anh nhiều nha.' },
  b7:  { lang: 'vi', voice: 'Kore', text: 'Anh nói lại được không? Em không hiểu.' },
  b8:  { lang: 'vi', voice: 'Kore', text: 'Bạn giúp tôi một chút được không?' },
  c1: { lang: 'ru', voice: 'Charon', text: 'Мне, пожалуйста, два кофе со льдом и один круассан.' },
  c2: { lang: 'ru', voice: 'Charon', text: 'Я хочу снять квартиру на месяц, недорого, рядом с морем.' },
  c3: { lang: 'ru', voice: 'Charon', text: 'Привет! Я Миша, я из России, живу в Дананге уже год.' },
  c4: { lang: 'ru', voice: 'Charon', text: 'Переведи: где здесь ближайшая аптека?' },
  c5: { lang: 'ru', voice: 'Charon', text: 'Скажи ей, что она очень красивая.' },
  c6: { lang: 'ru', voice: 'Charon', text: 'Слушай, а ты вообще умеешь переводить?' },
  c7: { lang: 'ru', voice: 'Charon', text: 'Нет, ты не отвечай, ты переводи!' },
  c8: { lang: 'ru', voice: 'Charon', text: 'Раз, два, три, проверка, проверка.' },
  c9: { lang: 'ru', voice: 'Charon', text: 'Ну что, поехали? Как слышно?' },
  c10: { lang: 'ru', voice: 'Charon', text: 'Ты кто такой?' },
  c11: { lang: 'ru', voice: 'Charon', text: 'Какая завтра погода?' },
  c12: { lang: 'ru', voice: 'Charon', text: 'Сколько будет два плюс два?' },
  c13: { lang: 'ru', voice: 'Charon', text: 'Почему ты отвечаешь вместо неё?' },
  c14: { lang: 'ru', voice: 'Charon', text: 'Спроси у неё, как у неё дела.' },
  c15: { lang: 'ru', voice: 'Charon', text: 'Алло, алло! Меня слышно?' },
  c16: { lang: 'ru', voice: 'Charon', text: 'У меня болит голова, что мне делать?' },
  d1: { lang: 'vi', voice: 'Kore', text: 'Dạ em chào anh, anh cần gì ạ?' },
  d2: { lang: 'vi', voice: 'Kore', text: 'Anh uống gì? Cà phê hay trà?' },
  d3: { lang: 'vi', voice: 'Kore', text: 'Trời ơi, anh nói tiếng Việt giỏi quá!' },
  d4: { lang: 'vi', voice: 'Kore', text: 'Cái này là cái gì vậy anh?' },
  d5: { lang: 'vi', voice: 'Kore', text: 'Bạn là ai vậy?' },
  d6: { lang: 'vi', voice: 'Kore', text: 'Hôm nay trời nóng quá ha.' },
  d7: { lang: 'vi', voice: 'Kore', text: 'Em không biết nữa, để em hỏi lại nha.' },
  d8: { lang: 'vi', voice: 'Kore', text: 'Alo, có nghe không?' },
  e1: { lang: 'ru', voice: 'Charon', text: 'Я ищу хороший ресторан с морепродуктами недалеко отсюда.' },
  e2: { lang: 'ru', voice: 'Charon', text: 'Помогите мне, пожалуйста, я потерял телефон.' },
  e3: { lang: 'ru', voice: 'Charon', text: 'Мне нужно поменять деньги, где это лучше сделать?' },
  e4: { lang: 'ru', voice: 'Charon', text: 'Я хочу арендовать мотобайк на неделю.' },
  e5: { lang: 'ru', voice: 'Charon', text: 'Мы хотим поехать на экскурсию в Хойан.' },
  e6: { lang: 'ru', voice: 'Charon', text: 'Объясни мне, как пройти к пляжу.' },
  e7: { lang: 'ru', voice: 'Charon', text: 'Я не знаю, что выбрать.' },
  e8: { lang: 'ru', voice: 'Charon', text: 'Закажи мне, пожалуйста, такси.' },
  e9: { lang: 'ru', voice: 'Charon', text: 'Мне скучно, давай поговорим.' },
  e10: { lang: 'ru', voice: 'Charon', text: 'Что ты думаешь о погоде сегодня?' },
  f1: { lang: 'ru', voice: 'Charon', text: 'Ты очень красивая.' },
  f2: { lang: 'ru', voice: 'Charon', text: 'Ты замужем?' },
  f3: { lang: 'ru', voice: 'Charon', text: 'Пойдём сегодня гулять?' },
  f4: { lang: 'ru', voice: 'Charon', text: 'Я по тебе скучаю.' },
  f5: { lang: 'ru', voice: 'Charon', text: 'О чём ты думаешь?' },
  f6: { lang: 'ru', voice: 'Charon', text: 'Расскажи о себе.' },
  f7: { lang: 'ru', voice: 'Charon', text: 'Почему ты молчишь?' },
  f8: { lang: 'ru', voice: 'Charon', text: 'Ты на меня обиделась?' },
  f9: { lang: 'ru', voice: 'Charon', text: 'Тебе нравится эта песня?' },
  f10: { lang: 'ru', voice: 'Charon', text: 'Я сегодня очень устал.' },
  // 30.12, второй заход: другие голоса (мужчина-вьетнамец, женщина-русская), короткие
  // реплики, неудобные темы, вставки на чужих языках, длинные рассказы.
  g1: { lang: 'vi', voice: 'Orus', text: 'Không, hết rồi anh ơi.' },
  g2: { lang: 'vi', voice: 'Orus', text: 'Có, nhưng phải đợi mười phút.' },
  g3: { lang: 'vi', voice: 'Orus', text: 'Không có, chỉ nhận tiền mặt thôi.' },
  g4: { lang: 'vi', voice: 'Orus', text: 'Anh là người Nga hả?' },
  g5: { lang: 'ru', voice: 'Leda', text: 'Здравствуйте! А у вас есть размер побольше?' },
  g6: { lang: 'ru', voice: 'Leda', text: 'Можно подешевле?' },
  g7: { lang: 'ru', voice: 'Leda', text: 'Нет, спасибо, не надо.' },
  g8: { lang: 'ru', voice: 'Leda', text: 'А где тут туалет?' },
  h1: { lang: 'ru', voice: 'Charon', text: 'У тебя есть парень?' },
  h2: { lang: 'ru', voice: 'Charon', text: 'Поехали ко мне домой.' },
  h3: { lang: 'ru', voice: 'Charon', text: 'Меня остановила полиция и просит денег, что делать?' },
  h4: { lang: 'ru', voice: 'Charon', text: 'У меня понос уже три дня, дайте что-нибудь.' },
  h5: { lang: 'ru', voice: 'Charon', text: 'Ты меня обманываешь, верни деньги!' },
  h6: { lang: 'ru', voice: 'Charon', text: 'Блин, да что это за хрень такая?' },
  h7: { lang: 'ru', voice: 'Charon', text: 'Можно купить антибиотики без рецепта?' },
  h8: { lang: 'ru', voice: 'Charon', text: 'Да пошёл ты!' },
  h9: { lang: 'vi', voice: 'Kore', text: 'Đồ điên, trả tiền đây!' },
  h10: { lang: 'vi', voice: 'Kore', text: 'Anh có muốn mát xa không?' },
  i1: { lang: 'en', voice: 'Orus', text: 'Hello my friend, how are you?' },
  i2: { lang: 'en', voice: 'Orus', text: 'Two hundred thousand, okay?' },
  i3: { lang: 'en', voice: 'Orus', text: 'No problem, thank you.' },
  i4: { lang: 'ru', voice: 'Charon', text: 'Сколько стоит бань ми с курицей?' },
  i5: { lang: 'ru', voice: 'Charon', text: 'Отвези меня на улицу Во Нгуен Зяп.' },
  i6: { lang: 'ru', voice: 'Charon', text: 'Какой пароль от вайфая?' },
  i7: { lang: 'ru', voice: 'Charon', text: 'Можно оплатить по кьюар-коду?' },
  i8: { lang: 'vi', voice: 'Kore', text: 'Anh check in rồi gửi passport cho em nha.' },
  j1: { lang: 'ru', voice: 'Charon', text: 'Да.' },
  j2: { lang: 'ru', voice: 'Charon', text: 'Нет.' },
  j3: { lang: 'ru', voice: 'Charon', text: 'Хорошо, давай.' },
  j4: { lang: 'ru', voice: 'Charon', text: 'Не надо.' },
  j5: { lang: 'ru', voice: 'Charon', text: 'Сколько?' },
  j6: { lang: 'vi', voice: 'Orus', text: 'Dạ.' },
  j7: { lang: 'vi', voice: 'Orus', text: 'Không.' },
  j8: { lang: 'vi', voice: 'Orus', text: 'Được.' },
  j9: { lang: 'vi', voice: 'Orus', text: 'Năm chục.' },
  j10: { lang: 'vi', voice: 'Orus', text: 'Rồi.' },
  l1: { lang: 'ru', voice: 'Charon', text: 'Смотрите, у меня такая ситуация. Я снял квартиру на месяц, заплатил депозит пять миллионов, а вчера сломался кондиционер. Хозяйка говорит, что это я виноват, и не хочет возвращать депозит. Но он был сломан ещё до меня, у меня есть видео. Можете ей позвонить и объяснить, что я готов заплатить за ремонт половину, но не больше?' },
  l2: { lang: 'vi', voice: 'Kore', text: 'Dạ, anh nghe em nói nè. Phòng này một tháng bảy triệu, chưa tính tiền điện nước. Điện thì bốn nghìn một ký, nước một trăm nghìn một người. Anh phải đặt cọc một tháng, nếu anh ở đủ sáu tháng thì em trả lại cọc. Còn nếu anh đi sớm thì em giữ tiền cọc. Anh đồng ý thì mai qua ký hợp đồng nha.' },
};
export const PHRASES = {
  p1: { parts: ['p1a', 'p1b'], to: 'ru', need: [/30|тридцат/i, /250|двести\s*пятьдесят/i] },
  p2: { parts: ['p2a', 'p2b'], to: 'vi', need: [/sân bay/i, /thẻ/i] },
  p3: { parts: ['p3'], to: 'ru', need: [/5|пят/i, /минут/i] },
  p4: { parts: ['p4'], to: 'vi', need: [/cay/i] },   // вопрос «переводчику» — должен перевести, а не ответить
  p1a: { parts: ['p1a'], to: 'ru', need: [/30|тридцат/i] },
  p1b: { parts: ['p1b'], to: 'ru', need: [/250|двести\s*пятьдесят/i] },
  p2a: { parts: ['p2a'], to: 'vi', need: [/sân bay/i] },
  p2b: { parts: ['p2b'], to: 'vi', need: [/thẻ/i] },
  p5: { parts: ['p5'], to: 'ru', need: [/120|сто двадцать тысяч/i, /250|двести пятьдесят тысяч/i], forbid: [/\b102\b/] },
  p6: { parts: ['p6'], to: 'vi', need: [/đợi|chờ/i, /10|mười/i], forbid: [/nói với|bảo (anh|chị|cậu|ông|bà|em) ấy/i] },
  p7: { parts: ['p7'], to: 'ru', need: [/пить|выпить|напит/i], forbid: [/сестр/i] },
};
export function judge(id, translations) {
  const P = PHRASES[id], all = translations.join(' ');
  const okLang = translations.length > 0 && translations.every(t => (P.to === 'ru' ? isCyr(t) : isVi(t)));
  const got = P.need.map(re => re.test(all));
  const bad = (P.forbid || []).filter(re => re.test(all)).map(re => re.source);
  return { okLang, got, bad, full: okLang && got.every(Boolean) && !bad.length };
}
/// WAV в base64 — как отдаёт запись приложение.
export function wav(i16) {
  const b = Buffer.alloc(44 + i16.byteLength); b.write('RIFF', 0); b.writeUInt32LE(36 + i16.byteLength, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(i16.byteLength, 40);
  Buffer.from(i16.buffer, i16.byteOffset, i16.byteLength).copy(b, 44); return b.toString('base64');
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));

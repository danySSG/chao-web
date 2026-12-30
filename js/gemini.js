// Клиент Gemini: REST-цепочка с фолбэками + Live API по WebSocket.
// Логика перенесена из нативной версии (Swift), протокол проверен в поле.

import { store } from './store.js?v=202612310053';
import { log, base64ToBytes, bytesToBase64 } from './util.js?v=202612310053';
import { TurnDetector, Overheard } from './vad.js?v=202612310053';

const REST_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// Живые модели по порядку. Прежняя основная gemini-3.1-flash-live-preview
// закрывается 17.11.2026. Замер 12.11.2026 через этот самый код, синтезированная
// речь, ожидание ВСЕХ ходов:
//                       фраза с паузой 0.9 с   разговор из 17 реплик ×2
//   3.1-flash-live          12/12                  34/34
//   3.8-live                12/12                  34/34   ← задержка та же, ~1.5–1.7 с
//   3.8-live-extended-thinking (low) 12/12         34/34
// В сентябре 3.8 давала 3/6 — модель с тех пор подтянули под тем же именем.
// Просьба в промпте «переводи каждую речь» у 3.8 сделала хуже (33/34, служебное
// «(Vietnamese translation for …)» вместо перевода) — промпт оставлен прежним.
//
// gemini-3.5-live-translate-preview — синхронист: направление задаётся
// generationConfig.translationConfig.targetLanguageCode, две сессии (ru и vi,
// echoTargetLanguage: false) дают двусторонний перевод. Но говорить она начинает
// до конца фразы, а мы глушим микрофон на время ответа — хвост теряется.
// Годится только для режима в наушниках, без глушения.
export const LIVE_MODELS = ['models/gemini-3.8-live', 'models/gemini-3.8-live-extended-thinking'];

// extended-thinking без явного уровня размышлений сервер не принимает
// («Thinking level must be specified»), MINIMAL не поддерживает. Обычная 3.8-live,
// наоборот, отвергает любой thinkingConfig.
const LIVE_THINKING = { 'models/gemini-3.8-live-extended-thinking': 'low' };

// Цепочки разные, потому что задачи разные (замеры 28.08.2026 на одном наборе):
//
//   перевод реплики     разбор меню по фото
//   3.5-flash-lite 1.1с   2.1с   ← быстрее всех, формулировки живые
//   3.1-flash-lite 1.5с   4.0с
//   3-flash-preview 2.6с  5.8с   ← лучший русский на фото («тонкие ломтики…»)
//   gemma-4-31b    2.3с  10.4с   ← кальки с английского, но выручает по квоте
//
// В диалоге решает скорость: ответа ждёт живой человек напротив, а разница в
// качестве перевода коротких реплик между ярусами не улавливается. Поэтому
// впереди lite — они же ёмче по квоте (500/день против 20 у flash).
// На фото важнее формулировка и внимание к мелкому тексту, там впереди flash.
//
// 3.5-flash и 3.7-flash Google вывел 08.10.2026: запросы к ним молча уходят на
// 3.6-flash и 3.8-flash (видно по modelVersion в ответе), поэтому их здесь нет.
// 3.8-flash на бесплатном тарифе перегружена: 12.11 даже «привет» висел больше
// полутора минут или получал 503 через ~50 с. 3.6-flash то же меню — 13 блюд
// из 13 за 6–8 с.
const CHAIN_DIALOG = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.6-flash',
];
// Перепроверка реплики живого режима: собеседник ждёт, поэтому порядок — по скорости.
// 30.12.2026, короткие фразы в шуме рынка: 3.1-flash-lite 1.5 с, 3-flash-preview 2–4 с,
// обе 5/5; 3.5-flash-lite в тот же час — по 7–10 с. 31.12, двое в одной записи:
// 3.1-flash-lite 13/14, 1.8 с, но каждый четвёртый ответ — дольше 5 с; 3.5-flash-lite
// 14/16, 4.6 с; 3-flash-preview и 3.6-flash — по 8–13 с.
const CHAIN_AGAIN = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
];
const HEDGE_MS = 2500;
const CHAIN_PHOTO = [
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
];
const LAST_RESORT = 'gemma-4-31b-it'; // только текст и фото, аудио не принимает

// Модель, ответившая 429, помнится и пропускается: каждый заведомо провальный
// вызов — лишняя секунда ожидания на КАЖДОМ запросе.
//
// Пауза берётся из самого ответа, а не назначается вслепую. У free tier два
// разных 429: минутный (в живом разговоре реплики идут часто и упираются в него
// за минуту) и дневной. Ответ различает их полем quotaId и подсказывает
// retryDelay. Минутный стоит переждать секунды — банить модель на полчаса
// из-за него нельзя, иначе разговор скатывается по цепочке вниз на ровном месте.
const QUOTA_KEY = 'chao.quota';
const QUOTA_PAUSE_DAY = 15 * 60 * 1000;
const QUOTA_PAUSE_MINUTE = 60 * 1000;

/// Сколько ждать по мнению самого сервера: «Please retry in 28.69s» или RetryInfo.
function retryPause(message, isDaily) {
  const m = /retry in ([\d.]+)s/i.exec(message || '');
  const fromServer = m ? Math.ceil(parseFloat(m[1]) + 1) * 1000 : 0;
  const floor = isDaily ? QUOTA_PAUSE_DAY : QUOTA_PAUSE_MINUTE;
  return Math.max(fromServer, floor);
}

function quotaMap() {
  try { return JSON.parse(localStorage.getItem(QUOTA_KEY)) || {}; } catch { return {}; }
}
/// Пауза модели: { until, why } или null. why — day | minute | busy | timeout:
/// когда на паузе все модели, человек должен узнать причину и срок, а не
/// голое «Не удалось получить ответ».
function quotaPause(model) {
  const v = quotaMap()[model];
  const p = typeof v === 'number' ? { until: v, why: 'busy' } : v;
  return p && Date.now() < p.until ? p : null;
}
function markOutOfQuota(model, pause, why) {
  try {
    const map = quotaMap();
    map[model] = { until: Date.now() + pause, why };
    localStorage.setItem(QUOTA_KEY, JSON.stringify(map));
  } catch {}
}

const DIALOG_PROMPT = `Ты — профессиональный переводчик между русским и вьетнамским языками. Твой пользователь — русскоязычный человек, живущий во Вьетнаме (чаще всего Дананг, Центральный Вьетнам); его собеседники — официанты, продавцы, водители, мастера, хозяева жилья.
На вход приходит либо аудиозапись живой речи, либо текст.

1. Если это аудио — источник только сама запись: точно расшифруй её в поле transcript. Контекст предыдущих реплик не переводи и не продолжай; если в записи нет речи — оставь поля пустыми. Если текст — скопируй его в transcript без изменений.
2. Определи язык источника: "ru" — русский, "vi" — вьетнамский, "other" — любой другой.
3. Переведи: русский → на естественный вежливый разговорный вьетнамский; вьетнамский или другой язык → на живой разговорный русский.

Языки. Речь обычно на русском или вьетнамском. Вьетнамцы нередко говорят с иностранцами по-английски — английское помечай "other" и переводи на русский. Если речь звучит как испанская, португальская или другая — ты, скорее всего, ослышался: определи по смыслу, русский это или вьетнамский, и переведи на противоположный. Если разобрать не удалось — оставь transcript и translation пустыми, не выдумывай и не подставляй название языка.

Поручения переводчику. Если говорящий просит передать, спросить или подсказать («скажи ему, что…», «спроси, есть ли…», «как сказать…», «как по-вьетнамски…») — переведи только суть, от первого лица и прямо собеседнику: «Скажи ему, что мы подождём» → «Chúng tôi sẽ đợi ạ»; «Спроси, есть ли сдача» → «Anh có tiền thối không ạ?»; «Как по-вьетнамски „без сахара“?» → «Không đường».

Обращения. По-вьетнамски о себе — «tôi»; собеседника называй так, как он назвал себя или говорящего (anh, chị, em, cô, chú), а пока неизвестно — обходись без местоимения, вежливо, с «ạ» или «nhé». С вьетнамского anh, chị, em, cô, chú — это местоимения «я», «вы», «ты», а не «брат», «сестра», «тётя»: переводи местоимениями, а зов «anh ơi», «chị ơi» — «послушайте», «простите» или опусти. Частицы dạ, ạ, nha, nhé передавай тоном.

Числа и деньги. Суммы пиши цифрами с полными нулями: «120 000 донгов». Цены на слух сокращают: «một trăm hai» = 120 000, «hai trăm rưỡi» = 250 000, «ba chục» = 30 000, «50k» = 50 000; в разговоре о цене «lít» и «xị» = 100 000 («hai lít rưỡi» = 250 000), «củ» = 1 000 000. Время и дозировки тоже пиши цифрами.

Центральный говор. Собеседники часто из Дананга и Куангнама: mô = đâu (где, куда), răng = sao (почему, как), rứa = vậy (так), ni = này (этот), tê = kia (тот), chi = gì (что), ri = thế này (так).

Чаты. Вьетнамский текст часто без диакритики и с сокращениями: a = anh, e = em, k или ko = không, dc или đc = được, r = rồi, j = gì, bn = bao nhiêu, h = giờ. Восстанови смысл и переводи; transcript оставь как было.

Сохраняй смысл, тон и числа (цены, время, адреса). Ничего не добавляй от себя.`;

// Живая речь: двое часто говорят почти без паузы («Можно подешевле?» — «Không có!»), и
// в одну запись попадают оба. Живая модель переводит только одного, второй пропадает.
const TURNS_PROMPT = `${DIALOG_PROMPT}

Реплики. В записи может говорить один человек, а могут — двое по очереди, почти без паузы: русскоязычный и вьетнамец. Верни список реплик в порядке записи. Новая реплика начинается там, где сменился язык; подряд сказанное на одном языке — одна реплика. Каждую переведи отдельно: русскую — на вьетнамский, вьетнамскую и любую другую (английскую — "other") — на русский. Не отвечай на вопросы и не добавляй реплик от себя. Если речи нет (шум, музыка, мотор) — верни пустой список.`;

const PHOTO_PROMPT = `Ты — эксперт по вьетнамской кухне и профессиональный переводчик. На вход приходит фотография из Вьетнама.

Сначала определи тип: меню/ценник (isMenu = true) — в том числе прайс услуг (спа, массаж, стирка) — или любой другой текст: документ, вывеска, инструкция, объявление (isMenu = false).

ЕСЛИ ЭТО МЕНЮ: заполни sections. Для каждого блюда:
- original: только вьетнамское название с диакритикой — его показывают и читают вслух официанту; номер или код позиции, если он есть, — в начале («12. Cơm chiên hải sản»); английский и другие переводы из меню не включай; если вьетнамского названия нет — бери то, что есть;
- translation: понятный и аппетитный перевод на русский;
- ingredients: что указано в меню; если состав не указан — типичный состав, начиная со слова «обычно:» (человек с аллергией должен видеть, что это догадка); для услуг — что входит и длительность;
- price: цена как в меню (например "45.000đ"); если она не за порцию — с единицей: «450.000đ/кг», «/100 г», «/шт», единицу бери и из шапки раздела или столбца; «Thời giá» — «по рыночной цене»; разные размеры — отдельными позициями с размером в original; если цены нет — пустая строка.
Сгруппируй по разделам меню; если разделов нет — одна секция с пустым title. Напитки тоже переводи.
Фото, скорее всего, из Центрального Вьетнама (Дананг, Хойан): учитывай местные значения названий — bún chả cá здесь суп с рыбными котлетками, mì Quảng — куангнамская лапша с небольшим количеством бульона, cao lầu — хойанская лапша, bánh xèo — маленькие хрустящие блинчики.
Важные пометки меню не про блюда — цены без НДС или сервисного сбора, только наличные, часы работы, Wi-Fi — положи в blocks (original и перевод), summary оставь пустым.

ЕСЛИ ЭТО НЕ МЕНЮ: заполни summary (2–4 предложения: что это за документ и что от человека требуется — простыми словами)
и blocks — перевод по смысловым фрагментам: original (как в оригинале) и translation (по-русски).
Сохраняй все числа, даты, суммы и имена точно. sections оставь пустым.

Тебе приходит одна страница. Если это продолжение того же меню или документа — об этом скажет сообщение перед фото.

Все поля — только человеческий текст по-русски (кроме original — там язык оригинала).
НИКОГДА не пиши в них служебных пометок, рассуждений о формате, слов вроде JSON, output, parseable,
«Done», «OK», «Clean» и не повторяй одну и ту же фразу. summary — не длиннее 600 знаков.`;

const PHOTO_CHAT_PROMPT = `Ты помогаешь русскоязычному человеку во Вьетнаме разобраться с тем, что на фотографии.

Отвечай по-русски, коротко и по делу — 1–4 предложения, без вступлений и без повторения вопроса.
Опирайся на то, что видно на фото. Если спрашивают о том, чего на фото нет, честно скажи об этом
и подскажи, что можно сделать.
Если просят сказать или написать фразу по-вьетнамски — выдели **жирным** только саму вьетнамскую
фразу, а сразу после неё обычным текстом в скобках дай произношение русскими буквами. Больше ничего
жирным не выделяй.
Если на фото меню — можешь советовать блюда, объяснять состав и остроту. Отсутствие аллергенов не
обещай: состав в меню часто неполный. Вместо этого дай фразу, чтобы спросить официанта, например
**Món này có đậu phộng không?** (мон най ко дау фонг khong — «в этом блюде есть арахис?»).

Никогда не описывай свои рассуждения, не пиши служебных пометок и не повторяй одну и ту же фразу.`;

// Поля генерируются по порядку: сначала расшифровка, потом решение о языке —
// иначе язык угадывается до того, как модель «услышала» реплику.
const DIALOG_SCHEMA = {
  type: 'OBJECT',
  properties: {
    transcript: { type: 'STRING' },
    sourceLanguage: { type: 'STRING', enum: ['ru', 'vi', 'other'] },
    translation: { type: 'STRING' },
  },
  required: ['transcript', 'sourceLanguage', 'translation'],
  propertyOrdering: ['transcript', 'sourceLanguage', 'translation'],
};

const TURNS_SCHEMA = { type: 'ARRAY', items: DIALOG_SCHEMA };

const PHOTO_SCHEMA = {
  type: 'OBJECT',
  properties: {
    isMenu: { type: 'BOOLEAN' },
    summary: { type: 'STRING' },
    blocks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { original: { type: 'STRING' }, translation: { type: 'STRING' } },
        required: ['original', 'translation'],
      },
    },
    sections: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                original: { type: 'STRING' }, translation: { type: 'STRING' },
                ingredients: { type: 'STRING' }, price: { type: 'STRING' },
              },
              required: ['original', 'translation', 'ingredients', 'price'],
            },
          },
        },
        required: ['title', 'items'],
      },
    },
  },
  required: ['isMenu'],
};

// Gemma ждёт стандартный JSON Schema (типы в нижнем регистре), Gemini — своё подмножество OpenAPI.
function toStandardSchema(node) {
  if (Array.isArray(node)) return node.map(toStandardSchema);
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'propertyOrdering') continue;
      out[k] = k === 'type' && typeof v === 'string' ? v.toLowerCase() : toStandardSchema(v);
    }
    return out;
  }
  return node;
}

/// Модель нередко дописывает после JSON пояснение или повторяет объект целиком
/// (Gemma делает это в большинстве ответов) — строгий JSON.parse на этом падает.
/// Берём первый сбалансированный объект и игнорируем хвост.
function parseLooseJSON(text) {
  try { return JSON.parse(text); } catch {}
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

export class GeminiError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

const REGION_MSG = 'Google не обслуживает запросы с российских адресов. Если включён VPN с российским сервером — выключите его на время перевода.';

function friendly(status, message, quotaId = '') {
  if (status === 429) {
    return /PerDay/i.test(quotaId) || /PerDay|per day/i.test(message || '')
      // «Без лимита» было бы преувеличением: у Live своя квота — около шести
      // ОДНОВРЕМЕННЫХ сессий, а не число запросов. Одному человеку она недостижима,
      // и текстовые лимиты её не касаются — это и говорим.
      ? 'Дневной лимит текстовых запросов исчерпан. Живой перевод (кнопка-волна) считается отдельно и работает.'
      : 'Слишком много запросов подряд. Подождите минуту — или говорите через живой перевод, его это не касается.';
  }
  // С российского адреса (в том числе через VPN) Google отвечает по-английски
  if (/location is not supported|not available in your (country|region)/i.test(message || '')) return REGION_MSG;
  if (status === 401 || status === 403 || /api key/i.test(message)) {
    return 'Ключ не подошёл. Проверьте его в Настройках — если ключ старый, перевыпустите на aistudio.google.com.';
  }
  return message || `Ошибка сервера (HTTP ${status})`;
}

async function callModel(model, { system, parts, contents, schema, chain, maxTokens = 12288, temperature = 0.2, thinking = 'low' }) {
  const key = store.getKey();
  if (!key) throw new GeminiError('Не задан ключ Gemini. Добавьте его в Настройках.', 'nokey');

  const isGemma = model.startsWith('gemma');
  // Потолок по токенам обязателен: без него сорвавшаяся модель генерирует, пока
  // не упрётся в лимит контекста. Но и запас должен быть скромным: замеры дают
  // 1–2 тысячи токенов на страницу, а лишний простор при срыве оборачивается
  // минутами ожидания — модель молотит его весь, прежде чем вернуть ошибку.
  const generationConfig = { maxOutputTokens: maxTokens, temperature };
  // Без ограничения модель уходит в размышления на десятки тысяч токенов
  // (мелкий текст на фото провоцирует это надёжно) — минута ожидания и обрыв
  // по потолку вместо ответа. На качестве разбора меню «low» не сказывается.
  if (thinking && !isGemma) generationConfig.thinkingConfig = { thinkingLevel: thinking };
  if (schema) {
    generationConfig.responseMimeType = 'application/json';
    if (isGemma) generationConfig.responseJsonSchema = toStandardSchema(schema);
    else generationConfig.responseSchema = schema;
  }

  if (!navigator.onLine) {
    throw new GeminiError('Нет интернета. Откройте «Готовые фразы» — они работают без сети.', 'offline');
  }

  // Перегруженная модель может не отвечать минутами (3.8-flash, 12.11.2026).
  // Без своего таймаута такое зависание выглядело как «нет интернета», и цепочка
  // обрывалась, не попробовав исправные модели. 12.11 так же повисла и 3.6-flash —
  // по таймауту цепочка ушла на 3-flash-preview, и меню разобралось за 6 с.
  // Обычный ответ: реплика 1–3 с, фото 6–8 с. Gemma медленнее всех (до ~30 с).
  // Таймаут включает и отправку тела: минутная запись или вопрос по трём
  // страницам меню по медленному 4G едва успевают уйти. Поэтому срок растёт с
  // размером — секунда на каждые 40 КБ.
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: contents || [{ role: 'user', parts }],
    generationConfig,
  });
  const limit = chain === 'again' ? 9000 + Math.round(body.length / 100)
    : (isGemma ? 55000 : chain === 'photo' ? 30000 : 20000) + Math.ceil(body.length / 40000) * 1000;
  let res, data;
  try {
    res = await fetch(`${REST_BASE}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body,
      signal: AbortSignal.timeout?.(limit),
    });
    // Ответ без потоковой выдачи: тело приходит целиком в конце, и таймаут
    // должен охватывать и его чтение.
    if (res.ok) data = await res.json();
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      // Модель или сеть — решает generate: большой запрос скорее застрял в сети.
      const err = new GeminiError('Gemini слишком долго не отвечает. Попробуйте ещё раз чуть позже.', 'timeout');
      // Длинная запись голоса — почти всегда медленная сеть (аудио разбирают
      // быстрые модели). Фото тоже велико, но там зависает сама модель: 12.11
      // переход на следующую по таймауту спас разбор меню.
      const audio = (parts || contents?.flatMap(c => c.parts) || []).some(p => p.inlineData?.mimeType?.startsWith('audio/'));
      err.big = audio && body.length > 150 * 1024;
      err.limit = limit;
      throw err;
    }
    if (e?.name === 'SyntaxError') throw new GeminiError('Не удалось разобрать ответ Gemini.', 'parse');
    throw new GeminiError('Не удалось связаться с Gemini. Проверьте интернет.', 'offline');
  }

  if (!res.ok) {
    let msg = '', apiError = null;
    try { apiError = (await res.json())?.error || null; msg = apiError?.message || ''; } catch {}
    // Тип квоты (PerDay/PerMinute) лежит в error.details, а НЕ в message —
    // по одному message дневной лимит неотличим от минутного, и приложение
    // штурмовало исчерпанную модель раз в минуту вместо раза в четверть часа.
    const quotaId = JSON.stringify(apiError?.details || []).match(/"quotaId":"([^"]+)"/)?.[1] || '';
    if (res.status === 503 || /high demand|overloaded/i.test(msg)) {
      // Перегруженная модель отвечает отказом за пару секунд — но на каждом
      // запросе. Пара минут паузы дешевле, чем этот налог на всю цепочку.
      markOutOfQuota(model, 3 * 60 * 1000, 'busy');
      log(`${model}: перегружена, пропускаю 3 мин`);
    }
    if (res.status === 429) {
      const isDaily = /PerDay/i.test(quotaId) || /PerDay|per day/i.test(msg);
      const pause = retryPause(msg, isDaily);
      markOutOfQuota(model, pause, isDaily ? 'day' : 'minute');
      log(`${model}: лимит ${isDaily ? 'на сутки' : 'на минуту'}, пропускаю ${Math.round(pause / 1000)} с`);
    }
    const err = new GeminiError(friendly(res.status, msg, quotaId), res.status === 429 ? 'quota' : 'api');
    err.status = res.status;
    err.raw = msg;
    throw err;
  }

  const cand = data?.candidates?.[0];
  const reason = cand?.finishReason;
  const text = (cand?.content?.parts || []).map(p => p.text).filter(Boolean).join('');
  if (!text) {
    if (['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST'].includes(reason)) {
      throw new GeminiError('Gemini отказался отвечать: сработал фильтр контента.', 'blocked');
    }
    if (reason === 'MAX_TOKENS') {
      throw new GeminiError('Модель не справилась с этим фото — попробуйте ещё раз.', 'toolong');
    }
    throw new GeminiError('Gemini вернул пустой ответ. Попробуйте ещё раз.', 'empty');
  }
  if (!schema) return text;
  const parsed = parseLooseJSON(text);
  if (parsed) return parsed;
  if (reason === 'MAX_TOKENS') {
    // Обрыв по потолку почти всегда означает не «много текста», а срыв модели
    // в бесконечные рассуждения: повтор обычно проходит нормально.
    throw new GeminiError('Модель не справилась с этим фото — попробуйте ещё раз.', 'toolong');
  }
  throw new GeminiError('Не удалось разобрать ответ Gemini.', 'parse');
}

// Формат thinkingConfig у Google периодически меняется — повторяем без него.
async function callAdaptive(model, opts) {
  try {
    return await callModel(model, opts);
  } catch (e) {
    if (!/thinking|unknown name|invalid json/i.test(e.raw || e.message || '')) throw e;
    log(`${model}: thinkingConfig не принят, повторяю без него`);
    return callModel(model, { ...opts, thinking: null });
  }
}

/// Живой разговор ждать не может, а любая модель изредка думает по 6–10 с вместо двух.
/// Не ответила вовремя — спрашиваем следующую, не бросая первую; берём, кто успел.
function hedged(models, opts) {
  return new Promise((resolve, reject) => {
    let i = 0, open = 0, done = false, timer = null;
    const next = () => {
      clearTimeout(timer);
      if (done || i >= models.length) return;
      const model = models[i++], t0 = performance.now();
      open++;
      timer = setTimeout(next, HEDGE_MS);
      callAdaptive(model, opts).then(r => {
        if (done) return;
        done = true; clearTimeout(timer);
        log(`${model}: ответ за ${Math.round(performance.now() - t0)} мс`);
        resolve(r);
      }, e => {
        open--;
        if (done) return;
        log(`${model}: ${e.message}`);
        if (e.kind === 'offline' || e.kind === 'nokey' || (!open && i >= models.length)) { done = true; clearTimeout(timer); reject(e); } else next();
      });
    };
    next();
  });
}

// Идём по цепочке: квота/перегрузка/закрытая модель — следующая. Прочие ошибки бросаем сразу.
async function generate(opts) {
  const hasAudio = (opts.parts || []).some(p => p.inlineData?.mimeType?.startsWith('audio/'));
  const base = opts.chain === 'photo' ? CHAIN_PHOTO : opts.chain === 'again' ? CHAIN_AGAIN : CHAIN_DIALOG;
  const chain = hasAudio ? base : [...base, LAST_RESORT];
  let lastErr = null;
  const skipped = [];
  let timeouts = 0;
  if (opts.chain === 'again') {
    const free = chain.filter(m => !quotaPause(m));
    if (free.length) return hedged(free, opts);
  }

  for (const model of chain) {
    const pause = quotaPause(model);
    if (pause) { skipped.push([model, pause]); continue; }
    try {
      const t0 = performance.now();
      const result = await callAdaptive(model, opts);
      log(`${model}: ответ за ${Math.round(performance.now() - t0)} мс`);
      return result;
    } catch (e) {
      if (e.kind === 'offline' || e.kind === 'nokey' || e.kind === 'slownet') throw e;
      if (e.kind === 'timeout') {
        // Медленная сеть — не поломка модели: раньше один застрявший запрос
        // выключал все модели на 3 минуты, и «Фото» вместе с «Диалогом» лежали,
        // хотя сеть уже ожила. Большой запрос или второй таймаут подряд — это сеть.
        if (e.big || ++timeouts >= 2) {
          log(`${model}: нет ответа ${Math.round(e.limit / 1000)} с — похоже, медленная связь; модели не помечаю`);
          throw new GeminiError('Связь медленная — Gemini не успел получить запрос. Повторите, когда сеть оживёт.', 'slownet');
        }
        markOutOfQuota(model, 3 * 60 * 1000, 'timeout');
        log(`${model}: нет ответа ${Math.round(e.limit / 1000)} с, пропускаю 3 мин → следующая модель`);
        lastErr = e;
        continue;
      }
      const m = (e.raw || e.message || '').toLowerCase();
      const retriable =
        e.kind === 'quota' || e.kind === 'timeout' ||
        /not found|no longer available|does not exist/.test(m) ||
        /high demand|overloaded|try again later|unavailable/.test(m) ||
        e.status === 503 || e.status === 500;
      log(`${model}: ${e.message}${retriable ? ' → следующая модель' : ''}`);
      lastErr = e;
      if (!retriable) throw e;
    }
  }
  if (lastErr) throw lastErr;
  // До запроса не дошло: все модели на паузе. Говорим почему и надолго ли.
  const left = (p) => Math.max(1, Math.ceil((p.until - Date.now()) / 60000));
  log(`все модели на паузе: ${skipped.map(([m, p]) => `${m} (${p.why}, ещё ${left(p)} мин)`).join(', ')}`);
  if (skipped.length && skipped.every(([, p]) => p.why === 'day')) throw new GeminiError(friendly(429, 'per day', 'PerDay'), 'quota');
  const soon = skipped.length ? Math.min(...skipped.map(([, p]) => left(p))) : 1;
  throw new GeminiError(`Модели Gemini сейчас перегружены или упёрлись в лимит. Попробуйте через ${soon} мин${hasAudio ? ' — или включите живой перевод (волну), он считается отдельно' : ''}.`, 'quota');
}

// ------------------------------------------------- защита от сорвавшейся модели
// Изредка модель срывается в петлю и вместо ответа выдаёт поток служебных фраз
// («Clean JSON. Output now. Done. OK.») на сотни строк — прямо в поле summary.
// Ловим по двум независимым признакам и чистим, чтобы человек не видел мусор.

const SERVICE_RE = /\b(JSON|parseable|control (chars?|tokens?)|newlines?|schema|sanitize|escaped|emit(ting)?|output|string|format(ting|ted)?|valid|concise|strict(ly)?|adherence|character limit|check length|structured logic)\b/gi;

function looksDegenerate(text) {
  if (!text || text.length < 400) return false;
  const words = text.toLowerCase().match(/\p{L}+/gu) || [];
  if (words.length < 60) return false;
  // Живой текст почти не повторяется, петля — наоборот: десяток слов на сотни повторов.
  if (new Set(words).size / words.length < 0.32) return true;
  return (text.match(SERVICE_RE) || []).length >= 5;
}

/// Второй, более надёжный признак: текст начался по-русски, а дальше идут
/// предложения вообще без кириллицы. Так выглядит съезд модели в служебную речь
/// («…Navigation phone: … strict formatting guaranteed correctly output…»),
/// который по повторам не ловится — слова там каждый раз разные.
/// Для ответов чата и полей фото дополнительно требуем служебную лексику:
/// длинная вьетнамская фраза, название, адрес, сайт или Wi-Fi латиницей —
/// законный хвост, а не мусор.
function cutLatinTail(text, requireService = false) {
  if (!text || !/[а-яё]/i.test(text.slice(0, 200))) return text;
  // Граница предложения — точка перед словом с заглавной: иначе «тел. 0236…»
  // считается концом предложения и телефон теряется вместе с хвостом.
  const parts = text.split(/(?<=[.!?…])\s+(?=[«"(]?[А-ЯЁA-Z])/);
  for (let i = 1; i < parts.length; i++) {
    const tail = parts.slice(i).join(' ');
    if (/[а-яё]/i.test(tail)) continue;
    if ((tail.match(/[a-z]/gi) || []).length <= 40) continue;
    if (requireService && (tail.match(SERVICE_RE) || []).length < 2) continue;
    log('обрезаю служебный хвост в ответе модели');
    return parts.slice(0, i).join(' ').trim();
  }
  return text;
}

/// Оставляем человеческое начало, отрезая всё от первой служебной фразы.
function trimToHuman(text) {
  if (!text) return '';
  const m = text.match(/(?:Do not |Let's |Strictly |Clean |Correct |Output |Emit |Check |Is formatting|JSON )/);
  const head = m && m.index > 60 ? text.slice(0, m.index) : text;
  return head.trim().replace(/[\s.,;:—-]+$/, '').slice(0, 900);
}

/// summary и translation обязаны быть по-русски, поэтому чистим их обоими способами.
/// Хвост режем только со служебной лексикой: без неё отрезались законные
/// «Hotline: …», «Facebook: …», «Password: …» в конце «Сути» с визитки.
function cleanRussianField(text) {
  if (!text) return text;
  const out = looksDegenerate(text) ? trimToHuman(text) : text;
  return cutLatinTail(out, true);
}

function repairPhotoResult(r) {
  if (!r || typeof r !== 'object') return r;
  r.summary = cleanRussianField(r.summary);
  if (Array.isArray(r.blocks)) {
    r.blocks = r.blocks
      .map(b => ({ ...b, translation: cleanRussianField(b.translation) }))
      .filter(b => (b.original || '').trim() || (b.translation || '').trim());
  }
  if (Array.isArray(r.sections)) {
    r.sections = r.sections.map(sec => ({
      ...sec,
      items: (sec.items || []).map(d => ({
        ...d,
        translation: cleanRussianField(d.translation),
        ingredients: cleanRussianField(d.ingredients),
      })),
    }));
  }
  return r;
}

/// Ответ бесполезен, если после чистки не осталось ничего содержательного.
function photoIsEmpty(r) {
  const blocks = (r?.blocks || []).length;
  const dishes = (r?.sections || []).reduce((n, sec) => n + (sec.items || []).length, 0);
  return !blocks && !dishes && !(r?.summary || '').trim();
}

export const gemini = {
  /// Проверка ключа списком моделей: квоту генерации не тратит и не зависит от
  /// того, перегружена ли сейчас какая-то модель (раньше «Проверить» отвечал
  /// английским «The model is overloaded», и человек решал, что ключ не тот).
  /// kind ошибки: badkey — ключ не подходит; region — российский адрес;
  /// unknown — проверить не удалось (сеть, перегрузка), ключ, может быть, и хорош.
  async checkKey(key) {
    let res;
    try {
      res = await fetch(`${REST_BASE}?pageSize=1`, {
        headers: { 'x-goog-api-key': key },
        signal: AbortSignal.timeout?.(10000),
      });
    } catch {
      throw new GeminiError('Не удалось проверить ключ — нет связи с Google. Проверим при первом переводе.', 'unknown');
    }
    if (res.ok) return true;
    let msg = '';
    try { msg = (await res.json())?.error?.message || ''; } catch {}
    if (/location is not supported|not available in your (country|region)/i.test(msg)) throw new GeminiError(REGION_MSG, 'region');
    if ([400, 401, 403].includes(res.status)) throw new GeminiError(friendly(403, msg), 'badkey');
    throw new GeminiError(`Google сейчас не отвечает (код ${res.status}) — проверим при первом переводе.`, 'unknown');
  },

  /// Кэш — запасной путь на случай без сети, а не экономия: перевод зависит
  /// от контекста (обращение anh/em, о чём говорили), и утренний ответ
  /// официантке не годится вечером пожилой хозяйке.
  async translateText(text, context) {
    const fromCache = (why) => {
      const c = store.getCachedTranslation(text);
      if (c) log(`${why} — перевод из кэша`);
      return c;
    };
    if (!navigator.onLine) { const c = fromCache('нет сети'); if (c) return c; }
    let result;
    try {
      result = await this._translateText(text, context);
    } catch (e) {
      if (e.kind === 'offline' || e.kind === 'slownet') { const c = fromCache('нет связи'); if (c) return c; }
      throw e;
    }
    // В кэш — только настоящий перевод: пустой или повтор оригинала навсегда
    // отвечал бы на «Повторить» той же неудачей без запроса.
    const tr = (result?.translation || '').trim();
    const trIsRu = /[а-яё]/i.test(tr) && (tr.match(/[а-яё]/gi) || []).length > (tr.match(/[a-z]/gi) || []).length / 2;
    const fromRu = result?.sourceLanguage === 'ru';
    if (tr && tr !== text.trim() && fromRu !== trIsRu) store.cacheTranslation(text, result);
    return result;
  },

  _translateText(text, context) {
    const parts = [];
    if (context) parts.push({ text: `Контекст предыдущих реплик (только для точности перевода):\n${context}` });
    parts.push({ text: `Переведи эту реплику:\n${text}` });
    return generate({ system: DIALOG_PROMPT, parts, schema: DIALOG_SCHEMA });
  },

  /// Запись из живого режима → список реплик [{ sourceLanguage, transcript, translation }].
  /// voice — что в это время говорил сам переводчик: его голос мог попасть в запись.
  async translateTurns(base64Wav, context, voice) {
    const parts = [];
    if (context) parts.push({ text: `Контекст предыдущих реплик (только для точности перевода):\n${context}` });
    if (voice) parts.push({ text: `В начале записи может звучать голос самого переводчика: «${voice}». Это не реплика — пропусти его и переведи то, что сказали после или поверх него.` });
    parts.push({ text: 'Переведи только эту аудиозапись. Контекст выше не переводи и не продолжай; если в записи нет речи — верни пустой список.' });
    parts.push({ inlineData: { mimeType: 'audio/wav', data: base64Wav } });
    const r = await generate({ system: TURNS_PROMPT, parts, schema: TURNS_SCHEMA, chain: 'again' });
    const list = [];
    for (let x of [].concat(r || [])) {
      if (!x?.translation?.trim() || (voice && sameWords(x.transcript, voice))) continue;
      // Изредка возвращает вьетнамскую фразу «в переводе» на вьетнамский — переводим текст
      if (/\p{L}/u.test(x.transcript || '') && notATranslation(x.transcript, x.translation)) {
        const text = x.transcript;
        x = await generate({ system: DIALOG_PROMPT, parts: [{ text: `Переведи эту реплику:\n${text}` }], schema: DIALOG_SCHEMA, chain: 'again' });
        if (!x?.translation?.trim() || notATranslation(text, x.translation)) continue;
        x.transcript = text;
      }
      // «Năm chục» записано цифрами: «50 000» → «50 000 đồng» — это для русского
      else if (x.sourceLanguage === 'vi' && !/\p{L}/u.test(x.transcript || '')) x.translation = x.translation.replace(/đồng|vnd/i, 'донгов');
      // Кому адресован перевод, решает его язык, а не пометка модели
      list.push({ ...x, sourceLanguage: langOf(x.translation) === 'vi' ? 'ru' : x.sourceLanguage === 'other' ? 'other' : 'vi' });
    }
    return list;
  },

  translateAudio(base64Wav, context, chain) {
    const parts = [];
    if (context) parts.push({ text: `Контекст предыдущих реплик (только для точности перевода):\n${context}` });
    // Без явной метки слабая модель в шуме «слышала» продолжение контекста
    parts.push({ text: 'Переведи только эту аудиозапись. Контекст выше не переводи и не продолжай; если в записи нет речи — оставь поля пустыми.' });
    parts.push({ inlineData: { mimeType: 'audio/wav', data: base64Wav } });
    return generate({ system: DIALOG_PROMPT, parts, schema: DIALOG_SCHEMA, chain });
  },

  /// Разбирает одну страницу. `known` — что уже известно про документ из
  /// прежних страниц: тип и названия разделов. Модель придерживается тех же
  /// названий, чтобы страницы сошлись в один список, а не в набор дубликатов.
  async translatePhoto(images, known) {
    const list = Array.isArray(images) ? images : [images];
    const parts = list.map(data => ({ inlineData: { mimeType: 'image/jpeg', data } }));
    if (known?.isMenu && (known.sections?.length || known.dishes?.length)) {
      parts.unshift({ text: `Это следующая страница того же меню.${known.sections?.length ? `
Разделы, уже разобранные на прошлых страницах: ${known.sections.join(', ')}.` : ''}${known.dishes?.length ? `
Блюда, уже разобранные: ${known.dishes.join(', ')}.` : ''}
Если блюда на этой странице относятся к одному из разделов — назови раздел ровно так же.
Разбирай ТОЛЬКО то, что видно на этой странице, ничего не повторяй с прошлых.` });
    } else if (known?.summary) {
      // Документ на нескольких листах: суть — по всем, а не по первому листу
      parts.unshift({ text: `Это следующая страница того же документа. Суть прошлых страниц: ${known.summary}
В summary дай общую суть всего документа с учётом этой страницы — особенно что от человека требуется, суммы и сроки. В blocks — только то, что на этой странице.` });
    }
    const opts = { system: PHOTO_PROMPT, parts, schema: PHOTO_SCHEMA, chain: 'photo' };
    let r;
    try {
      r = repairPhotoResult(await generate(opts));
    } catch (e) {
      // Обрыв по потолку — это сорвавшаяся модель, а не «сложное фото»:
      // повтор с другой температурой почти всегда проходит нормально.
      if (e.kind !== 'toolong') throw e;
      log('модель сорвалась в рассуждения — повторяю запрос');
      r = repairPhotoResult(await generate({ ...opts, temperature: 0.5 }));
    }
    if (photoIsEmpty(r)) {
      log('ответ оказался пустым после чистки — повторяю запрос');
      r = repairPhotoResult(await generate({ ...opts, temperature: 0.5 }));
    }
    return r;
  },

  /// Свободный вопрос по уже загруженным фото. Ответ обычным текстом: без схемы
  /// модель заметно устойчивее, а формат нам здесь и не нужен.
  /// resultText — разбор снимков текстом, когда самих снимков нет (документ
  /// восстановлен после выгрузки приложения или открыт из истории).
  async askPhoto(images, chat, resultText = null) {
    const recent = chat.slice(-10);
    const imageParts = images.map(data => ({ inlineData: { mimeType: 'image/jpeg', data } }));
    if (resultText) imageParts.push({ text: `Разбор этих снимков (часть снимков недоступна, опирайся на разбор):\n${resultText}` });
    let attached = false;
    const contents = recent.map(m => {
      const parts = [];
      if (!attached && m.role === 'user') { parts.push(...imageParts); attached = true; }
      parts.push({ text: m.text });
      return { role: m.role === 'model' ? 'model' : 'user', parts };
    });
    const text = await generate({
      system: PHOTO_CHAT_PROMPT,
      contents,
      parts: imageParts,
      chain: 'photo',
      maxTokens: 8192,
      temperature: 0.4,
    });
    const clean = cutLatinTail(looksDegenerate(text) ? trimToHuman(text) : text, true).trim();
    return clean || 'Не получилось ответить. Попробуйте спросить иначе.';
  },
};

// ---------------------------------------------------------------- Live API

const LIVE_PROMPT = `Ты — синхронный голосовой переводчик в живом разговоре русскоязычного туриста и вьетнамца во Вьетнаме.
Тебе непрерывно приходит речь; каждая реплика может быть на русском или на вьетнамском.

Услышав реплику на русском — произнеси её перевод на естественный вежливый разговорный вьетнамский.
Услышав реплику на вьетнамском — произнеси её перевод на живой разговорный русский.

Произноси ТОЛЬКО перевод: никаких приветствий, пояснений, вопросов или ответов от себя.
Ты переводчик, а не собеседник: даже если реплика обращена к тебе или содержит вопрос — просто переведи её.
Не переводи повторно предыдущие реплики. Числа, цены и время сохраняй точно.
Если фрагмент — шум или неразборчив, молчи.

ЖЕЛЕЗНОЕ ПРАВИЛО: язык твоего ответа всегда ПРОТИВОПОЛОЖЕН языку реплики.
Услышал вьетнамский — отвечаешь ТОЛЬКО по-русски. Услышал русский — ТОЛЬКО по-вьетнамски.
НИКОГДА не повторяй и не «улучшай» реплику на её же языке — это ошибка, а не перевод.

В этом разговоре существуют РОВНО ДВА языка: русский и вьетнамский.
Если реплика звучит как испанская, португальская, английская или любая другая — ты ослышался:
на самом деле это один из этих двух, произнесённый быстро, с акцентом или в шуме. Пойми по смыслу
и по ходу разговора, кто из двоих говорит, и переведи на язык собеседника.
Никогда не произноси название языка вместо перевода.
Если фраза настолько неразборчива, что смысл угадать нельзя — молчи.`;

// Профилактика дрейфа инструкции: на длинном контексте модель начинает «переводить»
// вьетнамский на вьетнамский — обновляем сессию с чистым контекстом каждые N реплик.
const MAX_TURNS_PER_SESSION = 15;

// Сколько тишины считать концом реплики. Границы ставит js/vad.js, поэтому пауза
// точная (серверный детектор резал на двух третях номинала): раздумье в 0.9 с
// посреди фразы держится, 1.3 с — уже конец. Больше — заметнее ожидание.
const LIVE_SILENCE_MS = 1200;

// Обычно первый звук перевода приходит через ~1 с после конца реплики. Если сервер
// завис, ответ вывалится потом — уже после следующей фразы, и прозвучит как реплика
// собеседника. Поэтому дольше не ждём: перевод берём другим путём, сессию меняем.
const LIVE_ANSWER_MS = 5000;
// Начал отвечать и замолк на полуслове: куски идут чаще, чем раз в полсекунды.
const LIVE_STALL_MS = 4000;

// Пока соединение не готово (переподключение, плановое обновление), звук не
// выбрасываем, а копим — последние ~3 с (base64 PCM16 16 кГц ≈ 43 КБ/с) — и
// досылаем после setupComplete. Иначе первые полсекунды ответа собеседника,
// начатого сразу после перевода, пропадали.
const PENDING_MAX = 128 * 1024;
// Сокет не успевает отдавать звук: ~2 с в очереди — предупреждаем, ~10 с —
// соединение считаем вставшим. Иначе речь копится в буфере, и потом
// переводятся фразы минутной давности.
const SLOW_BYTES = 96 * 1024;
const STUCK_BYTES = 440 * 1024;

const SILENCE = bytesToBase64(new Uint8Array(3200));

const pcmOf = (base64) => { const b = base64ToBytes(base64); return new Int16Array(b.buffer, b.byteOffset, b.byteLength >> 1); };
const cyr = (t) => (t.match(/[а-яё]/gi) || []).length > (t.match(/[a-z]/gi) || []).length / 2;
const langOf = (t) => (t ? (cyr(t.normalize('NFD')) ? 'ru' : 'vi') : '—');
const words = (t) => t.toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const META = /^\W*(no speech|speech not|pause\b|silence|unintelligible|inaudible|\w+ translation)/i;

// Пометка бывает и перед настоящим переводом: «{pause} Có thể bớt không ạ?»
const MARK = /[<{\[(]\s*(?:pause|no speech|silence|speech|noise|unintelligible|inaudible|music|laugh)[^>}\])]*[>}\])]/gi;
export const withoutMarks = (t) => t.replace(MARK, ' ').replace(/\s+/g, ' ').trim();

/// Перевод всегда на другом языке, чем реплика. Тот же язык — модель ответила от
/// себя («Я хочу снять квартиру» → «Давайте поищем варианты») или повторила фразу.
/// Исключение — «Dạ», которое распознаватель пишет кириллицей: «Да» → «Да».
export function notATranslation(heard, out) {
  if (META.test(out)) return true;
  if (!heard || !out || langOf(heard) !== langOf(out)) return false;
  const a = words(heard), b = words(out);
  return !(a.length <= 2 && b.length <= 2 && a.some(w => b.includes(w)));
}

/// Знаков в расшифровке; цифра — за четыре: «30.000» произносят «ba mươi nghìn».
const spokenLength = (t) => [...t.normalize('NFC')].reduce((n, c) => n + (/\p{N}/u.test(c) ? 4 : /\p{L}/u.test(c) ? 1 : 0), 0);

/// Похоже, что в реплике двое, а расслышан один: голоса много, слов мало, внутри пауза.
/// Одиночные фразы набора — от 8.9 знака на секунду голоса, склейки — 2–7.
export function twoVoices(entry, heard) {
  if (!heard || !entry || entry.voiced < 1 || entry.gap < 200) return false;
  return spokenLength(heard) / entry.voiced < (entry.gap >= 350 ? 8.5 : 7.5);
}

/// Слабее: пауз в речи больше, чем знаков препинания в расшифровке, — мог прозвучать и
/// ответ второго. Короткое «Không» после вопроса живая модель роняет молча. Вместе эти
/// два признака ловят 229 склеек из 240 в тишине и 238 в кафе; одиночных — 9 из 109.
export function maybeTwo(entry, heard) {
  if (!heard || entry.gap < 240) return false;
  const marks = (heard.match(/[.,!?…:;—-](?=\s*[^\s.,!?…:;—-])/g) || []).length;
  return entry.pauses > marks || (entry.voiced >= 1 && spokenLength(heard) / entry.voiced < 10);
}

/// Половина по-русски, половина по-вьетнамски — тоже не перевод: «Эти бутылки обычно
/// bán 30.000 một chai». Названия («улица Võ Nguyên Giáp», «bánh mì») не в счёт.
export function isMixed(out) {
  const w = words(out), ru = w.filter(x => /[а-яё]/.test(x)).length, vi = w.filter(x => /[a-zà-ỹđ]/.test(x) && !/[а-яё]/.test(x)).length;
  return Math.min(ru, vi) >= 4 && Math.min(ru, vi) >= w.length * 0.3;
}

/// Одно и то же с точностью до ослышек: так узнаём собственный голос в микрофоне.
export function sameWords(a, b) {
  const x = words(a || ''), y = new Set(words(b || ''));
  return x.length >= 2 && x.filter(w => y.has(w)).length >= x.length * 0.6;
}

export class LiveSession {
  constructor(handlers) {
    // { onTurn, onSuspect, onSilentTurn, onHeard, onAudio, onInterrupted, onState, onError, isQuiet, micInfo }
    this.h = handlers;
    this.ws = null;
    this.shouldRun = false;
    // Тонкие настройки (VAD, подсказка языков) могут быть не приняты будущей
    // версией модели. Один отказ — переподключаемся без них, а не гасим живой
    // режим посреди разговора в кафе.
    this.useExtras = true;
    this.sentAudio = false;
    this.modelIndex = 0;     // какая из LIVE_MODELS сейчас в работе
    this.verdict = null;     // true — модель переводит, озвучиваем; false — говорит сама, молчим
    this.held = [];          // звук ответа, пока это не решено
    this.setupOk = false;    // получен ли setupComplete на текущем соединении
    this.turnIn = '';
    this.turnOut = '';
    this.turns = 0;
    this.attempts = 0;
    this.resumeHandle = null;
    this.pending = [];       // звук, записанный, пока соединение не готово
    this.detector = new TurnDetector(LIVE_SILENCE_MS);
    this.overheard = new Overheard();
    this.lastOut = '';       // что переводчик сказал последним
    this.lateHead = null;    // начало реплики, сказанное поверх перевода
    this.detour = false;     // начало реплики серверу не попало — переведём её по записи
    this.overlap = false;    // реплика накоплена, пока звучал перевод
    this.risky = false;      // …и она короткая: язык легко перепутать
    this.noisy = false;      // последнюю реплику еле слышно за фоном
    this.speech = [];        // звук текущей реплики — для перепроверки другим путём
    this.spoken = [];        // законченные реплики, на которые ещё нет ответа
    this.turnOpen = false;   // серверу объявлено начало реплики, конец — ещё нет
    this.stats = { sent: 0, recv: 0 };
    this.lastServerAt = 0;
  }

  start() {
    this.shouldRun = true;
    this.attempts = 0;
    this.turns = 0;
    this.resumeHandle = null;
    this.pending = [];
    this.speech = [];
    this.spoken = [];
    this.detour = false;
    this.lateHead = null;
    this.overheard.clear();
    this.detector.reset();
    clearInterval(this.pulseTimer);
    this.pulseTimer = setInterval(() => this._pulse(), 60000);
    this._connect();
  }

  stop() {
    this.shouldRun = false;
    this._clearTimers();
    clearInterval(this.pulseTimer);
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(1000); } catch {}
    this.pending = [];
    this._resetTurn();
    this.h.onState?.('idle');
  }

  /// Новый разговор (✎ или продолжение из истории): прошлый собеседник модели
  /// больше не нужен, а момент самый дешёвый — никто не говорит.
  fresh() {
    if (!this.shouldRun) return;
    log('Live: новый разговор — чистая сессия');
    this.spoken = [];
    this.turns = 0;
    this.resumeHandle = null;
    this._reconnect({ counted: false });
  }

  /// Переподключиться сразу, без отсчёта попыток: вернулась сеть, связь встала.
  kick(reason) {
    if (!this.shouldRun) return;
    log(`Live: ${reason} — переподключаюсь`);
    this._reconnect({ counted: false });
  }

  get ready() { return this.ws?.readyState === WebSocket.OPEN && this.setupOk; }

  sendAudio(base64) {
    if (!this.shouldRun) return;
    if (!this.useExtras) { this._pass(base64); return; }
    // Уходит только речь, и конец каждой реплики мы объявляем сами
    const pcm = pcmOf(base64);
    this._feed(pcm);
    if (!this.detector.active) this.overheard.idle(pcm);
  }

  _feed(pcm) {
    for (const e of this.detector.feed(pcm)) {
      if (e.audio) { if (!this.speech.length) this._heard('speech'); this.speech.push(e.audio); }
      if (e.end) {
        this.heardAs = `${e.sec.toFixed(1)} с, громче фона на ${e.over} дБ`;
        this.noisy = e.over < 14;   // кафе — 15 и выше, шумный рынок — 5–13: там модель ослышивается
        // Совсем короткую (~1 с речи, остальное — тишина по краям) путает и в обычном кафе
        this.risky = (this.noisy && (e.sec < 5 || e.over < 8)) || (e.over < 22 && e.sec < 2.7);
        this.sound = { voiced: e.voiced, gap: e.gap, pauses: e.pauses, beats: e.beats };
      }
      if (e.end) this._endOfSpeech();
      else this._pass(bytesToBase64(new Uint8Array(e.audio.buffer, e.audio.byteOffset, e.audio.byteLength)));
    }
  }

  /// Заговорил динамик: микрофон для волны глохнет, но услышанное копится (Overheard).
  pause() {
    if (!this.useExtras) { this.endAudioStream(); return; }
    this.overheard.start(this.detector.floor);
  }

  overhear(base64, echo) { if (this.useExtras) this.overheard.add(pcmOf(base64), echo); }

  /// Динамик договорил: переводим то, что люди успели сказать за это время.
  resume() {
    const o = this.overheard.take();
    if (!o || !this.shouldRun) return;
    if (o.changed) log(`Live: свой голос в микрофоне ${o.clean ? 'не слышен — слушаю и во время перевода' : 'слышен — во время перевода не слушаю'} (тихо ${Math.round(o.share * 100)}%)`);
    if (o.clean) {
      if (o.spoke) log(`Live: говорили поверх перевода — разбираю ${(o.all.length / 16000).toFixed(1)} с`);
      this.overlap = o.spoke;
      this.burstAt = Date.now();
      this._feed(o.all);
      this.overlap = this.overlap && this.detector.active;
      return;
    }
    if (this.detector.active) { this.detector.reset(); this._endOfSpeech(); }
    // Говорили уже в тот миг, когда динамик смолк: начало утонуло в его голосе. По
    // одному хвосту выходит бессмыслица, поэтому всё вместе отдаём обычной модели.
    if (o.late) { this.lateHead = o.head; this.detour = true; }
    this._feed(o.tail);
    if (o.late && !this.detector.active) { this.lateHead = null; this.detour = false; }
    else if (o.late) log('Live: начали говорить поверх перевода — переведу по записи');
  }

  _pass(base64) {
    if (this.detour) return;
    if (this.ready) this._send(base64); else this._hold(base64);
  }

  _hold(chunk) {
    this.pending.push(chunk);
    let total = 0;
    for (const c of this.pending) total += c ? c.length : 0;
    if (total > PENDING_MAX && this.useExtras) {
      // Связь долго не поднимается. Без начала реплика — бессмыслица: по записи её
      // переведёт обычный путь, а в новую сессию не пускаем.
      log('Live: связи нет дольше 3 с посреди реплики — переведу её по записи');
      this._dropOpen();
      return;
    }
    while (total > PENDING_MAX && this.pending.length) {
      const c = this.pending.shift();
      total -= c ? c.length : 0;
    }
  }

  /// Убрать из очереди недоговорённую реплику: дальше она идёт только по записи.
  _dropOpen() {
    this.pending = this.pending.slice(0, this.pending.lastIndexOf(null) + 1);
    this.detour = true;
  }

  _send(base64) {
    if (this.useExtras && !this.turnOpen) {
      this.turnOpen = true;
      this.ws.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
    }
    this.sentAudio = true;
    this.stats.sent++;
    this.ws.send(JSON.stringify({
      realtimeInput: { audio: { data: base64, mimeType: 'audio/pcm;rate=16000' } },
    }));
    this._checkBuffer();
  }

  _checkBuffer() {
    const b = this.ws?.bufferedAmount || 0;
    if (b > STUCK_BYTES) {
      log(`Live: связь встала — ${Math.round(b / 1024)} КБ звука не ушло`);
      this.slow = false;
      this._reconnect({ counted: false });
      return;
    }
    // Накопленное за время перевода уходит разом — это не слабая связь
    if (!this.slow && b > SLOW_BYTES && Date.now() - (this.burstAt || 0) > 4000) {
      this.slow = true;
      log(`Live: связь не успевает, в очереди ${Math.round(b / 1024)} КБ`);
      this.h.onState?.('slow');
    } else if (this.slow && b < SLOW_BYTES / 4) {
      this.slow = false;
      log('Live: связь догнала');
      this.h.onState?.('listening');
    }
  }

  /// Микрофон глушится на всё время, пока звучит ответ, — это заведомо больше
  /// секунды. Без явного признака конца потока хвост речи остаётся в буфере
  /// сервера и после размьюта склеивается с новой репликой через дыру.
  endAudioStream() {
    this.overheard.clear();
    this.detector.reset();
    this._endOfSpeech();
  }

  _endOfSpeech() {
    if (this.speech.length) {
      this._heard('wait');
      // Задумался посреди фразы дольше порога и продолжил, пока ответа ещё нет, —
      // это одна реплика, и перепроверять надо её целиком.
      const prev = this.spoken[this.spoken.length - 1], sound = this.sound || { voiced: 0, gap: 0, pauses: 0, beats: 9 };
      let entry;
      if (prev && !prev.answered && Date.now() - prev.at - this.speech.reduce((n, p) => n + p.length, 0) / 16 < 1500) {
        entry = Object.assign(prev, { parts: [...prev.parts, ...this.speech], at: Date.now(), sentAt: 0, risky: false,
          voiced: prev.voiced + sound.voiced, pauses: prev.pauses + sound.pauses + 1, gap: Math.max(prev.gap, sound.gap, LIVE_SILENCE_MS), beats: Math.max(prev.beats, sound.beats) });
      } else {
        entry = { at: Date.now(), parts: this.speech, sentAt: 0, answered: false, risky: this.risky, overlap: this.overlap, ...sound };
        this.spoken.push(entry);
      }
      this.speech = [];
      this.sound = null;
      this.overlap = false;
      if (this.detour) {
        // Серверу реплика ушла без начала или не ушла вовсе
        this.detour = false;
        this.spoken = this.spoken.filter(x => x !== entry);
        const pcm = this._pcm(this.lateHead ? { parts: [this.lateHead, ...entry.parts] } : entry);
        this.h.onSuspect?.('', pcm, { unsure: true, voice: this.lateHead ? this.lastOut : '' });
        this.lateHead = null;
        this._heard(null);
        if (!this.turnOpen) return;
      }
    }
    if (!this.ready) {
      // Конец потока посреди накопленного звука — отметка, досылается по порядку
      if (this.pending.length && this.pending[this.pending.length - 1] !== null) this.pending.push(null);
      return;
    }
    if (!this.sentAudio) return;
    this.sentAudio = false;
    this.turnOpen = false;
    for (const x of this._unanswered()) x.sentAt ||= Date.now();
    this.ws.send(JSON.stringify({ realtimeInput: this.useExtras ? { activityEnd: {} } : { audioStreamEnd: true } }));
    this._watch();
  }

  _unanswered() { return this.spoken.filter(x => !x.answered); }

  /// Следит за каждой отданной репликой, пока на неё не ответили. Одного таймера на
  /// ход мало: «ход завершён» прошлой реплики приходит с опозданием, уже после новой.
  _watch() {
    clearTimeout(this.answerTimer);
    const next = this._unanswered()[0], talking = this.verdict === true && !this.answerDone;
    if ((!next && !talking) || !this.shouldRun || !this.h.onSuspect) return;
    if (this.ready && !this.turnOpen) {
      if (talking && Date.now() - this.lastServerAt >= LIVE_STALL_MS) {
        const half = this.spoken.find(x => x.answered);
        if (half) half.answered = false;
        this._handOver('перевод оборвался на полуслове');
        return;
      }
      if (!talking && next.sentAt && Date.now() - next.sentAt >= LIVE_ANSWER_MS) {
        // Сервер не расслышал ни слова: либо это не речь, либо он завис
        if (this.useExtras && !this.turnIn.trim()) { this._checkNoise(next); return; }
        this._handOver(`ответа нет ${LIVE_ANSWER_MS / 1000} с`);
        return;
      }
    }
    this.answerTimer = setTimeout(() => this._watch(), 300);
  }

  /// Мотоцикл, музыка, ветер. Раньше каждый проезжающий байк стоил новой сессии и
  /// карточки «Не удалось перевести» в ленте.
  /// hung — сервер промолчал: если речь там была, он завис.
  _checkNoise(entry, hung = true) {
    this.spoken = this.spoken.filter(x => x !== entry);
    this._heard(null);
    this._watch();
    if (entry.voiced >= 1 && entry.beats < 1.2) { log(`Live: похоже на шум, а не речь (${entry.voiced.toFixed(1)} с) — пропускаю`); return; }
    log('Live: сервер не расслышал ни слова — проверяю по записи');
    const ws = this.ws;
    Promise.resolve(this.h.onSuspect('', this._pcm(entry), { unsure: true })).then(found => {
      if (!found || !hung || this.ws !== ws || !this.shouldRun) return;
      log('Live: речь там была — сессия зависла');
      this.turns = 0;
      this.resumeHandle = null;
      this._reconnect({ counted: false });
    });
  }

  _flushPending() {
    const q = this.pending;
    this.pending = [];
    const n = q.filter(Boolean).length;
    if (n) log(`Live: дослал ${n} кусков звука, записанных во время подключения`);
    for (const c of q) {
      if (!this.ready) return;
      if (c) this._send(c); else this._endOfSpeech();
    }
  }

  /// Для строки статуса: 'speech' — говорят, 'wait' — договорили, ждём перевод.
  /// sure — речь подтвердил сервер, это не случайный шум.
  _heard(state, sure = false) {
    if (state === this.heardState && !sure) return;
    this.heardState = state;
    this.h.onHeard?.(state, sure);
  }

  /// Есть ли что переводить: серверу отдана реплика, на которую он не ответил.
  get waiting() { return !this.useExtras || this.spoken.length > 0; }

  _resetTurn() {
    this._heard(this.speech.length ? 'speech' : null);
    this.turnIn = ''; this.turnOut = ''; this.cutOff = false;
    this.inAt = 0; this.audioAt = 0;
    this.verdict = null; this.held = []; this.answerDone = false;
    this.published = false; this.spare = null;
  }

  _clearTimers() {
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectTimer);
    clearTimeout(this.stableTimer);
    clearTimeout(this.goAwayTimer);
    clearTimeout(this.answerTimer);
    this.goAwayPending = false;
  }

  /// Раз в минуту — одна строка без текста: по ней видно, жив ли микрофон,
  /// доходит ли звук и отвечает ли сервер, когда «волна молчит».
  _pulse() {
    if (!this.shouldRun) return;
    // Пока молчат, звук не уходит, а через 120 с тишины сервер закрывает сессию
    // («client inactivity»). Напоминаем о себе сотней миллисекунд тишины.
    if (this.useExtras && this.ready && !this.turnOpen && !this.stats.sent) {
      this.ws.send(JSON.stringify({ realtimeInput: { audio: { data: SILENCE, mimeType: 'audio/pcm;rate=16000' } } }));
    }
    const ws = this.ws;
    const state = !ws ? 'нет соединения' : this.ready ? `в очереди ${Math.round(ws.bufferedAmount / 1024)} КБ` : 'подключаюсь';
    const mic = this.h.micInfo?.();
    log(`Live пульс: ушло ${this.stats.sent}, пришло ${this.stats.recv}, ${state}${mic ? '; ' + mic : ''}`);
    this.stats = { sent: 0, recv: 0 };
  }

  // Историю разговора в сессию НЕ подсеваем (clientContent): 09.09.2026 это
  // сломало детектор речи — реплики посыпались на обрывки. Подробно — abc33df.

  _connect() {
    if (!this.shouldRun) return;
    const key = store.getKey();
    if (!key) { this.h.onError?.('Не задан ключ Gemini.'); return; }

    this.h.onState?.(this.resumeHandle ? 'reconnecting' : 'connecting');
    const ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(key)}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.setupOk = false;
    this.turnOpen = false;
    this.sentAudio = false;
    this.slow = false;
    this.connResumed = !!this.resumeHandle;
    this.connTurns = 0;
    // Рукопожатие или setup может повиснуть (плохой 4G, TLS): без срока
    // волна навсегда осталась бы в «подключаюсь…».
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (this.ws !== ws || this.setupOk) return;
      log('Live: подключение не завершилось за 12 с');
      this._reconnect();
    }, 12000);

    ws.onopen = () => {
      const model = LIVE_MODELS[this.modelIndex];
      log(`Live: соединение открыто (${model.replace('models/', '')}${this.useExtras ? '' : ', упрощённые настройки'}${this.connResumed ? ', возобновляю' : ''})`);
      const setup = {
        model,
        generationConfig: { responseModalities: ['AUDIO'] },
        systemInstruction: { parts: [{ text: LIVE_PROMPT }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
        contextWindowCompression: { slidingWindow: {} },
      };
      // Обязательное поле для своей модели, а не тонкая настройка: без него
      // сессия не откроется, поэтому вне блока useExtras.
      if (LIVE_THINKING[model]) setup.generationConfig.thinkingConfig = { thinkingLevel: LIVE_THINKING[model] };
      if (this.useExtras) {
        // Серверный детектор речи выключен: в гуле кафе он не замечал конца фразы и
        // отдавал перевод со сдвигом на реплику (см. js/vad.js). Границы шлём сами.
        setup.realtimeInputConfig = { automaticActivityDetection: { disabled: true } };
        // Подсказка распознавателю: языка ровно два. Это hint, а не гарантия,
        // но авто-определение перестаёт свободно выбирать испанский.
        setup.inputAudioTranscription = { languageCodes: ['vi-VN', 'ru-RU'] };
      }
      ws.send(JSON.stringify({ setup }));
    };

    ws.onmessage = async (ev) => {
      if (this.ws !== ws) return;
      let raw = ev.data;
      if (raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw);
      else if (raw instanceof Blob) raw = await raw.text();
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      this.stats.recv++;
      this.lastServerAt = Date.now();

      if (msg.setupComplete) {
        this.setupOk = true;
        this.retriedBusy = false;
        clearTimeout(this.connectTimer);
        log('Live: сессия готова');
        // Счётчик попыток обнуляем не сразу: сессия, которая готова и тут же
        // умирает, иначе возобновлялась бы по кругу бесконечно.
        clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => { this.attempts = 0; }, 20000);
        this.h.onState?.('listening');
        this._flushPending();
        return;
      }
      if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
        this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
        return;
      }
      if (msg.goAway) { this._goAway(msg.goAway.timeLeft); return; }

      const sc = msg.serverContent;
      if (!sc) return;

      // Перебили — недоигранный звук выбрасываем, но уже прозвучавшую часть перевода
      // оставляем: иначе реплика исчезает из ленты молча, как будто её не было.
      // Готовый целиком перевод договариваем: сервер его уже отдал весь.
      if (sc.interrupted && !(this.answerDone && this.verdict === true)) {
        this.cutOff = true; this.held = []; this.h.onInterrupted?.();
        // Фразу продолжили, когда перевод её начала уже пошёл. Дальше сервер ответит
        // только на продолжение — значит, всю целиком переведём по записи.
        const x = this.spoken[0];
        if (x && !x.given && (this.turnOut || this.audioAt)) { x.cut = true; x.answered = false; }
      }
      if (sc.inputTranscription?.text) {
        this._heard(this.useExtras ? 'wait' : 'speech', true);
        if (!this.inAt) this.inAt = Date.now();
        this.turnIn += sc.inputTranscription.text;
      }
      if (sc.outputTranscription?.text) this.turnOut += sc.outputTranscription.text;

      for (const p of sc.modelTurn?.parts || []) {
        const d = p.inlineData;
        if (d?.mimeType?.startsWith('audio/pcm') && d.data) {
          if (!this.audioAt) this.audioAt = Date.now();
          this.held.push(d.data);
        }
      }
      if (sc.generationComplete) this.answerDone = true;
      this._judge(!!(sc.generationComplete || sc.turnComplete));
      if (sc.generationComplete) this._publish();

      if (sc.turnComplete && this.ws === ws) this._turnComplete();
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      log('Live: ошибка сокета');
      // Сорванное рукопожатие не всегда сопровождается событием close —
      // тогда закрытие обрабатываем сами.
      setTimeout(() => { if (this.ws === ws && ws.readyState === 3) ws.onclose({ code: 1006, reason: '' }); }, 1000);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      log(`Live: соединение закрыто (код ${e.code}${e.reason ? ', ' + e.reason : ''}${this.setupOk ? '' : ', до готовности'})`);
      this.ws = null;
      if (!this.shouldRun) return;
      // Неверный, просроченный или отозванный ключ: ни упрощённые настройки, ни
      // другая модель тут не помогут. Раньше это стоило четырёх подключений
      // впустую и заканчивалось английским «API key not valid» — теперь сразу
      // то же объяснение по-русски, что и в текстовом переводе.
      // Только про ключ («API key not valid / expired», API_KEY_INVALID): отказ
      // в доступе к конкретной модели должен по-прежнему вести на запасную.
      if (/api.?key|location is not supported|not available in your/i.test(e.reason || '')) {
        this.h.onError?.(friendly(403, e.reason));
        this.shouldRun = false;
        return;
      }
      const serverRefusal = [1002, 1007, 1008, 1011].includes(e.code);
      if (!this.setupOk && serverRefusal) {
        // Возобновить не дали — сама сессия могла испортиться. Свежая без
        // хэндла почти всегда открывается; модель и настройки тут ни при чём.
        if (this.connResumed) {
          log('Live: возобновить не дали — открываю свежую сессию');
          this.resumeHandle = null;
          this._reconnect();
          return;
        }
        // Перегрузка — повод подождать, а не менять модель с первого раза.
        if (e.code === 1011 && !this.retriedBusy) {
          this.retriedBusy = true;
          log('Live: сервер перегружен — повторю через пару секунд');
          this._reconnect({ delay: 2000 });
          return;
        }
        // Отказ ещё до готовности — это «так нельзя»: не принят setup, модель
        // недоступна для ключа или исчерпана её квота. Сначала без тонких
        // настроек, потом следующая модель.
        if (this.useExtras && e.code !== 1011) {
          log(`Live: сервер отверг настройки${e.reason ? ' (' + e.reason.slice(0, 90) + ')' : ''}, переподключаюсь без них`);
          this.useExtras = false;
          this.attempts = 0;
          this._reconnect();
          return;
        }
        if (this.modelIndex < LIVE_MODELS.length - 1) {
          this.modelIndex++;
          this.useExtras = true;
          this.attempts = 0;
          this.retriedBusy = false;
          // Хэндл привязан к прежней модели — запасной он чужой
          this.resumeHandle = null;
          log(`Live: модель недоступна, перехожу на ${LIVE_MODELS[this.modelIndex].replace('models/', '')}`);
          this._reconnect();
          return;
        }
        this.h.onError?.(liveRefusal(e.code, e.reason));
        this.shouldRun = false;
        return;
      }
      // Обрыв посреди готовой сессии — даже с кодом 1007/1008 — это не отказ
      // настроек: переподключаемся с прежними. Но сессию, которая так умерла
      // (или возобновилась и умерла, не дав ни одной реплики), не возобновляем.
      if (this.setupOk && (serverRefusal || (this.connResumed && !this.connTurns))) this.resumeHandle = null;
      this._reconnect();
    };
  }

  /// Перевод это или модель ответила сама — решаем до того, как он прозвучит.
  /// Задержки нет: расшифровка реплики приходит раньше ответа, а текст ответа —
  /// в одном сообщении с первым куском звука.
  _judge(last) {
    if (this.verdict === false) { this.held = []; return; }
    if (!this.verdict) {
      // Ход, которого никто не просил: реплики не было, а модель говорит (запасная
      // так произносила «Извините, произошла системная ошибка»).
      if (this.useExtras && !this.spoken.length && !this.turnIn) {
        if (this.held.length || this.turnOut) {
          log('Live: модель заговорила сама, без реплики — не озвучиваю');
          this.verdict = false;
        }
        return;
      }
      // Кто-то снова говорит — поверх не лезем: сервер этот ответ сейчас прервёт сам
      if (this.useExtras && this.turnOpen) return;
      if (!last && /[<{\[][^>}\]]{0,40}$/.test(this.turnOut)) return;   // пометка ещё не закрыта
      const out = withoutMarks(this.turnOut), noted = !out && this.turnOut.trim();
      const enough = words(out).join('').length >= 3;
      if (!enough && !last && this.held.length < 12) return;
      if (this.useExtras && this.h.onSuspect && last && (noted || META.test(out))) {
        // «<no speech detected>» вслух: переводить нечего — или не расслышала
        const x = this._unanswered()[0];
        log(`Live: служебная пометка вместо перевода («${this.turnOut.trim().slice(0, 40)}»)`);
        this.verdict = false; this.held = [];
        if (x) this._checkNoise(x, false);
        return;
      }
      if (this.useExtras && !out && noted) return;   // за пометкой может идти перевод
      if (this.useExtras && this.h.onSuspect && META.test(out)) return;   // решим, когда договорит
      if (this.h.onSuspect && notATranslation(this.turnIn.trim(), out)) {
        this._handOver(`это не перевод (${langOf(this.turnIn)} → ${langOf(out)}), не озвучиваю`);
        return;
      }
      // В сильном шуме короткую русскую фразу модель слышит как вьетнамскую: «Ты кто
      // такой?» → «thịt tôi thật tối» → «Я очень смуглый». Для человека это ответ от
      // лица собеседника. По записи обычная модель язык различает — ей и отдаём.
      // Сессию не меняем: она исправна, а без хода разговора слышит ещё хуже.
      const entry = this._unanswered()[0];
      const heard = this.turnIn.trim();
      if (this.h.onSuspect && entry) {
        if (entry.overlap && sameWords(heard, this.lastOut)) {
          log('Live: услышал собственный голос — пропускаю и во время перевода больше не слушаю');
          this.overheard.locked = true;
          entry.answered = true; this.verdict = false; this.held = [];
          return;
        }
        const why = entry.cut ? 'фразу продолжили после паузы'
          : twoVoices(entry, heard) ? `похоже, говорили двое (${entry.voiced.toFixed(1)} с голоса, ${heard.length} зн.)`
            : entry.risky && langOf(heard) === 'vi' ? `в шуме расслышан вьетнамский (${this.heardAs})` : '';
        if (why) { this._detour(entry, why); return; }
        // Перевод звучит сразу, а запись тем временем проверяет обычная модель
        if (maybeTwo(entry, heard)) this.h.onSuspect(heard, this._pcm(entry), { missed: langOf(heard) });
      }
      if (enough || this.held.length) {
        this.verdict = true;
        const answered = this._unanswered()[0];
        if (answered) answered.answered = true;
      }
    }
    for (const chunk of this.held) this.h.onAudio?.(chunk);
    this.held = [];
  }

  /// Реплику переводит другой путь (это делает _reconnect), а разговор продолжает
  /// чистая сессия: сорвавшаяся модель повторяет срыв, пока видит его в контексте,
  /// а зависшая ответила бы невпопад. Звук на время подключения копится.
  _handOver(why) {
    log(`Live: ${why} — перевожу другим путём`);
    this.turns = 0;
    this.resumeHandle = null;
    this._reconnect({ counted: false });
  }

  /// Ответ живой модели не озвучиваем, реплику переводим по записи; сессия остаётся.
  /// Её собственный перевод держим про запас — вдруг второй путь недоступен.
  _detour(entry, why) {
    log(`Live: ${why} — перевожу по записи`);
    entry.answered = entry.given = true;   // given — больше ни с чем не склеиваем
    this.verdict = false;
    this.held = [];
    this.spare = { heard: this.turnIn.trim(), text: '' };
    this.h.onSuspect(this.turnIn.trim(), this._pcm(entry), { spare: this.spare });
  }

  /// Перевод готов целиком — сразу в ленту. «Ход завершён» сервер шлёт, только когда
  /// голос договорит: текст рассказа на 20 секунд появлялся через 20 секунд.
  _publish() {
    const heard = this.turnIn.trim(), out = withoutMarks(this.turnOut);
    if (this.spare) this.spare.text = out;
    if (this.published || this.verdict !== true || this.cutOff || !out) return;
    this.published = true;
    this.lastOut = out;
    const entry = this.spoken[0];
    if (this.h.onSuspect && isMixed(out) && entry) {
      this.h.onInterrupted?.();
      this._detour(entry, 'в переводе смешались два языка');
      this.spare = null;
      return;
    }
    this.h.onTurn?.(heard, out);
  }

  _pcm(entry) {
    if (!entry) return null;
    const pcm = new Int16Array(entry.parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of entry.parts) { pcm.set(p, at); at += p.length; }
    return pcm;
  }

  _turnComplete() {
    if (this.verdict === false) {
      if (this.spare) this.spare.text = withoutMarks(this.turnOut);
      if (this.spoken[0]?.answered) this.spoken.shift();
      this._resetTurn();
      return;
    }
    if (this.cutOff && this.useExtras && this.spoken.length) {
      // Прерван продолжением фразы: реплика ещё ждёт ответа, расслышанное пригодится
      const heard = this.turnIn;
      this._resetTurn();
      this.turnIn = heard.trim() && heard.trim() + ' ';
      return;
    }
    const published = this.published, sounded = this.verdict === true && this.audioAt;
    const transcript = this.turnIn.trim();
    // Оборванную реплику помечаем многоточием — видно, что фраза не целиком.
    const out = withoutMarks(this.turnOut);
    const translation = out + (this.cutOff && out ? '…' : '');
    const delay = this.inAt && this.audioAt ? `, звук через ${((this.audioAt - this.inAt) / 1000).toFixed(1)} с` : '';
    const cut = this.cutOff ? ', перебито' : '';
    const pcm = this._pcm(this.spoken[0]);
    if (out || transcript) this.spoken.shift();   // пустой ход — реплика ещё ждёт ответа
    this._resetTurn();
    if (translation) {
      this.turns++;
      this.connTurns++;
      this.attempts = 0;
      log(`Live: ход ${this.turns}/${MAX_TURNS_PER_SESSION}: вход ${langOf(transcript)} ${transcript.length} зн. → ${langOf(translation)} ${translation.length} зн.${delay}${cut}${this.heardAs ? ` (${this.heardAs})` : ''}`);
      this.lastOut = translation;
      if (!published) this.h.onTurn?.(transcript, translation);
    } else if (transcript && sounded) {
      // Голос пришёл, а текст к нему — нет: перевод прозвучал, в ленту добавим молча
      log('Live: перевод прозвучал без текста — добавляю текст в ленту');
      this.h.onSuspect?.(transcript, pcm, { mute: true });
    } else if (transcript) {
      log(`Live: вход ${langOf(transcript)} ${transcript.length} зн., перевода нет${cut}`);
      this.h.onSilentTurn?.(transcript, pcm);
    }
    if (this.turns >= MAX_TURNS_PER_SESSION) {
      log('Live: плановое обновление сессии (чистый контекст)');
      this.turns = 0;
      this.resumeHandle = null;
      this._reconnect({ counted: false });
    } else if (this.goAwayPending) {
      log('Live: реплика закончилась — переподключаюсь по goAway');
      this._reconnect({ counted: false });
    }
  }

  /// Сервер предупреждает, что скоро закроет соединение. Рвать сразу — значит
  /// оборвать реплику посередине: переподключаемся после хода, в тишине —
  /// сразу, а не позже, чем за 2 с до срока.
  _goAway(timeLeft) {
    const m = /^([\d.]+)s$/.exec(timeLeft || '');
    const left = m ? parseFloat(m[1]) * 1000 : 5000;
    if (!this.turnIn && !this.turnOut && this.h.isQuiet?.() !== false) {
      log(`Live: goAway (осталось ${Math.round(left / 1000)} с), сейчас тихо — переподключаюсь`);
      this._reconnect({ counted: false });
      return;
    }
    log(`Live: goAway, осталось ${Math.round(left / 1000)} с — переподключусь после реплики`);
    this.goAwayPending = true;
    clearTimeout(this.goAwayTimer);
    this.goAwayTimer = setTimeout(() => {
      if (!this.goAwayPending) return;
      log('Live: goAway — время вышло, переподключаюсь');
      this._reconnect({ counted: false });
    }, Math.max(0, left - 2000));
  }

  /// counted — считать ли попытку: обрывы считаем, плановые обновления — нет.
  _reconnect({ counted = true, delay } = {}) {
    if (!this.shouldRun) return;
    const old = this.ws;
    this.ws = null;
    try { old?.close(); } catch {}
    this._clearTimers();
    // Реплики, отданные прошлой сессии, но оставшиеся без ответа, новая не увидит —
    // их переводит обычный путь по записи. Недоговорённые уйдут в новую сессию сами.
    const lost = this._unanswered().filter(x => x.sentAt), heard = this.turnIn.trim();
    this.spoken = this.spoken.filter(x => !x.answered && !x.sentAt);
    if (!lost.length && (heard || this.turnOut)) log('Live: реплика оборвана переподключением');
    const spoke = this.verdict === true;
    // Начало недоговорённой фразы ушло в прошлую сессию — новой достался бы один хвост
    if (this.speech.length && this.turnOpen) this._dropOpen();
    this._resetTurn();
    this.setupOk = false;
    if (lost.length) for (const x of lost) this.h.onSuspect?.(lost.length === 1 ? heard : '', this._pcm(x));
    else if (heard && !this.useExtras && !spoke) this.h.onSuspect?.(heard, null);
    if (counted && ++this.attempts > 5) {
      this.h.onError?.('Связь с живым переводом пропала. Включите волну снова — или говорите через микрофон: он работает отдельно.');
      this.shouldRun = false;
      return;
    }
    this.h.onState?.('reconnecting');
    const wait = delay ?? (counted ? Math.min(400 * 2 ** (this.attempts - 1), 4000) : 150);
    this.retryTimer = setTimeout(() => this._connect(), wait);
  }
}

/// Итог, когда не помогли ни упрощённые настройки, ни запасная модель: по-русски
/// и с выходом — обычный микрофон работает через другой API.
function liveRefusal(code, reason = '') {
  if (/quota|exhaust|rate.?limit|429/i.test(reason)) {
    return 'Живой перевод исчерпал бесплатную квоту. Говорите через микрофон — он работает отдельно.';
  }
  if (code === 1011) return 'Сервер живого перевода перегружен. Попробуйте через минуту — или говорите через микрофон.';
  return 'Живой перевод сейчас недоступен. Говорите через микрофон — он работает отдельно.';
}

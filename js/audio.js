// Аудио: микрофон (стрим для Live и запись фразы), проигрывание ответа модели, TTS.

import { bytesToBase64, base64ToBytes, log } from './util.js?v=202612310053';

const IN_RATE = 16000;
const OUT_RATE = 24000;
// Пик выше этого — похоже на речь рядом с телефоном, а не на фон
const LOUD = 0.15;

let ctx = null;

export function audioContext() {
  if (!ctx || ctx.state === 'closed') {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    // iOS приостанавливает контекст сам — уведомление, Siri, смена наушников.
    // Без возобновления микрофон перестаёт отдавать звук, а очередь ответа
    // не доигрывает: живой режим молча зависает, никакой ошибки нет.
    ctx.onstatechange = () => {
      log(`звук: контекст ${ctx.state}`);
      if (ctx.state !== 'running' && ctx.state !== 'closed' && micInUse) {
        ctx.resume().catch(() => {});
      }
    };
  }
  return ctx;
}

let micInUse = false;
/// Пока идёт живой режим или запись, контекст должен работать — возобновляем.
export function keepAudioRunning(on) {
  micInUse = on;
  if (on && ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
}

/// Звуковая сессия iOS. Стоит хоть раз включить микрофон — iOS переводит её
/// в режим «звонок», и любой звук (озвучка карточки!) идёт в разговорный
/// динамик у уха. Пока микрофон не нужен, возвращаем обычное воспроизведение.
// Аудиосессия iOS меняет состояние при звонке, Siri, диктовке — в журнал,
// чтобы «волна молчит» можно было связать с причиной.
try {
  if (navigator.audioSession && 'onstatechange' in navigator.audioSession) {
    navigator.audioSession.onstatechange = () => log(`звук: аудиосессия ${navigator.audioSession.state}`);
  }
} catch {}

export function setAudioMode(recording) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = recording ? 'play-and-record' : 'playback';
  } catch {}
}

function downsample(input, fromRate) {
  if (fromRate === IN_RATE) return input;
  const ratio = fromRate / IN_RATE;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio < 1) {
    // Источник тише 16 кГц — так бывает с Bluetooth-гарнитурой (профиль HFP, 8 кГц).
    // Усреднение здесь давало start === end и обнуляло каждый второй отсчёт:
    // поверх речи ложился меандр. Растягиваем линейной интерполяцией.
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const a = Math.floor(pos);
      const b = Math.min(a + 1, input.length - 1);
      const frac = pos - a;
      out[i] = input[a] * (1 - frac) + input[b] * frac;
    }
    return out;
  }
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(Math.floor((i + 1) * ratio), input.length);
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

function floatToPCM16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/** Захват микрофона: отдаёт чанки PCM16 16 кГц в onChunk и/или копит их для записи. */
export class Microphone {
  constructor() {
    this.stream = null;
    this.source = null;
    this.processor = null;
    this.muted = false;
    this.onChunk = null;
    this.recording = null; // массив Int16Array, когда идёт запись фразы
  }

  get active() { return !!this.processor; }

  /// Повторный вызов во время запуска ждёт тот же запуск: иначе второй тап
  /// (или «волна» и сразу микрофон) захватывал микрофон дважды, и лишний
  /// захват жил до перезагрузки — с оранжевой точкой iOS после «Выключить».
  start() {
    if (this.processor) return Promise.resolve();
    if (!this._starting) this._starting = this._start().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _start() {
    const gen = this.gen = (this.gen || 0) + 1;
    setAudioMode(true);
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    // Пока ждали разрешение, микрофон уже выключили — захват сразу отпускаем
    if (gen !== this.gen) {
      stream.getTracks().forEach(t => t.stop());
      throw Object.assign(new Error('запуск микрофона отменён'), { cancelled: true });
    }
    this.stream = stream;
    try {
      const ac = audioContext();
      await ac.resume();
      if (gen !== this.gen) throw Object.assign(new Error('запуск микрофона отменён'), { cancelled: true });
      log(`микрофон: ${ac.sampleRate} Гц, состояние ${ac.state}`);

      // Звонок, Siri, диктовка могут заглушить дорожку молча: страница
      // продолжает получать тишину. Хотя бы видно в журнале.
      const track = stream.getAudioTracks()[0];
      if (track) {
        track.onmute = () => log('микрофон: дорожку заглушила система');
        track.onunmute = () => log('микрофон: дорожка снова звучит');
        track.onended = () => log('микрофон: дорожку закрыла система');
      }
      this.lastFrameAt = performance.now();
      this.lastSignalAt = 0;
      this.loudFrames = 0;

      this.source = ac.createMediaStreamSource(stream);
      this.processor = ac.createScriptProcessor(4096, 1, 1);
      this.processor.onaudioprocess = (e) => {
        const data = e.inputBuffer.getChannelData(0);
        // Для сторожа «волны»: идут ли кадры вообще и есть ли в них хоть что-то
        // (заглушённая системой дорожка отдаёт ровный ноль).
        const now = performance.now();
        this.lastFrameAt = now;
        let peak = 0;
        for (let i = 0; i < data.length; i += 8) { const v = data[i] < 0 ? -data[i] : data[i]; if (v > peak) peak = v; }
        if (peak > 0) this.lastSignalAt = now;
        if (peak > LOUD) { this.loudFrames++; this.lastLoudAt = now; }
        const pcm = floatToPCM16(downsample(data, ac.sampleRate));
        if (this.recording) this.recording.push(pcm);
        this.onChunk?.(bytesToBase64(new Uint8Array(pcm.buffer)), this.muted);
      };
      // Глушим выход процессора, иначе микрофон уйдёт в динамик.
      const silent = ac.createGain();
      silent.gain.value = 0;
      this.source.connect(this.processor);
      this.processor.connect(silent);
      silent.connect(ac.destination);
    } catch (e) {
      this.stop();
      throw e;
    }
  }

  /// Одна строка для журнала: что с дорожкой и звуком, без содержания речи.
  info() {
    const t = this.stream?.getAudioTracks()[0];
    const age = this.lastFrameAt ? Math.round(performance.now() - this.lastFrameAt) : '—';
    return `микрофон ${t ? `${t.readyState}${t.muted ? ', заглушён системой' : ''}` : 'выключен'}, звук ${ctx?.state || '—'}, кадр ${age} мс назад`;
  }

  stop() {
    this.gen = (this.gen || 0) + 1;
    try { if (this.processor) { this.processor.onaudioprocess = null; this.processor.disconnect(); } } catch {}
    try { this.source?.disconnect(); } catch {}
    try { this.stream?.getTracks().forEach(t => { t.onmute = t.onunmute = t.onended = null; t.stop(); }); } catch {}
    this.processor = this.source = this.stream = null;
    this.recording = null;
    this.muted = false;
    setAudioMode(false);   // озвучка снова пойдёт в основной динамик
  }

  startRecording() { this.recording = []; }

  /** Останавливает запись и отдаёт WAV в base64 (или null, если слишком коротко). */
  stopRecording() {
    const chunks = this.recording || [];
    this.recording = null;
    const total = chunks.reduce((n, c) => n + c.length, 0);
    if (total < IN_RATE * 0.4) return null; // меньше 0.4 с
    const pcm = new Int16Array(total);
    let off = 0;
    for (const c of chunks) { pcm.set(c, off); off += c.length; }
    return bytesToBase64(wavFromPCM16(pcm, IN_RATE));
  }
}

export function wavFromPCM16(pcm, rate = IN_RATE) {
  const bytes = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(bytes.buffer);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  view.setUint32(4, 36 + pcm.byteLength, true);
  str(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);          // PCM
  view.setUint16(22, 1, true);          // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);   // byte rate
  view.setUint16(32, 2, true);          // block align
  view.setUint16(34, 16, true);         // bits
  str(36, 'data');
  view.setUint32(40, pcm.byteLength, true);
  bytes.set(new Uint8Array(pcm.buffer), 44);
  return bytes;
}

/** Очередь воспроизведения ответа модели (PCM 24 кГц кусками). */
export class Player {
  constructor(onSpeakingChange) {
    this.onSpeakingChange = onSpeakingChange;
    this.head = 0;
    this.pending = 0;
    this.speaking = false;
    this.unmuteTimer = null;
    this.generation = 0;
    this.sources = new Set();   // запущенные куски — их нужно уметь оборвать
    this.env = [];              // когда динамик говорит громко: { t, loud } каждые 20 мс
  }

  /// Должен ли микрофон прямо сейчас слышать динамик: 1 — тот громко говорит уже
  /// треть секунды (какой бы ни была задержка звука), 0 — у него пауза, -1 — договорил.
  echo() {
    const now = ctx?.currentTime || 0;
    if (now > this.head + 0.15) return -1;
    while (this.env.length && this.env[0].t < now - 1) this.env.shift();
    const w = this.env.filter(e => e.t > now - 0.35 && e.t <= now);
    return w.length >= 14 && w.filter(e => e.loud).length >= w.length * 0.8 ? 1 : 0;
  }

  enqueue(base64) {
    const ac = audioContext();
    const bytes = base64ToBytes(base64);
    const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    if (!int16.length) return;

    const buf = ac.createBuffer(1, int16.length, OUT_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < int16.length; i++) ch[i] = int16[i] / 32768;

    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(ac.destination);

    const now = ac.currentTime;
    if (this.head < now) this.head = now + 0.06;
    src.start(this.head);
    for (let i = 0; i + 480 <= ch.length; i += 480) {
      let sum = 0;
      for (let k = i; k < i + 480; k++) sum += ch[k] * ch[k];
      this.env.push({ t: this.head + i / OUT_RATE, loud: sum / 480 > 0.0004 });
    }
    this.head += buf.duration;

    const gen = this.generation;
    this.pending++;
    this.sources.add(src);
    this._setSpeaking(true);
    src.onended = () => {
      this.sources.delete(src);
      if (gen !== this.generation) return;
      this.pending = Math.max(0, this.pending - 1);
      if (this.pending === 0) this._scheduleUnmute();
    };
  }

  /** Собеседник перебил модель — выбрасываем недоигранный хвост.
   *  Счётчиков мало: запущенный AudioBufferSourceNode доиграет буфер до конца,
   *  сколько бы флагов мы ни сбросили, — его нужно именно остановить, иначе
   *  прежний перевод звучит поверх нового. */
  flush() {
    this.generation++;
    for (const src of this.sources) {
      try { src.onended = null; src.stop(); } catch {}
    }
    this.sources.clear();
    this.env = [];
    this.pending = 0;
    this.head = ctx ? ctx.currentTime : 0;
    this._setSpeaking(false);
  }

  reset() { this.flush(); }

  _setSpeaking(v) {
    if (v && this.unmuteTimer) { clearTimeout(this.unmuteTimer); this.unmuteTimer = null; }
    // Сторож: «говорю» держится, пока не доиграет последний кусок. Если iOS
    // приостановит звук, onended не придёт никогда, и микрофон останется
    // заглушённым навсегда. Ждём расчётный конец очереди плюс запас.
    clearTimeout(this.watchdog);
    if (v) {
      const left = ctx ? Math.max(0, this.head - ctx.currentTime) : 0;
      this.watchdog = setTimeout(() => {
        if (!this.speaking) return;
        log('звук: очередь не доиграла — снимаю заглушку микрофона');
        this.flush();
      }, left * 1000 + 3000);
    }
    if (this.speaking === v) return;
    this.speaking = v;
    this.onSpeakingChange?.(v);
  }

  // Пауза перед размьютом: пережидаем сетевой джиттер и хвост звука из динамика.
  _scheduleUnmute() {
    clearTimeout(this.unmuteTimer);
    this.unmuteTimer = setTimeout(() => {
      this.unmuteTimer = null;
      if (this.pending === 0) this._setSpeaking(false);
    }, 400);
  }
}

/** Системная озвучка (для кнопки «🔊» и показа собеседнику).
 *  Сообщает о начале и конце речи: в живом режиме микрофон обязан молчать,
 *  пока говорит динамик, иначе модель слышит собственную озвучку. */
export const speaker = {
  onSpeakingChange: null,
  speaking: false,

  speak(text, lang, rate) { this.speakAll([{ text, lang }], rate); },

  /// Несколько реплик подряд, каждая своим языком; «говорю» — от первой до последней.
  speakAll(list, rate = 0.95) {
    list = list.filter(x => x.text);
    if (!('speechSynthesis' in window) || !list.length) return;
    this.stop();
    if (!micInUse) setAudioMode(false);
    let started = false;
    const done = () => this._set(false);
    const queue = list.map(({ text, lang }, i) => {
      const u = new SpeechSynthesisUtterance(text), last = i === list.length - 1;
      u.lang = lang;
      u.rate = rate;
      const voices = speechSynthesis.getVoices().filter(v => v.lang?.replace('_', '-').startsWith(lang.slice(0, 2)));
      const best = voices.find(v => /enhanced|premium|siri/i.test(v.name)) || voices[0];
      if (best) u.voice = best;
      u.onstart = () => { started = true; this._set(true); };
      u.onend = () => { if (last) done(); };
      u.onerror = (e) => { log(`озвучка: ошибка ${e.error || ''}`); if (last) done(); };
      return u;
    });
    const text = list.map(x => x.text).join(' ');
    // Страховка: на iOS onend изредка не приходит, и микрофон остался бы
    // заглушённым навсегда. ~14 знаков в секунду при rate 0.95, плюс запас.
    clearTimeout(this._guard);
    this._guard = setTimeout(() => {
      if (!started) log('озвучка не началась — iOS ждёт нажатия');
      done();
    }, 2000 + (text.length / (14 * rate / 0.95)) * 1000);
    for (const u of queue) speechSynthesis.speak(u);
  },

  stop() {
    clearTimeout(this._guard);
    try { speechSynthesis.cancel(); } catch {}
    this._set(false);
  },

  /// Вызывать синхронно внутри нажатия: беззвучная фраза снимает запрет iOS
  /// на речь без жеста. Без onstart — микрофон волны она не глушит.
  unlock() {
    if (this._unlocked || !('speechSynthesis' in window)) return;
    this._unlocked = true;
    try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch {}
  },

  _set(v) {
    if (this.speaking === v) return;
    this.speaking = v;
    this.onSpeakingChange?.(v);
  },
};

// Голоса на iOS подгружаются лениво: без этого первая фраза читается
// системным голосом по умолчанию, а не лучшим вьетнамским.
if ('speechSynthesis' in window) {
  speechSynthesis.getVoices();
  speechSynthesis.addEventListener?.('voiceschanged', () => speechSynthesis.getVoices());
}

/** Сжатие фото перед отправкой, JPEG. Ограничиваем площадь (maxArea), а не
 *  только длинную сторону: длинное меню из Zalo 1080×5400 иначе ужималось
 *  в полосу 320×1600 со шрифтом 8–12 px. Обычное фото 4:3 — как и было, 1600×1200. */
export function compressImage(file, maxSide = 4096, quality = 0.72, maxArea = 1600 * 1200) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      // Исключение в обработчике само промис не отклонит — добавление фото ждало бы вечно.
      try {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height), Math.sqrt(maxArea / (img.width * img.height)));
        const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        // По умолчанию сглаживание грубое — мелкий шрифт и знаки тона расплываются.
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({ dataUrl, base64: dataUrl.split(',')[1] });
      } catch (e) {
        reject(e);
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Не удалось прочитать фото')); };
    img.src = url;
  });
}

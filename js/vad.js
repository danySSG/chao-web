// Где начинается и кончается реплика — решает приложение, а не сервер.
//
// 30.12.2026, поле: «переводчик отвечает мне от лица собеседника». На стенде с гулом
// кафе (речь громче фона на 16 дБ) серверный детектор не замечал конца фразы, держал её
// до следующей и переводил со сдвигом на реплику: спросил «Как тебя зовут?» — слышишь
// по-русски «Привет, как дела?», свою же прошлую фразу. Здесь порог считается от
// текущего фона, поэтому ровный гул за речь не принимается.

const RATE = 16000;
const FRAME = 320;            // 20 мс
const FLOOR_FRAMES = 150;     // фон — по последним 3 с
// Ровный звук (мотор, кондиционер, шум, который телефон сам разгоняет в тишине) — фон,
// каким бы громким он ни был: речь за 0.8 с гуляет на 15–30 дБ, а он — на 1–4.
const STEADY_FRAMES = 40, STEADY_DB = 5;
const START_DB = 9;           // речь начинается: настолько громче фона…
// …и продолжается, пока громче середины между фоном и голосом говорящего (в этих
// пределах над фоном): гул чужих голосов то и дело выскакивает над самым тихим уровнем.
const STOP_MIN = 5, STOP_MAX = 16;
const BLIP = 4;               // одиночный всплеск в паузе не отменяет её, а чуть отодвигает
const MIN_FLOOR = -58;        // тише этого фон не считаем: иначе шорох в тишине — «речь»
const START_NEED = 6;         // громких кадров из последних 10 — щелчок посуды не речь
const PAUSE = 12;             // 240 мс — уже пауза, а не стык слогов
const PREROLL = 25;           // 500 мс до начала: первый слог тихий
const MAX_FRAMES = 1500;      // 30 с без паузы — отдаём, что есть
const OVERHEARD_MAX = RATE * 8;

export class TurnDetector {
  /// endMs — сколько тишины считать концом реплики.
  constructor(endMs) {
    this.endFrames = Math.round(endMs / 20);
    this.levels = [];
    this.floor = MIN_FLOOR;
    this.reset();
  }

  /// Забыть начатую реплику (микрофон заглушили). Фон помним — место то же.
  reset() {
    this.active = false;
    this.rest = new Int16Array(0);
    this.pre = [];
    this.recent = [];
    this.quiet = 0;
    this.voice = -90;     // уровень голоса говорящего
    this.length = 0;
    this.voiced = 0;      // кадров с голосом
    this.hush = 0;        // текущая пауза внутри реплики…
    this.gap = 0;         // …самая длинная из тех, после которых заговорили снова,
    this.pauses = 0;      // …и сколько их было заметных
    this.beats = 0;       // слогов: подъёмов громкости
    this.smooth = null; this.low = 0; this.high = 0; this.rising = false;
  }

  /// Принимает кусок PCM16, отдаёт события по порядку:
  /// { audio: Int16Array } — звук реплики; { end, sec, over, voiced, gap, pauses, beats } —
  /// реплика кончилась: сколько длилась, на сколько дБ голос громче фона, сколько секунд
  /// в ней голоса, самая длинная пауза внутри (мс), число пауз и слогов в секунду голоса.
  feed(pcm) {
    const all = new Int16Array(this.rest.length + pcm.length);
    all.set(this.rest); all.set(pcm, this.rest.length);
    const out = [];
    let from = this.active ? 0 : -1;   // начало ещё не отданного звука реплики
    let i = 0;
    for (; i + FRAME <= all.length; i += FRAME) {
      const frame = all.subarray(i, i + FRAME);
      let sum = 0;
      for (let k = 0; k < FRAME; k++) sum += frame[k] * frame[k];
      const db = 10 * Math.log10(sum / FRAME / 1073741824 + 1e-10);
      const floor = this._floor(db);

      if (!this.active) {
        this.pre.push(frame.slice());
        if (this.pre.length > PREROLL) this.pre.shift();
        this.recent.push(db > floor + START_DB ? 1 : 0);
        if (this.recent.length > 10) this.recent.shift();
        if (this.recent.reduce((a, b) => a + b, 0) >= START_NEED) {
          this.active = true;
          this.quiet = 0;
          this.voice = db;
          this.length = this.pre.length;
          this.voiced = START_NEED; this.hush = this.gap = this.pauses = this.beats = 0; this.smooth = null;
          out.push({ audio: join(this.pre) });
          this.pre = []; this.recent = [];
          from = i + FRAME;
        }
        continue;
      }
      this.length++;
      this.voice = db > this.voice ? this.voice + (db - this.voice) * 0.3 : this.voice - 0.05;
      const over = Math.min(STOP_MAX, Math.max(STOP_MIN, (this.voice - floor) / 2));
      const loud = db > floor + over;
      this.quiet = loud ? Math.max(0, this.quiet - BLIP) : this.quiet + 1;
      if (loud) { this.voiced++; this.gap = Math.max(this.gap, this.hush); if (this.hush >= PAUSE) this.pauses++; this.hush = 0; } else this.hush++;
      this._beat(db);
      if (this.quiet >= this.endFrames || this.length >= MAX_FRAMES) {
        if (i + FRAME > from) out.push({ audio: all.slice(from, i + FRAME) });
        out.push({ end: true, sec: this.length / 50, over: Math.round(this.voice - floor), voiced: this.voiced / 50, gap: this.gap * 20, pauses: this.pauses, beats: this.beats / (this.voiced / 50) });
        this.active = false;
        from = -1;
      }
    }
    if (this.active && i > from) out.push({ audio: all.slice(from, i) });
    this.rest = all.slice(i);
    return out;
  }

  /// Слог — громкость поднялась на 5 дБ после спада: речь даёт их 3–6 в секунду.
  _beat(db) {
    this.smooth = this.smooth === null ? db : this.smooth + (db - this.smooth) * 0.5;
    const v = this.smooth;
    if (this.rising) { if (v > this.high) this.high = v; else if (v < this.high - 5) { this.rising = false; this.low = v; } }
    else if (v < this.low) this.low = v;
    else if (v > this.low + 5) { this.rising = true; this.high = v; this.beats++; }
  }

  /// Фон — уровень самых тихих 15% кадров за 3 с: между слогами речь проваливается
  /// до фона, поэтому говорящий сам себе порог не поднимает.
  _floor(db) {
    this.levels.push(db);
    if (this.levels.length > FLOOR_FRAMES) this.levels.shift();
    if (!this.sorted || this.levels.length < 25 || ++this.tick % 5 === 0) {
      this.tick = 0;
      this.sorted = [...this.levels].sort((a, b) => a - b);
      const last = this.levels.slice(-STEADY_FRAMES).sort((a, b) => a - b), n = last.length;
      this.steady = n === STEADY_FRAMES && last[Math.floor(n * 0.9)] - last[Math.floor(n * 0.1)] < STEADY_DB ? last[n >> 1] : -99;
    }
    return this.floor = Math.max(MIN_FLOOR, this.steady, this.sorted[Math.floor(this.sorted.length * 0.15)]);
  }
}

const levelOf = (pcm) => { let s = 0; for (let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i]; return 10 * Math.log10(s / (pcm.length || 1) / 1073741824 + 1e-10); };

/// Что слышно, пока звучит перевод. Микрофон в это время заглушён — иначе волна
/// переводила бы сама себя, — но собеседник часто отвечает, не дослушав, и от «Em không
/// biết, để em hỏi lại nha» оставалось «lại nha» → «Повторите, пожалуйста» (30.12.2026).
/// Поэтому звук копим, а когда динамик замолчит, решаем: слышен ли в микрофоне сам
/// динамик. Громкая речь динамика, а в микрофоне тихо — эхоподавление справилось, и
/// всё громкое сказал человек. Слышен — берём только то, что прозвучало после него.
export class Overheard {
  constructor() { this.trust = null; this.locked = false; this.ambient = -90; this.clear(); }

  clear() { this.on = false; this.parts = []; this.loud = 0; this.still = 0; this.size = 0; }

  start(floor) {
    this.clear();
    this.on = true;
    this.limit = Math.max(floor + 8, this.ambient + 5);
  }

  /// Обычный уровень в паузах, когда никто не говорит: в кафе он выше самого тихого.
  idle(pcm) { const db = levelOf(pcm); this.ambient = this.ambient < -89 ? db : this.ambient + (db - this.ambient) * 0.1; }

  /// echo: 1 — динамик сейчас говорит громко, 0 — у него пауза, -1 — уже договорил.
  add(pcm, echo) {
    if (!this.on) return;
    const db = levelOf(pcm);
    if (echo === 1) { this.loud++; if (db < this.limit) this.still++; }
    this.parts.push({ pcm, after: echo < 0, voice: db > this.limit });
    this.size += pcm.length;
    while (this.size > OVERHEARD_MAX) this.size -= this.parts.shift().pcm.length;
  }

  /// → { clean, all, tail, head, late }: late — говорили уже в момент, когда динамик смолк.
  take() {
    if (!this.on) return null;
    const { parts, loud, still } = this, was = this.trust;
    // Однажды убедились, что динамик не слышен, — дальше громко поверх него говорит
    // человек. Обратно закрывает только узнанный собственный голос (locked).
    if (loud >= 4 && this.trust !== true) this.trust = still / loud >= 0.4;
    // Перевод оборвался, едва начавшись: эха там на долю секунды, а человек говорит
    const clean = !this.locked && (this.trust ?? this.size < RATE * 0.7);
    const tail = parts.filter(p => p.after), glue = (list) => { const o = new Int16Array(list.reduce((n, p) => n + p.pcm.length, 0)); let at = 0; for (const p of list) { o.set(p.pcm, at); at += p.pcm.length; } return o; };
    const r = { clean, changed: was !== this.trust, share: loud ? still / loud : 0, spoke: parts.some(p => p.voice),
      all: glue(parts), tail: glue(tail), head: glue(parts.filter(p => !p.after).slice(-30)), late: tail.slice(0, 2).some(p => p.voice) };
    this.clear();
    return r;
  }
}

function join(frames) {
  const out = new Int16Array(frames.length * FRAME);
  frames.forEach((f, k) => out.set(f, k * FRAME));
  return out;
}

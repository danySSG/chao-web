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
const START_DB = 9;           // речь начинается: настолько громче фона…
// …и продолжается, пока громче середины между фоном и голосом говорящего (в этих
// пределах над фоном): гул чужих голосов то и дело выскакивает над самым тихим уровнем.
const STOP_MIN = 5, STOP_MAX = 16;
const BLIP = 4;               // одиночный всплеск в паузе не отменяет её, а чуть отодвигает
const MIN_FLOOR = -58;        // тише этого фон не считаем: иначе шорох в тишине — «речь»
const START_NEED = 6;         // громких кадров из последних 10 — щелчок посуды не речь
const PREROLL = 25;           // 500 мс до начала: первый слог тихий
const MAX_FRAMES = 1500;      // 30 с без паузы — отдаём, что есть

export class TurnDetector {
  /// endMs — сколько тишины считать концом реплики.
  constructor(endMs) {
    this.endFrames = Math.round(endMs / 20);
    this.levels = [];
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
  }

  /// Принимает кусок PCM16, отдаёт события по порядку:
  /// { audio: Int16Array } — звук реплики; { end, sec, over } — реплика кончилась:
  /// сколько длилась и на сколько дБ голос громче фона.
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
          out.push({ audio: join(this.pre) });
          this.pre = []; this.recent = [];
          from = i + FRAME;
        }
        continue;
      }
      this.length++;
      this.voice = db > this.voice ? this.voice + (db - this.voice) * 0.3 : this.voice - 0.05;
      const over = Math.min(STOP_MAX, Math.max(STOP_MIN, (this.voice - floor) / 2));
      this.quiet = db > floor + over ? Math.max(0, this.quiet - BLIP) : this.quiet + 1;
      if (this.quiet >= this.endFrames || this.length >= MAX_FRAMES) {
        if (i + FRAME > from) out.push({ audio: all.slice(from, i + FRAME) });
        out.push({ end: true, sec: this.length / 50, over: Math.round(this.voice - floor) });
        this.active = false;
        from = -1;
      }
    }
    if (this.active && i > from) out.push({ audio: all.slice(from, i) });
    this.rest = all.slice(i);
    return out;
  }

  /// Фон — уровень самых тихих 15% кадров за 3 с: между слогами речь проваливается
  /// до фона, поэтому говорящий сам себе порог не поднимает.
  _floor(db) {
    this.levels.push(db);
    if (this.levels.length > FLOOR_FRAMES) this.levels.shift();
    if (!this.sorted || this.levels.length < 25 || ++this.tick % 5 === 0) {
      this.tick = 0;
      this.sorted = [...this.levels].sort((a, b) => a - b);
    }
    return Math.max(MIN_FLOOR, this.sorted[Math.floor(this.sorted.length * 0.15)]);
  }
}

function join(frames) {
  const out = new Int16Array(frames.length * FRAME);
  frames.forEach((f, k) => out.set(f, k * FRAME));
  return out;
}

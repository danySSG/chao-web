// «Микрофон» и «динамик» вокруг настоящего LiveSession приложения.
// Звук уходит в реальном темпе чанками по 100 мс (иначе детектор речи ведёт себя
// не как в жизни); пока «звучит» ответ модели, микрофон заглушён и серверу
// уходит audioStreamEnd — ровно как refreshMicMute в app.js.
import { LOGS, noise, concat, b64, sleep, wav } from './common.mjs';

const CH = 1600; // 100 мс при 16 кГц

export async function openSession(mod) {
  const st = { ready: false, errs: [], turns: [], playEnd: 0, speaking: false, muted: false, lastMsg: Date.now(), firstAudioAt: null, logFrom: LOGS.length };
  const live = new mod.LiveSession({
    onTurn: (t, tr) => st.turns.push({ t, tr, at: Date.now() }),
    // как repairTurn в app.js: не перевод — перевести запись обычным путём
    onSuspect: async (t, pcm, { unsure, spare, voice, missed } = {}) => {
      st.suspects = (st.suspects || 0) + 1; st.lastMsg = Date.now() + 8000;
      st.busy = (st.busy || 0) + 1;
      const tag = st.tag, t0 = Date.now();   // на какую реплику это ответ
      let list = [], put = (t, tr) => st.turns.push({ t, tr, at: Date.now(), re: true, tag, sec: (Date.now() - t0) / 1000 });
      try { // старая версия приложения (CHAO_JS) умеет переводить запись только целиком
        list = !pcm ? [await mod.gemini.translateText(t)] : mod.gemini.translateTurns ? await mod.gemini.translateTurns(wav(pcm), '', voice) : [await mod.gemini.translateAudio(wav(pcm), '', 'again')];
        if (missed) list = list.filter(r => (r.sourceLanguage === 'ru') !== (missed === 'ru'));
        list.forEach(r => put(`перепроверка${pcm ? ' записи' : ''}: [${r.sourceLanguage}] ${r.transcript}`, r.translation));
      } catch (e) { if (spare?.text) put('про запас: ' + spare.heard, spare.text); else if (!unsure && !missed) put('перепроверка не вышла: ' + e.message, ''); }
      st.lastMsg = Date.now(); st.busy--;
      return list.length > 0;
    },
    onAudio: (d) => {
      st.lastMsg = Date.now();
      if (st.firstAudioAt === null) st.firstAudioAt = Date.now();
      st.playEnd = Math.max(Date.now(), st.playEnd) + Buffer.from(d, 'base64').length / 48; // 24 кГц s16 → мс
      st.speaking = true;
    },
    onInterrupted: () => { st.playEnd = Date.now(); },
    onState: (s) => { if (s === 'listening') st.ready = true; },
    onError: (m) => st.errs.push(m),
  });
  const t0 = Date.now();
  live.start();
  while (!st.ready && !st.errs.length && Date.now() - t0 < 15000) await sleep(50);
  st.connectMs = Date.now() - t0;

  /// Говорит speech, потом тишину, пока done(elapsedMs, speechMs) не скажет «хватит».
  st.speak = async (speech, done) => {
    const start = Date.now(), speechMs = speech.length / 16;
    st.firstAudioAt = null;
    let i = 0;
    for (;;) {
      const now = Date.now();
      if (st.speaking && now >= st.playEnd + 400) st.speaking = false;   // как Player._scheduleUnmute
      if (!st.muted && st.speaking) { st.mutedAt = now; if (live.pause) live.pause(); else live.endAudioStream(); }
      else if (st.muted && !st.speaking) live.resume?.();
      st.muted = st.speaking;
      const due = Math.floor((now - start) / 100);
      while (i < due) {
        const off = i * CH;
        let ch = off < speech.length ? speech.slice(off, off + CH) : (st.fill ? st.fill(CH) : noise(CH));
        if (ch.length < CH) ch = concat([ch, st.fill ? st.fill(CH - ch.length) : noise(CH - ch.length)]);
        // эха на стенде нет: микрофон слышит только людей
        if (!st.muted) live.sendAudio(b64(ch)); else live.overhear?.(b64(ch), now > st.playEnd + 150 ? -1 : now > st.mutedAt + 350 ? 1 : 0);
        i++;
      }
      if (done(now - start, speechMs)) break;
      await sleep(20);
    }
    return { start, speechMs, lat: st.firstAudioAt ? st.firstAudioAt - (start + speechMs) : null };
  };
  st.logs = () => LOGS.slice(st.logFrom).map(x => x[1]).filter(l => !/соединение открыто|сессия готова/.test(l));
  st.stop = () => live.stop();
  return st;
}

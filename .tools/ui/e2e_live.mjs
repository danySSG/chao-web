// Живой режим целиком: настоящая страница в Chrome, вместо микрофона — запись с речью,
// перевод — через настоящий Gemini. Проверяет то, чего не видит стенд моделей:
// захват звука, глушение на время ответа, ленту, статусы, CSP.
//   node e2e_live.mjs [реплики=a1,b1,c2,b2 или j5+j9] [--cafe] [--echo] [--break] [--quick=мс]
// --echo — динамик слышен микрофону: перевод возвращается тише и с опозданием 250 мс.
// --break — первый ответ сервера подменяется на «Давайте поищем подходящие варианты»
// (срыв, пойманный 30.12.2026): он не должен ни прозвучать, ни попасть в ленту.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { KEY, PIECES, utterance, noise, concat, b64, sleep } from '../modeltest/common.mjs';
import { street } from '../modeltest/roles.mjs';

const HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ROOT = process.env.CHAO_ROOT || HOME;   // другая версия приложения — сравнить «до и после»
const args = process.argv.slice(2), CAFE = args.includes('--cafe') ? 0.4 : 0, BREAK = args.includes('--break'), ECHO = args.includes('--echo');
const ids = (args.find(a => !a.startsWith('--')) || 'a1,b1,c2,b2').split(',');
// «j5+j9» — двое почти без паузы: в ленте должны быть обе реплики
const want = ids.flatMap(x => x.split('+')), voiceOf = (x) => concat(x.split('+').flatMap((id, i) => (i ? [noise(6400), utterance(id)] : [utterance(id)])));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chao-e2e-'));

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
const server = http.createServer((q, r) => {
  const f = path.join(ROOT, decodeURIComponent(q.url.split('?')[0]).replace(/\/$/, '/index.html'));
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); r.end(fs.readFileSync(f));
}).listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const URL_ = process.env.CHAO_URL || `http://localhost:${server.address().port}/`;   // CHAO_URL — проверить выложенный сайт

const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${tmp}/profile`, '--no-first-run', '--window-size=414,896', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((r, j) => { let s = ''; chrome.stderr.on('data', d => { s += d; const m = s.match(/ws:\/\/\S+/); if (m) r(m[0]); }); setTimeout(() => j(new Error('Chrome не запустился')), 20000); });
const finish = (code) => { try { chrome.kill(); } catch {} server.close(); setTimeout(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(code); }, 800); };

const port = new URL(wsUrl).port;
const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
const cdp = new WebSocket(page.webSocketDebuggerUrl); await new Promise(r => cdp.onopen = r);
let n = 0; const wait = new Map(), errors = [], journal = [];
cdp.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { wait.get(m.id)?.(m); wait.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description?.slice(0, 200) || 'исключение');
  if (m.method === 'Runtime.consoleAPICalled') { const t = m.params.args.map(a => a.value ?? '').join(' '); if (/Content Security Policy/i.test(t)) errors.push(t); if (/Live|волна|перевод|микрофон|Gemini|gemini/.test(t)) journal.push(t); }
  if (m.method === 'Log.entryAdded' && /Content Security/i.test(m.params.entry.text)) errors.push(m.params.entry.text); };
const send = (method, params = {}) => new Promise(r => { wait.set(++n, r); cdp.send(JSON.stringify({ id: n, method, params })); });
const ev = async (expression) => { const m = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (m.result.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description || 'ошибка страницы'); return m.result.result.value; };
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
// «Микрофон»: фон играет всегда, реплики подкладывает __say. Подставное устройство
// самого Chrome отдаёт тишину (файл не пускает песочница), поэтому поток свой.
await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
  let ac, out; const buf = (b) => { const s = atob(b), n = s.length >> 1, f = ac.createBuffer(1, n, 16000), d = f.getChannelData(0); for (let i = 0; i < n; i++) { const v = s.charCodeAt(2 * i) | (s.charCodeAt(2 * i + 1) << 8); d[i] = (v > 32767 ? v - 65536 : v) / 32768; } return f; };
  const put = (f, loop, gain = 1, at = 0) => { const n = ac.createBufferSource(), g = ac.createGain(); n.buffer = f; n.loop = loop; g.gain.value = gain; n.connect(g); g.connect(out); __start.call(n, ac.currentTime + at); };
  const __start = AudioBufferSourceNode.prototype.start; window.__played = 0;
  window.__playEnd = 0;
  AudioBufferSourceNode.prototype.start = function (when = 0) { window.__played += this.buffer.duration;
    if (performance.now() > window.__playEnd) window.__playN = (window.__playN || 0) + 1;   // новый перевод, а не его продолжение
    window.__playAt = performance.now();
    window.__playEnd = Math.max(window.__playEnd, performance.now() + (Math.max(0, when - this.context.currentTime) + this.buffer.duration) * 1000);
    if (${ECHO} && ac) { const c = ac.createBuffer(1, this.buffer.length, this.buffer.sampleRate); c.copyToChannel(this.buffer.getChannelData(0), 0); put(c, false, 0.25, Math.max(0, when - this.context.currentTime) + 0.25); }
    return __start.call(this, when); };
  navigator.mediaDevices.getUserMedia = async () => { ac = new AudioContext(); await ac.resume(); out = ac.createMediaStreamDestination(); put(buf(window.__bed), true); return out.stream; };
  window.__saidN = 0;
  window.__say = (b) => put(buf(b), false);
  // сказать через ms после конца перевода (меньше нуля — не дослушав)
  window.__sayAfter = (b, ms) => new Promise((ok) => { const f = buf(b); const t = setInterval(() => { if ((window.__playN || 0) <= window.__saidN || performance.now() - window.__playAt < 350) return; const left = window.__playEnd - performance.now() + ms; if (left > 60) return; clearInterval(t); window.__saidN = window.__playN; put(f, false, 1, Math.max(0, left / 1000)); ok(Math.round(left)); }, 10); setTimeout(() => { clearInterval(t); ok(null); }, 20000); });
})();` });
if (BREAK) await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
  const Real = WebSocket; let broken = false;
  window.WebSocket = class extends Real { set onmessage(f) { super.onmessage = async (ev) => {
    if (broken) return f(ev);
    const raw = ev.data instanceof ArrayBuffer ? new TextDecoder().decode(ev.data) : typeof ev.data === 'string' ? ev.data : await ev.data.text();
    const m = JSON.parse(raw), sc = m.serverContent;
    if (sc && sc.outputTranscription) { sc.outputTranscription.text = 'Давайте поищем подходящие варианты.'; broken = true; }
    f({ data: JSON.stringify(m) }); }; } };
})();` });
await send('Page.navigate', { url: URL_ }); await sleep(1200);
await ev(`localStorage.setItem('chao.key', ${JSON.stringify(KEY)}); location.reload()`); await sleep(process.env.CHAO_URL ? 6000 : 2500);
await ev(`window.__said = []; { const s = speechSynthesis.speak.bind(speechSynthesis); speechSynthesis.speak = (u) => { if (u.text.trim()) { window.__said.push(u.lang + ': ' + u.text); u.addEventListener('end', () => { window.__playN = (window.__playN || 0) + 1; window.__playEnd = performance.now(); }); } s(u); }; } window.__bed = ${JSON.stringify(b64(street(noise(16000 * 6), 'bed', CAFE)))}; 0`);
await ev(`document.getElementById('liveBtn').click()`);
const status = [], count = () => ev(`((x) => (x?.messages || x || []).length)(JSON.parse(localStorage.getItem('chao.current') || 'null'))`);
const look = async () => { const s = await ev(`document.getElementById('statusLine').classList.contains('hidden') ? '' : document.getElementById('statusText').textContent`); if (s !== status.at(-1)) status.push(s); return s; };
const until = async (f, ms) => { const t = Date.now(); while (Date.now() - t < ms) { const s = await look(); if (await f(s)) return true; await sleep(100); } return false; };
const idle = async () => { await until((s) => /^(слушаю|шумно)/.test(s), 15000); };
await idle(); if (!status.some(x => /^слушаю/.test(x))) { console.log('ПРОВАЛ волна не включилась:', status.join(' | '), '\n', journal.slice(-8).join('\n '), errors.join('\n ')); finish(1); await sleep(5000); }
await sleep(3200);   // фон микрофона приложение узнаёт за 3 с
// --quick=мс — ответ начинается через столько после конца перевода (−600 — перебивая)
const QUICK = args.find(a => a.startsWith('--quick='))?.split('=')[1];
if (QUICK !== undefined) {
  const p = (id) => JSON.stringify(b64(utterance(id)));
  await ev(`window.__chain = (async () => { for (const [a, ms] of [${ids.slice(1).map(id => `[${p(id)}, ${QUICK}]`).join(',')}]) await window.__sayAfter(a, ms); })(); window.__say(${p(ids[0])}); 0`);
  await until(async () => (await count()) >= ids.length, 12000 * ids.length); await sleep(1500);
} else for (const id of ids) {
  const had = await count(), a = voiceOf(id), need = had + id.split('+').length;
  await ev(`window.__say(${JSON.stringify(b64(CAFE ? a.map(x => x * 0.45) : a))}); 0`);
  await until(async () => (await count()) >= need, a.length / 16 + 16000);
  await idle(); await sleep(ECHO ? 2500 : 700);
}
await sleep(ECHO ? 4000 : 500);
const cur = await ev(`localStorage.getItem('chao.current')`);
const msgs = ((x) => x?.messages || x || [])(JSON.parse(cur || 'null'));
const played = await ev('window.__played'), said = await ev('window.__said');
const png = await send('Page.captureScreenshot', { format: 'png' });
fs.mkdirSync(path.join(HOME, '.tools/modeltest/out'), { recursive: true });
const pic = path.join(HOME, '.tools/modeltest/out', `e2e${BREAK ? '-break' : ''}${CAFE ? '-cafe' : ''}.png`); fs.writeFileSync(pic, Buffer.from(png.result.data, 'base64'));

let bad = 0; const ok = (t, c, x = '') => { if (!c) bad++; console.log(`${c ? 'ок    ' : 'ПРОВАЛ'} ${t}${c ? '' : '  ' + x}`); };
for (const m of msgs) console.log(`   ${m.failed ? 'НЕУДАЧА ' + m.error : `[говорит ${m.sourceLanguage}] «${m.transcript}» → «${m.translation}»${m.via ? ' (вторым путём)' : ''}`}`);
ok('реплик в ленте столько, сколько сказано', msgs.length === want.length, `${msgs.length} из ${want.length}`);
ok('каждая — от того, кто говорил, и переведена на другой язык', msgs.every((m, i) => !m.failed && m.sourceLanguage === PIECES[want[i]]?.lang && /[а-яё]/i.test(m.translation) === (m.sourceLanguage !== 'ru')), JSON.stringify(msgs.map(m => m.sourceLanguage)));
ok('перевод прозвучал', played + said.length > 0, `звук ${played} с, голос ${said.length}`);
if (BREAK) ok('подменённый ответ модели не показан и не озвучен', !msgs.some(m => /поищем/.test(m.translation)) && !said.some(t => /поищем/.test(t)) && msgs[0]?.via === 'text', JSON.stringify(said));
ok('статусы сменялись: слушаю → слышу → перевожу', ['слушаю', 'слышу', 'перевожу'].every(w => status.some(s => s.startsWith(w))) , status.join(' | '));
ok('ошибок страницы и CSP нет', !errors.length, errors.join('\n'));
console.log('журнал:'); for (const l of journal.filter(l => /Live|волна/.test(l)).slice(-14)) console.log('   ' + l);
console.log(`снимок: ${pic}`);
finish(bad ? 1 : 0);

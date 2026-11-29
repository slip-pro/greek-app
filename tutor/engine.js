// Движок урока: ведёт по этапам, открывает голосовую сессию на каждый этап,
// выполняет вызовы инструментов репетитора и рисует экран.
import { GeminiLive, Player, Mic } from './live.js';
import l01 from './lesson-01.js';
import l02 from './lesson-02.js';

const LESSONS = [l01, l02];
let lesson = l01;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LS = { key: 'grk_gemini_key', cfg: 'grk_tutor_cfg', log: 'grk_tutor_lessons', state: 'grk_tutor_state' };
const DEFAULTS = { model: 'gemini-3.8-live', voiceTutor: 'Kore', voiceChar: 'Puck' };

const TOOLS = {
  tutor: [
    { name: 'show_item', description: 'Показать на экране слово или фразу из материала этапа. reveal=false — только греческое, reveal=true — с чтением и переводом.',
      parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' }, reveal: { type: 'BOOLEAN' } }, required: ['id', 'reveal'] } },
    { name: 'show_text', description: 'Показать на экране короткий текст по-русски, например вопрос «Как сказать: спасибо?».',
      parameters: { type: 'OBJECT', properties: { text: { type: 'STRING' } }, required: ['text'] } },
    { name: 'mark_item', description: 'Записать результат ученика по слову: ok — сразу верно, shaky — со второй попытки или с подсказкой, fail — не получилось.',
      parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' }, result: { type: 'STRING', enum: ['ok', 'shaky', 'fail'] }, note: { type: 'STRING' } }, required: ['id', 'result'] } },
    { name: 'remember', description: 'Запомнить факт об ученике: имя, уровень, что даётся трудно.',
      parameters: { type: 'OBJECT', properties: { fact: { type: 'STRING' } }, required: ['fact'] } },
    { name: 'stage_done', description: 'Завершить этап. summary — итог этапа в одном-двух предложениях.',
      parameters: { type: 'OBJECT', properties: { summary: { type: 'STRING' } }, required: ['summary'] } },
  ],
  character: [
    { name: 'goal_done', description: 'Отметить, что посетитель выполнил цель сцены с номером n.',
      parameters: { type: 'OBJECT', properties: { n: { type: 'INTEGER' } }, required: ['n'] } },
    { name: 'stage_done', description: 'Завершить сцену. summary — итог по-русски: что посетитель сказал сам, где запнулся.',
      parameters: { type: 'OBJECT', properties: { summary: { type: 'STRING' } }, required: ['summary'] } },
  ],
};

const S = {
  cfg: { ...DEFAULTS }, demo: false, si: -1, session: null, player: new Player(), mic: new Mic(),
  marks: {}, facts: [], summaries: [], goalsDone: new Set(), sceneLines: [], log: [],
  talking: false, said: '', heard: '', subs: true, stageStart: 0, nudged: false, done: false,
  doneAt: 0, turnAfterDone: false, timer: null, shown: null, startedAt: 0, advancing: false,
};
const stage = () => lesson.stages[S.si];
const itemById = (id) => {
  for (const l of [lesson, ...LESSONS]) for (const st of l.stages) for (const it of st.items) if (it.id === id) return it;
  return null;
};

// ---------- память между уроками (пока в браузере) ----------
function loadState() {
  try { const st = JSON.parse(localStorage.getItem(LS.state) || '{}'); return { facts: st.facts || [], items: st.items || {}, done: st.done || [] }; }
  catch (e) { return { facts: [], items: {}, done: [] }; }
}
function saveState(st) { try { localStorage.setItem(LS.state, JSON.stringify(st)); } catch (e) {} }
// Что повторять: сначала то, что не получилось, потом шаткое, потом остальное из прошлых уроков.
function pickDebts(max = 6) {
  const st = loadState(); const own = new Set(lesson.stages.flatMap((x) => x.items.map((i) => i.id)));
  const rank = { fail: 0, shaky: 1, ok: 2 };
  let ids = Object.entries(st.items).filter(([id]) => !own.has(id) && itemById(id))
    .sort((a, b) => (rank[a[1].result] - rank[b[1].result]) || (a[1].at < b[1].at ? -1 : 1)).map(([id]) => id);
  if (!ids.length) { // прошлый урок не проходили в этом браузере: берём его фразы
    const prev = LESSONS.slice(0, LESSONS.indexOf(lesson)).flatMap((l) => l.stages.filter((x) => x.role === 'tutor').flatMap((x) => x.items.map((i) => i.id)));
    ids = prev.slice(-max);
  }
  return ids.slice(0, max).map((id) => ({ ...itemById(id), prev: st.items[id] ? st.items[id].result : null }));
}
// Подставляет в этапы слова из прошлых уроков, на которые урок ссылается.
function prepare(l) {
  for (const st of l.stages) {
    if (st.refs && !st._refsDone) { st.items = st.items.concat(st.refs.map(itemById).filter(Boolean).map((i) => ({ ...i }))); st._refsDone = true; }
  }
}
const logEv = (type, data) => S.log.push({ t: Date.now() - S.startedAt, stage: stage() ? stage().id : null, type, ...data });

// ---------- сборка инструкции для этапа ----------
function buildSystem(st) {
  const parts = [lesson.rules[st.role]];
  if (st.role === 'tutor') {
    if (S.facts.length) parts.push('Что известно об ученике:\n' + S.facts.map((f) => '- ' + f).join('\n'));
    if (S.summaries.length) parts.push('Итоги прошлых этапов:\n' + S.summaries.map((s) => `- ${s.title}: ${s.text}`).join('\n'));
    const marked = Object.entries(S.marks);
    if (marked.length) parts.push('Отметки по словам:\n' + marked.map(([id, m]) => `- ${itemById(id) ? itemById(id).gr : id}: ${m.result}${m.note ? ' (' + m.note + ')' : ''}`).join('\n'));
    if (st.id === 'wrap') {
      const sc = lesson.stages.find((x) => x.goals);
      const goals = sc ? sc.goals.map((g) => `- ${g.text}: ${S.goalsDone.has(g.n) ? 'выполнено' : 'не выполнено'}`).join('\n') : '';
      const lines = S.sceneLines.map((l) => `${l.who === 'me' ? 'Ученик' : 'Персонаж'}: ${l.text}`).join('\n');
      parts.push(`Отчёт о сцене «${sc ? sc.title : ''}».\nЦели:\n${goals}\nРасшифровка (может содержать ошибки распознавания):\n${lines || '(пусто)'}`);
    }
  }
  parts.push(st.prompt);
  if (st.items.length) parts.push('Материал этапа (id | греческое | чтение | перевод | заметка для тебя):\n' + st.items.map((i) => `${i.id} | ${i.gr} | ${i.translit} | ${i.ru} | ${i.note || ''}${i.prev ? ' | в прошлый раз: ' + i.prev : ''}`).join('\n'));
  return parts.join('\n\n');
}

// ---------- экран ----------
function setStatus(kind, text) { const el = $('status'); el.dataset.kind = kind; el.textContent = text; }
function renderBar() {
  $('dots').innerHTML = lesson.stages.map((st, i) => `<i class="${i < S.si ? 'past' : i === S.si ? 'now' : ''}"></i>`).join('');
  $('stageTitle').textContent = stage().title;
  $('who').textContent = stage().role === 'tutor' ? 'Дафни' : (stage().who || 'Персонаж');
  $('who').dataset.role = stage().role;
}
function showGoal() {
  const st = stage(); S.shown = { kind: 'goal' };
  let html = `<div class="kicker">${esc(st.title)}</div><div class="goal">${esc(st.goal)}</div>`;
  if (st.goals) html += '<ul class="goals">' + st.goals.map((g) => `<li class="${S.goalsDone.has(g.n) ? 'ok' : ''}" data-n="${g.n}"><span class="tick"></span>${esc(g.text)}</li>`).join('') + '</ul><div id="hint" class="hint" hidden></div>';
  $('center').innerHTML = html;
}
function showItem(id, reveal) {
  const it = itemById(id); if (!it) return { error: `нет элемента ${id}` };
  S.shown = { kind: 'item', id, reveal: !!reveal };
  const m = S.marks[id];
  $('center').innerHTML = `<div class="gr">${esc(it.gr)}</div>` +
    (reveal ? `<div class="tr">${esc(it.translit)}</div><div class="ru">${esc(it.ru)}</div>`
            : `<button class="btn ghost small" id="peek">Показать чтение</button>`) +
    (m ? `<div class="mark ${m.result}">${{ ok: 'получилось', shaky: 'с подсказкой', fail: 'повторим' }[m.result]}</div>` : '');
  const peek = $('peek');
  if (peek) peek.onclick = () => { logEv('peek', { id }); showItem(id, true); };
  return 'ok';
}
function showText(text) { S.shown = { kind: 'text' }; $('center').innerHTML = `<div class="ask">${esc(text)}</div>`; return 'ok'; }
function renderSubs() {
  $('subs').textContent = S.subs ? S.said : '';
  $('subs').hidden = !S.subs || !S.said;
  $('heard').textContent = S.heard ? 'Услышано: ' + S.heard : '';
  $('btnSubs').classList.toggle('on', S.subs);
}
function fail(msg) {
  setStatus('error', 'Ошибка');
  $('center').innerHTML = `<div class="ask">${esc(msg)}</div><div class="row" style="justify-content:center;margin-top:14px"><button class="btn primary" id="retry">Повторить этап</button></div>`;
  $('retry').onclick = () => runStage(S.si);
}

// ---------- инструменты ----------
function onTool(name, a) {
  logEv('tool', { name, args: a });
  if (name === 'show_item') return showItem(a.id, a.reveal);
  if (name === 'show_text') return showText(a.text || '');
  if (name === 'mark_item') {
    if (!itemById(a.id)) return { error: `нет элемента ${a.id}` };
    S.marks[a.id] = { result: a.result, note: a.note || '' };
    if (S.shown && S.shown.kind === 'item' && S.shown.id === a.id) showItem(a.id, S.shown.reveal);
    return 'ok';
  }
  if (name === 'remember') { if (a.fact) S.facts.push(a.fact); return 'ok'; }
  if (name === 'goal_done') {
    S.goalsDone.add(Number(a.n));
    const li = document.querySelector(`.goals li[data-n="${Number(a.n)}"]`); if (li) li.classList.add('ok');
    const h = $('hint'); if (h) h.hidden = true;
    return 'ok';
  }
  if (name === 'stage_done') {
    S.summaries.push({ id: stage().id, title: stage().title, text: a.summary || '' });
    S.done = true; S.doneAt = Date.now(); S.turnAfterDone = false;
    return 'ok';
  }
  return { error: 'неизвестный инструмент' };
}

// ---------- ход этапа ----------
function flushTurn() {
  const who = stage().role === 'tutor' ? 'tutor' : 'character';
  if (S.heard.trim()) { logEv('heard', { text: S.heard.trim() }); if (stage().goals) S.sceneLines.push({ who: 'me', text: S.heard.trim() }); }
  if (S.said.trim()) { logEv('said', { who, text: S.said.trim() }); if (stage().goals) S.sceneLines.push({ who, text: S.said.trim() }); }
}
function handlers() {
  return {
    onAudio: (bytes, rate) => { if (S.talking) return; setStatus('speaking', 'говорит'); S.player.playPcm16(bytes, rate); },
    onSaid: (t) => { if (S.newTurn) { S.said = ''; S.newTurn = false; } S.said += t; renderSubs(); },
    onHeard: (t) => { S.heard += t; renderSubs(); },
    onInterrupted: () => S.player.stop(),
    onTool,
    onTurnComplete: () => {
      flushTurn(); S.newTurn = true; S.heard = '';
      if (S.done) S.turnAfterDone = true;
      if (!S.player.playing) setStatus('idle', 'ждёт тебя');
      maybeAdvance();
    },
    onClose: ({ byUs, code, reason }) => { if (!byUs && !S.advancing) fail(`Связь с репетитором прервалась${reason ? ': ' + reason : ` (код ${code})`}.`); },
  };
}
function maybeAdvance() {
  if (!S.done || S.advancing) return;
  const waited = Date.now() - S.doneAt;
  if ((S.turnAfterDone && !S.player.playing) || waited > 12000) advance();
}
function advance() {
  if (S.advancing) return; S.advancing = true;
  clearInterval(S.timer);
  if (S.talking) talkStop();
  if (S.session) S.session.close();
  S.player.stop();
  advanceFrom(S.si);
}
function advanceFrom(i) { if (i + 1 < lesson.stages.length) runStage(i + 1); else finish(); }
async function runStage(i) {
  S.si = i; S.done = false; S.nudged = false; S.advancing = false; S.said = ''; S.heard = ''; S.newTurn = true;
  S.subs = stage().role === 'tutor';
  if (stage().goals) { S.goalsDone = new Set(); S.sceneLines = []; }
  if (stage().dynamic === 'debts') {
    stage().items = pickDebts();
    if (!stage().items.length) { S.summaries.push({ id: stage().id, title: stage().title, text: 'повторять нечего' }); S.advancing = true; advanceFrom(i); return; }
  }
  renderBar(); showGoal(); renderSubs(); setStatus('connecting', 'подключается');
  logEv('stage_start', {});
  const st = stage();
  const opts = {
    apiKey: S.cfg.key, model: S.cfg.model, voice: st.role === 'tutor' ? S.cfg.voiceTutor : S.cfg.voiceChar,
    systemInstruction: buildSystem(st), tools: TOOLS[st.role], handlers: handlers(),
  };
  S.session = S.demo ? new DemoLive(opts, st) : new GeminiLive(opts);
  try { await S.session.connect(); } catch (e) { fail(e.message + ' Проверь ключ и название модели в настройках.'); return; }
  S.mic.onChunk = (b) => { if (S.session) S.session.talkChunk(b); };
  S.stageStart = Date.now();
  S.session.sendText(st.role === 'tutor' ? '[Начало этапа. Начинай.]' : '[Посетитель сел за столик. Начинай сцену.]');
  setStatus('thinking', 'думает');
  clearInterval(S.timer);
  S.timer = setInterval(tick, 1000);
}
function tick() {
  const st = stage(); const sec = (Date.now() - S.stageStart) / 1000;
  const left = Math.max(0, Math.round(st.minutes * 60 - sec));
  $('clock').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  if (!S.nudged && sec > st.minutes * 60 && !S.talking && !S.done) {
    S.nudged = true; logEv('time_up', {});
    S.session.sendText('[Время этапа вышло. Заверши одной фразой и вызови stage_done.]');
  }
  if (sec > st.minutes * 60 + 120 && !S.done) { logEv('forced_next', {}); S.summaries.push({ id: st.id, title: st.title, text: 'этап прерван по времени' }); advance(); }
  maybeAdvance();
}

// ---------- кнопки ----------
function talkStart() {
  if (S.talking || !S.session || !S.session.ready) return;
  S.talking = true; S.player.stop(); S.heard = ''; renderSubs();
  S.mic.start(); S.session.talkStart();
  $('btnTalk').classList.add('down'); setStatus('listening', 'слушает');
}
function talkStop() {
  if (!S.talking) return;
  S.talking = false; S.mic.stop();
  if (S.session) S.session.talkEnd();
  $('btnTalk').classList.remove('down'); setStatus('thinking', 'думает');
}
function wire() {
  const b = $('btnTalk');
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); talkStart(); });
  for (const ev of ['pointerup', 'pointercancel']) b.addEventListener(ev, talkStop);
  document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.repeat && !$('lesson').hidden && e.target.tagName !== 'INPUT') { e.preventDefault(); talkStart(); } });
  document.addEventListener('keyup', (e) => { if (e.code === 'Space') talkStop(); });
  $('btnHint').onclick = () => {
    logEv('hint', {});
    const st = stage();
    if (st.goals) {
      const g = st.goals.find((x) => !S.goalsDone.has(x.n)); const h = $('hint');
      if (g && h) { h.hidden = false; h.innerHTML = `<span>Скажи:</span> <b>${esc(g.hint)}</b>`; }
    } else if (S.session) { S.player.stop(); S.session.sendText('[Ученик просит подсказку. Дай короткий намёк, не готовый ответ.]'); }
  };
  $('btnAgain').onclick = () => { logEv('again', {}); if (S.session) { S.player.stop(); S.session.sendText('[Ученик просит повторить последнюю реплику ещё раз, медленнее.]'); } };
  $('btnSelf').onclick = () => { const t = S.mic.lastTake(); if (t.length) { logEv('self', {}); S.player.stop(); S.player.playPcm16(t, 16000); } };
  $('btnSubs').onclick = () => { S.subs = !S.subs; renderSubs(); };
  $('btnNext').onclick = () => { if (S.advancing) return; logEv('skip', {}); if (!S.done) S.summaries.push({ id: stage().id, title: stage().title, text: 'ученик перешёл дальше сам' }); advance(); };
  $('btnStart').onclick = () => begin(false);
  $('btnDemo').onclick = () => begin(true);
  $('btnLog').onclick = downloadLog;
  $('btnRestart').onclick = () => location.reload();
  $('btnReset').onclick = () => { if (confirm('Стереть прогресс по урокам в этом браузере?')) { localStorage.removeItem(LS.state); renderPicker(); } };
}
function renderPicker() {
  const st = loadState();
  const next = LESSONS.find((l) => !st.done.includes(l.id)) || LESSONS[LESSONS.length - 1];
  if (!S.pick) S.pick = next.id;
  $('lessons').innerHTML = LESSONS.map((l) => `<button class="pick${l.id === S.pick ? ' on' : ''}" data-id="${l.id}"><b>${esc(l.title)}</b><span>${st.done.includes(l.id) ? 'пройден' : l.id === next.id ? 'следующий' : ''}</span></button>`).join('');
  for (const b of $('lessons').querySelectorAll('.pick')) b.onclick = () => { S.pick = b.dataset.id; renderPicker(); };
  const cur = LESSONS.find((l) => l.id === S.pick);
  $('blurb').textContent = cur.blurb || 'Около 25 минут.';
}
function loadCfg() {
  try { Object.assign(S.cfg, JSON.parse(localStorage.getItem(LS.cfg) || '{}')); } catch (e) {}
  S.cfg.key = localStorage.getItem(LS.key) || '';
  $('inKey').value = S.cfg.key; $('inModel').value = S.cfg.model; $('inVoiceT').value = S.cfg.voiceTutor; $('inVoiceC').value = S.cfg.voiceChar;
}
async function begin(demo) {
  S.demo = demo;
  S.cfg.key = $('inKey').value.trim(); S.cfg.model = $('inModel').value.trim() || DEFAULTS.model;
  S.cfg.voiceTutor = $('inVoiceT').value.trim() || DEFAULTS.voiceTutor; S.cfg.voiceChar = $('inVoiceC').value.trim() || DEFAULTS.voiceChar;
  const msg = $('startMsg');
  if (!demo) {
    if (!S.cfg.key) { msg.textContent = 'Вставь ключ Gemini. Он сохранится только в этом браузере.'; return; }
    try { localStorage.setItem(LS.key, S.cfg.key); localStorage.setItem(LS.cfg, JSON.stringify({ model: S.cfg.model, voiceTutor: S.cfg.voiceTutor, voiceChar: S.cfg.voiceChar })); } catch (e) {}
    try { await S.mic.init(); } catch (e) { msg.textContent = 'Нет доступа к микрофону. Разреши его для этой страницы и нажми ещё раз.'; return; }
    S.player.ensure();
  }
  lesson = LESSONS.find((l) => l.id === S.pick) || LESSONS[0];
  prepare(lesson);
  S.startedAt = Date.now(); S.log = []; S.marks = {}; S.facts = loadState().facts.slice(-12); S.summaries = [];
  $('start').hidden = true; $('lesson').hidden = false; $('controls').hidden = false;
  runStage(0);
}

// ---------- конец урока ----------
function finish() {
  S.session = null; logEv('lesson_end', {});
  $('lesson').hidden = true; $('controls').hidden = true; $('end').hidden = false;
  const label = { ok: 'получилось', shaky: 'с подсказкой', fail: 'повторим' };
  const rows = lesson.stages.flatMap((st) => st.items).map((it) => {
    const m = S.marks[it.id];
    return `<tr><td class="g">${esc(it.gr)}</td><td>${esc(it.ru)}</td><td><span class="mark ${m ? m.result : 'none'}">${m ? label[m.result] : 'не дошли'}</span></td></tr>`;
  }).join('');
  const sc = lesson.stages.find((x) => x.goals);
  const goals = sc ? sc.goals.map((g) => `<li class="${S.goalsDone.has(g.n) ? 'ok' : ''}"><span class="tick"></span>${esc(g.text)}</li>`).join('') : '';
  $('endBody').innerHTML = `<h3>${esc(sc ? sc.title : 'Сцена')}</h3><ul class="goals">${goals}</ul><h3>Слова и фразы</h3><table class="res">${rows}</table>` +
    (S.summaries.length ? '<h3>Заметки репетитора</h3>' + S.summaries.map((s) => `<p class="muted"><b>${esc(s.title)}.</b> ${esc(s.text)}</p>`).join('') : '');
  if (!S.demo) {
    const st = loadState(); const at = new Date().toISOString();
    for (const [id, m] of Object.entries(S.marks)) st.items[id] = { result: m.result, at, lesson: lesson.id };
    st.facts = [...new Set(S.facts)].slice(-12);
    if (!st.done.includes(lesson.id)) st.done.push(lesson.id);
    saveState(st);
  }
  try {
    const all = JSON.parse(localStorage.getItem(LS.log) || '[]');
    all.push(record()); localStorage.setItem(LS.log, JSON.stringify(all.slice(-20)));
  } catch (e) {}
}
function record() {
  return { lesson: lesson.id, at: new Date(S.startedAt).toISOString(), demo: S.demo, model: S.cfg.model, voices: [S.cfg.voiceTutor, S.cfg.voiceChar],
    marks: S.marks, facts: S.facts, summaries: S.summaries, goalsDone: [...S.goalsDone], events: S.log };
}
function downloadLog() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(record(), null, 1)], { type: 'application/json' }));
  a.download = `urok-${lesson.id}-${new Date(S.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  a.click();
}

// ---------- демо без голоса: показывает ход урока по сценарию, без сети и микрофона ----------
class DemoLive {
  constructor(opts, st) { this.h = opts.handlers; this.st = st; this.ready = false; this.i = 0; this.phase = 0; this.g = 0; }
  async connect() { this.ready = true; }
  say(text, calls = []) {
    setTimeout(() => {
      if (!this.ready) return;
      for (const [n, a] of calls) this.h.onTool(n, a);
      this.h.onSaid(text); this.h.onTurnComplete();
    }, 350);
  }
  step() {
    const st = this.st;
    if (st.goals) {
      const lines = ['(демо) персонаж здоровается', '(демо) персонаж спрашивает', '(демо) персонаж отвечает', '(демо) персонаж прощается'];
      const calls = this.g > 0 && this.g <= st.goals.length ? [['goal_done', { n: this.g }]] : [];
      if (this.g >= st.goals.length) calls.push(['stage_done', { summary: 'демо: сцена пройдена' }]);
      this.say(lines[Math.min(this.g, lines.length - 1)], calls); this.g++; return;
    }
    const it = st.items[this.i];
    if (!it) { this.say('Этап закончен.', [['stage_done', { summary: 'демо: этап пройден' }]]); return; }
    if (this.phase === 0) { this.phase = 1; this.say(`(демо) Прочитай: ${it.gr}`, [['show_item', { id: it.id, reveal: false }]]); }
    else { this.phase = 0; this.i++; this.say(`(демо) Верно: ${it.translit} — ${it.ru}.`, [['show_item', { id: it.id, reveal: true }], ['mark_item', { id: it.id, result: 'ok' }]]); }
  }
  sendText() { this.step(); return true; }
  talkStart() { return true; }
  talkChunk() { return true; }
  talkEnd() { this.h.onHeard('(демо)'); this.step(); return true; }
  close() { this.ready = false; }
}

wire(); loadCfg(); renderPicker();
// Для автоматической проверки: состояние и ручки снаружи.
window.__tutor = { S, get lesson() { return lesson; }, LESSONS, buildSystem, talkStart, talkStop, loadState, pickDebts };

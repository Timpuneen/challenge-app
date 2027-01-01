'use strict';

/* ───────── состояние ─────────
 * Всё лежит в базе телефона (core.js), здесь только копия в памяти, чтобы рисовать сразу. */
const mem = {};
const store = {
  get: k => mem[k] ?? null,
  set(k, v) { mem[k] = v; return db.set(k, v).catch(() => toast('Телефон не даёт сохранить данные. Проверь свободное место')); },
};
let key = null, state = null;
let pending = {};   // отметки, ещё не дошедшие до таблицы

async function load() {
  for (const k of ['key', 'state', 'endpoint', 'vapid', 'joining', 'owner']) mem[k] = await db.get(k);
  key = store.get('key');
  state = mem.state = normalize(store.get('state'));
  pending = await db.pending();
}
let feedLimit = 7;
let installEvent = null;
let lostKey = '';
let loginMode = 'create';
let skipInstall = false;
let offline = false;
let shownError = '';
let ladderDay = null;
let shownHtml = '';

const $ = s => document.querySelector(s);
const app = $('#app'), sheet = $('#sheet');
const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const newKey = () => {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = '';
  while (s.length < 12) { const [b] = crypto.getRandomValues(new Uint8Array(1)); if (b < 248) s += abc[b % 31]; }
  return s;
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// Изменения, которые не ждут в очереди: настройки, подписка. Не пересекаются с отправкой отметок.
async function change(action, data) {
  await syncing;
  const s = await inTurn(() => api(key, action, data));
  await setState(s);
}

function setState(s) {
  state = normalize(s);
  return store.set('state', state);
}

let syncing = null;
function sync() {
  if (!key) return Promise.resolve();
  return syncing ||= (async () => {
    try {
      const { rejected } = await syncAll();
      if (rejected.length) toast(rejected[0]);
      offline = false;
      shownError = '';
    } catch (err) {
      offline = true;
      if (err.code === 'auth') {
        lostKey = key;
        await store.set('key', null);
        loginMode = 'key'; skipInstall = true;
        if (sheet.open) closeSheet();
      }
      if (err.code === 'left') { // вышел сам с другого телефона или убрали друзья
        await forget();
        if (sheet.open) closeSheet();
      }
      if (err.code !== 'network' && err.message !== shownError) toast(shownError = err.message);
    }
    await load().catch(() => {});
    syncing = null;
    render();
    if (Object.keys(pending).length) { if (offline) wakeLater(); else sync(); }
  })();
}

// Просим андроид разбудить нас, когда появится сеть, даже если приложение закрыто
const canWake = 'serviceWorker' in navigator && 'SyncManager' in window;
function wakeLater() {
  if (canWake) navigator.serviceWorker.ready.then(r => r.sync.register('send')).catch(() => {});
}

const myDays = () => mergeDays(state.me.days, pending);
// count: сколько отжиманий сделано. Общее число могло потом измениться, а сделанное остаётся сделанным.
const mark = (status, reason = '', date = today()) =>
  ({ status, reason, count: status === 'done' ? compute(state, pending).targets[date] || 1 : 0, at: Date.now(), tz });

// Этот телефон больше не связан с участником
async function forget() {
  lostKey = ''; loginMode = 'create'; skipInstall = true;
  await db.clearPending().catch(() => {});
  for (const k of ['key', 'state', 'endpoint', 'vapid', 'joining', 'owner']) await store.set(k, null);
  key = state = null; pending = {};
}

async function save(date, patch) {
  try { await db.queue(date, patch); } catch { return toast('Телефон не даёт сохранить отметку. Проверь свободное место'); }
  pending = await db.pending();
  wakeLater();
  sync(); // до render, чтобы не мигало «Нет связи»
  render();
}

/* ───────── уведомления ───────── */
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const b64ToBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Уведомления запрещены. Разреши их для «+1» в настройках телефона');
  await subscribe();
}

async function subscribe() {
  const reg = await Promise.race([navigator.serviceWorker.ready,
    new Promise((_, no) => setTimeout(() => no(new Error('Приложение не до конца загрузилось. Закрой его, открой снова и повтори')), 10000))]);
  let sub = await reg.pushManager.getSubscription();
  if (sub && store.get('vapid') !== state.vapid) { await sub.unsubscribe(); sub = null; }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(state.vapid) });
  await change('subscribe', { sub: sub.toJSON() });
  store.set('vapid', state.vapid);
  store.set('endpoint', sub.endpoint);
}

// Телефон иногда меняет адрес подписки, тогда сообщаем новый.
async function checkPush() {
  if (!key || !state || !pushSupported() || Notification.permission !== 'granted' || !store.get('endpoint')) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub || sub.endpoint !== store.get('endpoint') || store.get('vapid') !== state.vapid || !state.me.endpoint) { await subscribe(); render(); }
  } catch { /* попробуем при следующем запуске */ }
}

/* ───────── экраны ───────── */
function render() {
  if (!/^https?:/.test(window.API_URL || '')) return renderNoConfig();
  if (!key) return isStandalone || skipInstall ? renderLogin() : renderInstall();
  if (!state) { app.innerHTML = '<p class="soft">Загружаю…</p>' + (offline ? '<button class="link" data-do="retry">Попробовать ещё раз</button>' : ''); return; }
  renderHome();
}

function renderNoConfig() {
  app.innerHTML = `<div class="stack start"><h1>Осталось подключить таблицу</h1>
    <p>Открой файл config.js и вставь туда адрес веб-приложения Apps Script. Он заканчивается на /exec.</p></div>`;
}

function renderInstall() {
  app.innerHTML = `<div class="stack start">
    <h1>Каждый день на одно отжимание больше</h1>
    <p>Сначала добавь приложение на экран «Домой»: так оно сможет присылать напоминания.</p>
    ${isIOS ? `<ol class="steps">
        <li>Открой эту страницу в Safari и нажми «Поделиться».</li>
        <li>Выбери «На экран Домой» и подтверди.</li>
        <li>Открой «+1» с экрана «Домой» и войди уже там.</li></ol>`
      : installEvent ? '<button class="btn main" data-do="install">Установить</button>'
      : `<ol class="steps"><li>Открой эту страницу в Chrome, затем меню (три точки).</li>
        <li>Нажми «Добавить на главный экран» или «Установить».</li>
        <li>Открой «+1» с главного экрана.</li></ol>`}
    <button class="link" data-do="skip">Продолжить в браузере</button></div>`;
}

const sizes = (now, min = 1) => `<fieldset class="sizes"><legend>Сколько вас</legend><div>${[1, 2, 3, 4].map(n =>
  `<label><input type="radio" name="size" value="${n}" ${n === now ? 'checked' : ''} ${n < min ? 'disabled' : ''}><span>${n === 1 ? 'Соло' : n}</span></label>`).join('')}</div></fieldset>`;

function renderLogin() {
  const old = Object.fromEntries([...app.querySelectorAll('input:not([type=radio]), input:checked')].map(i => [i.name, i.value]));
  const m = loginMode;
  app.innerHTML = `<form class="stack start" data-form="login">
    <h1>${{ create: 'Начать челлендж', join: 'Войти в группу', key: 'Вернуться по ключу' }[m]}</h1>
    ${m !== 'key' ? `<label class="f">Как тебя зовут<input name="name" maxlength="20" required autocomplete="given-name" value="${esc(old.name)}"></label>` : ''}
    ${m === 'create' ? `${sizes(+old.size || 2)}<p class="small soft">Размер можно поменять потом. В группе стрик общий: он растёт, когда сделали все.</p>
      <label class="f">Первый день<input name="start" type="date" required value="${esc(old.start || today())}"></label>` : ''}
    ${m === 'join' ? '<label class="f">Код группы<input class="up" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="8" placeholder="6 символов"></label><p class="small soft">День входа уже считается: отметься сегодня до полуночи, иначе общий стрик сбросится.</p>' : ''}
    ${m === 'key' ? `<label class="f">Ключ входа<input class="up" name="key" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" placeholder="Он есть в настройках" value="${esc(lostKey)}"></label>` : ''}
    <button class="btn main">${m === 'create' ? 'Начать' : 'Войти'}</button>
    <div>
      ${m !== 'create' ? '<p><button type="button" class="link" data-mode="create">Начать новый челлендж</button></p>' : ''}
      ${m !== 'join' ? '<p><button type="button" class="link" data-mode="join">У меня есть код группы</button></p>' : ''}
      ${m !== 'key' ? '<p><button type="button" class="link" data-mode="key">Я уже участвую, есть ключ</button></p>' : ''}
    </div></form>`;
}

const GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/></svg>';

const solo = () => state.size === 1;
const streakWord = () => solo() ? 'Стрик' : 'Общий стрик';
const names = (c, ids) => ids.map(id => esc(c.members.find(m => m.id === id).name)).join(', ');

function renderHome() {
  const t = today(), scroll = ladderDay === t ? $('.ladder')?.scrollLeft : null;
  const top = `<div class="top"><p class="soft">${t >= state.start ? `День ${between(state.start, t) + 1}, ` : ''}${nice(t)}</p>
    <button class="icon" data-do="settings" aria-label="Настройки">${GEAR}</button></div>`;
  const c = compute(state, pending);

  const html = top + hero(c, t) + pushNotice() + team(c, t) + (t >= state.start ? ladder(c, t) + feed(c) : '') +
    (offline || Object.keys(pending).length && !syncing ? `<p class="soft small" style="margin-top:16px">Нет связи с таблицей. ${Object.keys(pending).length ? laterText() : 'Показываю последнее, что загрузилось.'}</p>` : '');
  if (html === shownHtml && app.querySelector('.top')) return;
  app.innerHTML = shownHtml = html;
  ladderDay = t;
  const l = $('.ladder');
  if (l) l.scrollLeft = scroll ?? Math.max(0, (between(state.start, t) + 1) * LW - l.clientWidth + 90);
}

const laterText = () => 'Отметка сохранена на телефоне. ' + (canWake ? 'Отправлю сам, когда появится сеть, приложение можно закрыть.'
  : pushHere() ? 'Отправлю, когда появится сеть: при следующем уведомлении или как только откроешь приложение.'
  : 'Отправлю, когда появится сеть и откроешь приложение. Включи уведомления, тогда смогу и в фоне.');

function hero(c, t) {
  if (t < state.start) return `<section class="hero"><div class="num">${between(t, state.start)}</div>
    <p class="what">${plural(between(t, state.start), 'день', 'дня', 'дней')} до старта</p><p class="sub">Начинаем ${nice(state.start)}.</p></section>`;
  const { g, me } = c, n = g.target, e = me.days[t] || {};
  const row = g.list.find(r => r.date === t), prev = g.list.find(r => r.date === shift(t, -1));
  const num = `<div class="num ${n > 99 ? 'long' : ''}">${n}</div>`;
  const note = e.note ? `<p class="sub">${esc(e.note)}</p>` : '';
  const others = row.waiting.filter(id => id !== me.id);
  // Почему сегодня именно столько
  let why = '';
  const guess = [...new Set(g.guess)];
  if (guess.length) why = offline ? 'Нет связи, поэтому число может измениться, когда она появится.'
    : `Ещё ждём за прошлый день: ${names(c, guess)}. Без отметки сегодня будет ${g.sure}, а стрик начнётся заново.`;
  else if (prev?.state === 'missed' && prev.streak) why = prev.missed.length === 1 && prev.missed[0] === me.id
    ? 'Вчера не было твоей отметки: стрик начинаем заново, число прежнее.' : `Вчера нет отметки: ${names(c, prev.missed)}. Стрик начинаем заново, число прежнее.`;
  why = `<p class="sub"><b>${streakWord()}: ${g.streak}</b></p>${why ? `<p class="sub">${why}</p>` : ''}`;

  if (!e.status) return `<section class="hero">${num}<p class="what">${pushups(n)} сегодня</p>${why}${note}
    <div class="acts"><button class="btn main" data-do="done">Выполнил</button>
      <button class="btn wide" data-do="excused">Уважительная причина</button>
      <button class="link wide" data-day="${t}">${e.note ? 'Изменить заметку' : 'Добавить заметку о дне'}</button></div></section>`;

  const tomorrow = row.state === 'missed' ? `Без отметки: ${names(c, row.missed)}. Стрик сброшен, завтра снова ${n}.`
    : others.length ? `Ждём: ${names(c, others)}. Если успеют все, завтра ${row.frozen ? `снова ${n}` : n + 1}.`
    : row.frozen ? `Стрик цел, завтра снова ${n}.` : `${solo() || c.active.length < 2 ? '' : 'Сделали все! '}Завтра ${n + 1}.`;
  // Число выросло уже после отметки: до таблицы дошла вчерашняя отметка друга
  const did = e.count || n, more = e.status === 'done' && did < n;
  const wait = pending[t]?.mark ? (offline ? ', ждёт сети' : ', отправляю') : '';
  return `<section class="hero ${e.status}">${num}<p class="what">${e.status === 'done' ? `${pushups(n)}, готово` : 'Уважительная причина'}</p>
    <p class="sub"><b>${streakWord()}: ${g.streak}</b></p>
    ${more ? `<p class="sub">Ты сделал ${did}, но пришла отметка за прошлый день и число выросло. День засчитан, а если хочешь честно, доделай ещё ${n - did}.</p>` : ''}
    ${e.reason ? `<p class="sub">${esc(e.reason)}</p>` : ''}<p class="sub">${tomorrow}</p>
    ${e.at ? `<p class="sub">Отмечено: ${markTime(e, me, t)}${wait}</p>` : ''}${note}
    <div class="acts">${more ? `<button class="btn main" data-do="done">Доделал, всего ${n}</button>` : ''}
      <button class="btn wide" data-day="${t}">${e.note ? 'Изменить' : 'Изменить или добавить заметку'}</button></div></section>`;
}

/* Время глазами обоих. Если часы показывают разное, пишем оба.
 * У чужой отметки: её время и «у тебя». У своей: моё время и время друзей, у кого часы другие. */
function bothTimes(at, m, zone, show) {
  const a = local(at, zone);
  const other = z => { const b = local(at, z); return b.day === a.day ? (b.time === a.time ? '' : b.time) : show(b); };
  if (m.id !== state.me.id) { const x = other(tz); return show(a) + (x && `, у тебя ${x}`); }
  const friends = state.friends.filter(f => !f.left), diff = friends.map(f => [f.name, other(f.tz)]).filter(x => x[1]);
  if (!diff.length) return show(a);
  return show(a) + (friends.length === 1 ? `, у друга ${diff[0][1]}` : ` (${diff.map(([n, x]) => `${esc(n)}: ${x}`).join(', ')})`);
}
const markTime = (e, m, day) => e.at ? bothTimes(e.at, m, e.tz || m.tz, x => (x.day === day ? '' : nice(x.day) + ' в ') + x.time) : '';
const updated = m => Date.parse(m.updated)
  ? bothTimes(Date.parse(m.updated), m, m.tz, x => (x.day === today() ? 'сегодня' : nice(x.day)) + ' в ' + x.time) : 'ещё не было';

const pushHere = () => !!state.me.endpoint && state.me.endpoint === store.get('endpoint');

function pushNotice() {
  if (pushHere()) return '';
  if (!pushSupported()) return isIOS && !isStandalone
    ? '<section class="block"><p>Напоминания на айфоне работают только в приложении с экрана «Домой». Установи его и войди там по ключу из настроек.</p></section>' : '';
  if (Notification.permission === 'denied') return '<section class="block"><p>Уведомления запрещены. Разреши их для «+1» в настройках телефона, чтобы получать напоминания.</p></section>';
  return `<section class="block notice"><p>Напомню в ${['12:00', state.me.r1, state.me.r2].filter(Boolean).sort().join(', ')} и около 23:55, если день ещё не отмечен.</p>
    <button class="btn main" data-do="push">Включить уведомления</button></section>`;
}

const STATUS = { done: 'готово', excused: 'уважительная причина' };
// Цвет участника: я всегда синий, остальные по порядку входа
const color = (c, m) => m.left ? 'mx' : 'm' + c.active.findIndex(x => x.id === m.id);
const cells = list => `<dl class="stats">${list.map(([v, k]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`;

/* Общий счёт и кто сегодня отметился. Личная статистика открывается по нажатию на человека. */
function team(c, t) {
  const rows = c.active.map(m => {
    const e = m.days[m.today];
    return `<button class="member ${color(c, m)}" data-member="${m.id}"><span class="dot ${e?.status || 'none'}"></span>
      <span><b class="who">${esc(m.name)}</b>
      <span>${e?.status ? [STATUS[e.status], markTime(e, m, m.today)].filter(Boolean).join(', ') : 'сегодня отметки пока нет'}</span>
      <span class="small soft">Запись в таблицу: ${updated(m)}</span></span>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button>`;
  }).join('');
  const free = state.size - c.active.length;
  return `<section class="block">${cells([[c.g.streak, solo() ? 'стрик' : 'общий стрик'], [c.g.best, 'лучший'], [c.total, solo() ? 'всего' : 'всего вместе']])}
    <div class="members">${rows}</div>
    ${free > 0 ? `<div class="invite"><p class="small soft">${free === 1 ? 'Ждём ещё одного' : `Ждём ещё ${free}`}. Код группы</p><p class="code">${esc(state.group)}</p>
      <button class="btn in" data-do="share">Позвать</button></div>` : ''}</section>`;
}

function openMember(id) {
  const c = compute(state, pending), m = c.active.find(x => x.id === id);
  if (!m) return;
  const s = m.stats, mine = m.id === c.me.id;
  sheet.innerHTML = `<div class="stack">
    <div class="head"><h2>${esc(m.name)}</h2><button type="button" class="link" data-do="close">Закрыть</button></div>
    ${cells([[s.streak, 'личный стрик'], [s.best, 'лучший'], [s.total, 'всего отжиманий'], [s.done, 'дней сделано'], [s.excused, 'по причине'], [s.missed, 'пропущено']])}
    ${solo() ? '' : '<p class="small soft">Личный стрик считает только свои дни подряд. Число отжиманий на день одно на всю группу и при сбросе стрика не уменьшается.</p>'}
    <p class="small soft">Последняя запись в таблицу: ${updated(m)}</p>
    ${mine || state.owner !== c.me.id ? '' : `<button type="button" class="link bad" data-do="kick" data-id="${m.id}">Убрать из группы</button>`}</div>`;
  sheet.showModal();
}

/* Лесенка: столбец это общее число на день, под ним отметки каждого. */
const LW = 20;
function ladder(c, t) {
  const { g } = c, H = 92, base = H + 4, group = c.active.length > 1;
  const n = Math.max(g.list.length + 7, 16);
  const days = g.list.map(r => ({ ...r }));
  for (let next = g.next; days.length < n; next++) days.push({ date: shift(state.start, days.length), target: next, state: 'future' });
  const max = Math.max(8, ...days.map(d => d.target));
  const px = v => 9 + v / max * (H - 9); // даже у единицы есть высота, чтобы контур оставался фигурой, а не чёрточкой
  const now = between(state.start, t);
  const box = (x, y, w, h, kind, fill) => kind === 'outline'
    ? `<rect x="${x + 1}" y="${y + 1}" width="${w - 2}" height="${h - 2}" rx="2.5" fill="none" stroke="${fill}" stroke-width="2"/>`
    : `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3.5" fill="${fill}"${kind === 'solid' ? '' : ` opacity="${kind}"`}/>`;
  const cross = (x, y, r) => `<path d="M${x - r} ${y - r}l${2 * r} ${2 * r}m0-${2 * r}l-${2 * r} ${2 * r}" stroke="var(--bad)" stroke-width="2.5" stroke-linecap="round"/>`;
  let svg = '';
  days.forEach((d, i) => {
    const x = i * LW + 3, cx = i * LW + LW / 2, h = Math.round(px(d.target));
    if (d.state === 'missed') svg += cross(cx, base - 8, 4);
    else svg += box(x, base - h, LW - 6, h, { done: 'solid', frozen: 'outline', open: i > now ? .14 : .45, future: .14 }[d.state], 'var(--me)');
    const num = i + 1, near = Math.abs(i - now) === 1 || (num > 99 && Math.abs(i - now) === 2);
    if (i === now || ((num === 1 || num % 5 === 0) && !near)) svg += `<text x="${cx}" y="${base + 16}" text-anchor="middle"${i === now ? ' class="now"' : ''}>${num}</text>`;
    if (group) c.active.forEach((m, k) => {
      const st = m.days[d.date]?.status, y = base + 26 + k * 18, fill = `var(--m${k})`;
      if (d.date > m.today && !st) return;
      if (st === 'done') svg += box(x + 1, y, 12, 12, 'solid', fill);
      else if (st === 'excused') svg += box(x + 1, y, 12, 12, 'outline', fill);
      else if (m.joined && d.date < m.joined) return;
      else if (d.date === m.today) svg += box(x + 1, y, 12, 12, .3, fill);
      else svg += cross(cx, y + 6, 3.5);
    });
  });
  const height = base + (group ? 26 + c.active.length * 18 : 22);
  const legend = group ? `<p class="legend small">${c.active.map(m => `<span class="${color(c, m)}"><span class="dot"></span>${esc(m.name)}</span>`).join('')}</p>` : '';
  return `<section class="block"><h2>Лесенка</h2><div class="ladder" tabindex="0" role="img"
    aria-label="Отжимания по дням. ${streakWord()}: ${g.streak}, лучший: ${g.best}.">
    <svg width="${n * LW}" height="${height}" viewBox="0 0 ${n * LW} ${height}" aria-hidden="true">${svg}</svg></div>${legend}
    <p class="small soft" style="margin-top:10px">Полупрозрачный: день ещё идёт. Контур: уважительная причина. Крестик: нет отметки, стрик сброшен.</p></section>`;
}

const DAY_RESULT = { done: 'сделали все', frozen: 'стрик на месте', missed: 'стрик сброшен', open: 'день идёт' };

function feed(c) {
  const line = (m, date) => {
    const d = m.days[date] || {}, mine = m.id === c.me.id;
    const open = !d.status && date >= m.today;
    if (date > m.today && !d.status || m.left && date >= m.left) return '';
    const early = !d.status && !!m.joined && date < m.joined;
    if (early && !mine) return '';
    const n = d.count || c.targets[date];
    const txt = d.status === 'done' ? `${n} ${pushups(n)}` : d.status === 'excused' ? 'уважительная причина'
      : open ? 'отметки пока нет' : early ? 'до входа в приложение, можно отметить' : 'не выполнил';
    let time = '';
    if (d.status && d.at) {
      time = 'Отмечено: ' + markTime(d, m, date);
      if (mine && pending[date]?.mark) time += ', ещё не отправлено';
      // Отметка пролежала на телефоне без сети: показываем, когда она дошла
      else if (d.received - d.at > 6e5) time += `. Дошло: ${bothTimes(d.received, m, m.tz, x => nice(x.day) + ' в ' + x.time)}`;
    }
    const body = `<span class="dot ${d.status || (open || early ? 'none' : 'missed')}"></span><span><p><b>${esc(m.name)}</b>: ${txt}</p>
      ${time ? `<p class="small soft">${time}</p>` : ''}
      ${d.reason ? `<p>${esc(d.reason)}</p>` : ''}${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}</span>`;
    const cls = `ent ${color(c, m)}`;
    return mine ? `<button class="${cls}" data-day="${date}">${body}</button>` : `<div class="${cls}">${body}</div>`;
  };
  const all = c.g.list.slice().reverse();
  const rows = all.slice(0, feedLimit).map(r => `<div class="day"><p class="head"><time datetime="${r.date}">${nice(r.date)}</time>
    ${c.members.length > 1 ? `<span class="small soft">${DAY_RESULT[r.state]}</span>` : ''}</p>${c.members.map(m => line(m, r.date)).join('')}</div>`).join('');
  return `<section class="block"><h2>Дни</h2>${rows}${all.length > feedLimit ? '<button class="link more" data-do="more">Показать ещё</button>' : ''}</section>`;
}

/* ───────── шторка дня ───────── */
let draft = null;
// Статус меняется только в свой день. Исключение: дни до входа в приложение можно заполнить один раз.
function canMark(date, e) {
  return date === today() || (!!state.me.joined && date < state.me.joined && (!e.at || !!pending[date]?.mark) && (!e.status || !!pending[date]?.mark));
}
function openDay(date, preset) {
  const e = myDays()[date] || {};
  draft = { date, status: preset || e.status || '', was: e.status || '', wasReason: e.reason || '', wasNote: e.note || '', open: canMark(date, e) };
  const opts = [['done', 'Выполнил'], ['excused', 'Уважительная причина']];
  sheet.innerHTML = `<form class="stack" data-form="day">
    <div class="head"><h2>${nice(date)}</h2><button type="button" class="link" data-do="close">Закрыть</button></div>
    ${draft.open ? `<div class="seg">${opts.map(([v, l]) => `<button type="button" data-status="${v}">${l}</button>`).join('')}</div>
    <label class="f" id="reason">Что за причина<textarea name="reason" maxlength="300" rows="2">${esc(e.reason)}</textarea></label>`
      : `<p>${e.status === 'done' ? 'Выполнил' : e.status ? 'Уважительная причина' : 'Не выполнил'}${e.reason ? ': ' + esc(e.reason) : ''}</p>
    <p class="small soft">День закончился, статус уже не изменить. Заметку можно.</p>`}
    <label class="f">Заметка о дне<textarea name="note" maxlength="500" rows="3">${esc(e.note)}</textarea></label>
    <p class="small soft" id="hint"></p>
    <button class="btn main">Сохранить</button></form>`;
  updateDay();
  sheet.showModal();
}
function updateDay() {
  if (!draft.open) return;
  sheet.querySelectorAll('[data-status]').forEach(b => b.setAttribute('aria-pressed', b.dataset.status === draft.status));
  $('#reason').style.display = draft.status === 'excused' ? '' : 'none';
  $('#hint').textContent = draft.date < today() ? 'Этот день был до установки приложения. Отметить его можно один раз, время отметки будет видно.'
    : draft.status === 'excused' ? (solo() ? 'Стрик сохранится, завтра будет столько же.' : 'Общий стрик сохранится, но завтра у всех будет столько же.')
    : draft.status ? '' : (solo() ? 'Если до полуночи ничего не выбрать, стрик сбросится.' : 'Если до полуночи ничего не выбрать, общий стрик сбросится.');
}
function saveDay(v) {
  const note = v.note.trim(), reason = draft.status === 'excused' ? (v.reason || '').trim() : '';
  const patch = {};
  if (note !== draft.wasNote) patch.note = note;
  if (draft.open && (draft.status !== draft.was || reason !== draft.wasReason)) {
    if (!canMark(draft.date, myDays()[draft.date] || {})) { toast('День уже закончился, статус не изменить'); return; }
    patch.mark = mark(draft.status, reason, draft.date);
  }
  closeSheet();
  if (Object.keys(patch).length) save(draft.date, patch);
}

/* ───────── настройки ───────── */
function openSettings() {
  const m = state.me, active = 1 + state.friends.filter(f => !f.left).length;
  sheet.innerHTML = `<form class="stack" data-form="settings">
    <div class="head"><h2>Настройки</h2><button type="button" class="link" data-do="close">Закрыть</button></div>
    <label class="f">Имя<input name="name" maxlength="20" required value="${esc(m.name)}"></label>
    <div class="two"><label class="f">Напоминание<input type="time" name="r1" value="${esc(m.r1)}"></label>
      <label class="f">Последний шанс<input type="time" name="r2" value="${esc(m.r2)}"></label></div>
    <p class="small soft">Придут, только если день ещё не отмечен. Пустое время выключает напоминание. Время пушей в полдень и около 23:55 не меняется.</p>
    ${solo() ? '' : `<label class="check"><input type="checkbox" name="friendPush" ${m.friendPush ? 'checked' : ''}>Сообщать, когда друзья отмечают день</label>`}
    ${sizes(state.size, active)}
    <button class="btn main">Сохранить</button>
    ${pushHere() ? '<button type="button" class="btn in" data-do="test">Прислать пробное уведомление</button>' : ''}
    ${solo() ? '' : `<div><p class="small soft">Код группы</p><p class="code" style="margin-bottom:0">${esc(state.group)}</p></div>`}
    <div><p class="small soft">Твой ключ входа. Сохрани его: пригодится, если сменишь телефон. Никому не показывай.</p>
      <p class="code" style="margin-bottom:0">${esc(key)}</p><button type="button" class="link" data-do="copykey">Скопировать ключ</button></div>
    <button type="button" class="link" data-do="logout">Выйти только на этом телефоне</button>
    <button type="button" class="link bad" data-do="leave">${solo() ? 'Закончить челлендж' : 'Покинуть группу насовсем'}</button></form>`;
  sheet.showModal();
}

/* ───────── события ───────── */
let toastTimer;
function toast(msg) {
  const el = $('#toast');
  // Открытая шторка перекрывает всю страницу, поэтому тост переезжает внутрь неё.
  (sheet.open ? sheet : document.body).append(el);
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 4000);
}
function closeSheet() { document.body.append($('#toast')); sheet.close(); }
sheet.addEventListener('close', () => document.body.append($('#toast')));

async function busy(btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { toast(err.message); } finally { if (btn) btn.disabled = false; }
}

// Первое нажатие спрашивает, второе делает
function sure(btn, text) {
  if (btn.dataset.sure) return true;
  btn.dataset.sure = 1;
  btn.textContent = text;
  return false;
}

const DO = {
  skip() { skipInstall = true; render(); },
  async install() { installEvent.prompt(); await installEvent.userChoice; installEvent = null; render(); },
  retry: sync,
  done() {
    if (ladderDay !== today()) { render(); return toast('Начался новый день, проверь число'); }
    save(today(), { mark: mark('done') });
  },
  excused() { openDay(today(), 'excused'); },
  settings: openSettings,
  logout(btn) {
    if (!sure(btn, 'Точно? Группа продолжит ждать твои отметки, вернуться можно по ключу')) return;
    busy(btn, async () => {
      if (Object.keys(pending).length) throw new Error('Есть неотправленные отметки. Дождись связи и повтори');
      if (pushHere()) await change('subscribe', { sub: null });
      await syncing;
      await forget();
      closeSheet(); render(); scrollTo(0, 0);
    });
  },
  leave(btn) {
    if (!sure(btn, 'Точно? Вернуться с той же статистикой не получится')) return;
    busy(btn, async () => {
      if (Object.keys(pending).length) throw new Error('Есть неотправленные отметки. Дождись связи и повтори');
      await syncing;
      try { await inTurn(() => api(key, 'leave')); } catch (err) { if (err.code !== 'left') throw err; }
      await forget();
      closeSheet(); render(); scrollTo(0, 0);
    });
  },
  kick(btn) {
    if (!sure(btn, 'Точно убрать? Стрик дальше пойдёт без него')) return;
    busy(btn, async () => { await change('leave', { id: btn.dataset.id }); closeSheet(); render(); toast('Готово, место освободилось'); });
  },
  close: closeSheet,
  more() { feedLimit += 14; render(); },
  push: btn => busy(btn, async () => { await enablePush(); render(); toast('Уведомления включены'); }),
  test: btn => busy(btn, async () => { await api(key, 'test'); toast('Отправлено, сейчас придёт'); }),
  copykey: btn => busy(btn, async () => { await navigator.clipboard.writeText(key); toast('Ключ скопирован'); }),
  async share() {
    const text = `Го в челлендж: каждый день на одно отжимание больше. Поставь приложение и войди по коду ${state.group}`;
    const url = location.origin + location.pathname;
    try {
      if (navigator.share) await navigator.share({ text, url });
      else { await navigator.clipboard.writeText(`${text}\n${url}`); toast('Приглашение скопировано'); }
    } catch { /* человек закрыл окно */ }
  },
};

document.addEventListener('click', e => {
  if (e.target === sheet) { // тап мимо шторки не должен стирать набранный текст
    const dirty = [...sheet.querySelectorAll('input, textarea')].some(i => i.type === 'checkbox' || i.type === 'radio' ? i.checked !== i.defaultChecked : i.value !== i.defaultValue);
    return dirty ? toast('Есть несохранённое. Нажми «Сохранить» или «Закрыть»') : closeSheet();
  }
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.do) DO[b.dataset.do](b);
  else if (b.dataset.member) openMember(b.dataset.member);
  else if (b.dataset.day) openDay(b.dataset.day);
  else if (b.dataset.mode) { loginMode = b.dataset.mode; renderLogin(); }
  else if (b.dataset.status) { draft.status = draft.status === b.dataset.status ? '' : b.dataset.status; updateDay(); }
});

document.addEventListener('submit', e => {
  e.preventDefault();
  const form = e.target, v = Object.fromEntries(new FormData(form));
  const btn = form.querySelector('.btn.main');
  if (form.dataset.form === 'day') {
    saveDay(v);
  } else if (form.dataset.form === 'settings') {
    busy(btn, async () => {
      await change('settings', { name: v.name, r1: v.r1, r2: v.r2, friendPush: solo() ? state.me.friendPush : !!v.friendPush, size: +v.size });
      closeSheet(); render(); toast('Сохранено');
    });
  } else {
    busy(btn, async () => {
      let k, fresh;
      if (loginMode === 'key') {
        k = v.key.toUpperCase().replace(/[^A-Z0-9]/g, '');
        fresh = await api(k, 'state');
      } else {
        const what = loginMode + (v.code || '').toUpperCase();
        let j = store.get('joining');
        if (j?.what !== what) await store.set('joining', j = { what, key: newKey() });
        k = j.key;
        fresh = await api(null, loginMode, { ...v, newKey: k });
      }
      if (store.get('owner') !== fresh.me.id) { pending = {}; await db.clearPending(); }
      await store.set('owner', fresh.me.id);
      await setState(fresh);
      await store.set('key', k);
      await store.set('joining', null);
      key = k; // только теперь, когда всё уже на диске
      offline = false;
      scrollTo(0, 0);
      render();
    });
  }
});

addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; if (!key && !isStandalone && !skipInstall) render(); });
addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (key) render(); sync(); } });
setInterval(() => { if (!document.hidden && !sheet.open) sync(); }, 60000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  navigator.serviceWorker.addEventListener('message', sync);
}
navigator.storage?.persist?.();
(async () => {
  try {
    await load();
    const old = localStorage.getItem('p1.key'); // первая версия хранила ключ здесь
    if (!key && old) { await store.set('key', key = JSON.parse(old)); localStorage.clear(); }
  } catch { /* покажем вход, ошибка всплывёт при сохранении */ }
  render();
  await sync();
  checkPush();
})();


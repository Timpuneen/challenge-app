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
  state = store.get('state');
  pending = await db.pending();
}
let feedLimit = 14;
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
  state = s;
  return store.set('state', s);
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
const mark = (status, reason = '') => ({ status, reason, at: Date.now(), tz });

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

function renderLogin() {
  const old = Object.fromEntries([...app.querySelectorAll('input')].map(i => [i.name, i.value]));
  const m = loginMode;
  app.innerHTML = `<form class="stack start" data-form="login">
    <h1>${{ create: 'Начать челлендж', join: 'Войти в группу друга', key: 'Вернуться по ключу' }[m]}</h1>
    ${m !== 'key' ? `<label class="f">Как тебя зовут<input name="name" maxlength="20" required autocomplete="given-name" value="${esc(old.name)}"></label>` : ''}
    ${m === 'create' ? `<label class="f">Первый день<input name="start" type="date" required value="${esc(old.start || today())}"></label>` : ''}
    ${m === 'join' ? '<label class="f">Код группы<input class="up" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="8" placeholder="6 символов"></label>' : ''}
    ${m === 'key' ? '<label class="f">Ключ входа<input class="up" name="key" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" placeholder="Он есть в настройках" value="${esc(lostKey)}"></label>' : ''}
    <button class="btn main">${{ create: 'Создать группу', join: 'Войти', key: 'Войти' }[m]}</button>
    <div>
      ${m !== 'create' ? '<p><button type="button" class="link" data-mode="create">Создать новую группу</button></p>' : ''}
      ${m !== 'join' ? '<p><button type="button" class="link" data-mode="join">У меня есть код группы</button></p>' : ''}
      ${m !== 'key' ? '<p><button type="button" class="link" data-mode="key">Я уже участвую, есть ключ</button></p>' : ''}
    </div></form>`;
}

const GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/></svg>';

function renderHome() {
  const t = today(), scroll = ladderDay === t ? $('.ladder')?.scrollLeft : null;
  const top = `<div class="top"><p class="soft">${t >= state.start ? `День ${between(state.start, t) + 1}, ` : ''}${nice(t)}</p>
    <button class="icon" data-do="settings" aria-label="Настройки">${GEAR}</button></div>`;
  const me = stats(myDays(), state.start, t);
  const f = state.friend;
  const fr = f && stats(f.days, state.start, f.today);

  const html = top + hero(me, t) + pushNotice() + duel(me, fr, t) + (t >= state.start ? ladder(me, fr, t) + feed(me, fr) : '') +
    (offline || Object.keys(pending).length && !syncing ? `<p class="soft small" style="margin-top:16px">Нет связи с таблицей. ${Object.keys(pending).length ? laterText() : 'Показываю последнее, что загрузилось.'}</p>` : '');
  if (html === shownHtml && $('.ladder')) return;
  app.innerHTML = shownHtml = html;
  ladderDay = t;
  const l = $('.ladder');
  if (l) l.scrollLeft = scroll ?? Math.max(0, me.list.length * 20 - l.clientWidth + 90);
}

const laterText = () => 'Отметка сохранена на телефоне. ' + (canWake ? 'Отправлю сам, когда появится сеть, приложение можно закрыть.'
  : pushHere() ? 'Отправлю, когда появится сеть: при следующем уведомлении или как только откроешь приложение.'
  : 'Отправлю, когда появится сеть и откроешь приложение. Включи уведомления, тогда смогу и в фоне.');

function hero(me, t) {
  if (t < state.start) return `<section class="hero"><div class="num">${between(t, state.start)}</div>
    <p class="what">${plural(between(t, state.start), 'день', 'дня', 'дней')} до старта</p><p class="sub">Начинаем ${nice(state.start)}.</p></section>`;
  const e = me.list.at(-1), n = e.target;
  const num = `<div class="num ${n > 99 ? 'long' : ''}">${n}</div>`;
  const note = e.note ? `<p class="sub">${esc(e.note)}</p>` : '';
  if (!e.status) return `<section class="hero">${num}<p class="what">${pushups(n)} сегодня</p>${note}
    <div class="acts"><button class="btn main" data-do="done">Выполнил</button>
      <button class="btn wide" data-do="excused">Уважительная причина</button>
      <button class="link wide" data-day="${t}">${e.note ? 'Изменить заметку' : 'Добавить заметку о дне'}</button></div></section>`;
  const text = {
    done: [`${pushups(n)}, готово`, `Завтра ${n + 1}.`],
    excused: ['Уважительная причина', `${e.reason ? esc(e.reason.replace(/[.\s]+$/, '')) + '. ' : ''}Стрик цел, завтра снова ${n}.`],
  }[e.status];
  const wait = pending[t]?.mark ? (offline ? ', ждёт сети' : ', отправляю') : '';
  return `<section class="hero ${e.status}">${num}<p class="what">${text[0]}</p><p class="sub">${text[1]}</p>
    ${e.at ? `<p class="sub">Отмечено: ${markTime(e, true, t)}${wait}</p>` : ''}${note}
    <div class="acts"><button class="btn wide" data-day="${t}">${e.note ? 'Изменить' : 'Изменить или добавить заметку'}</button></div></section>`;
}

/* Время отметки. Если часы у вас показывают разное, пишем оба. */
function bothTimes(at, zone, other, mine, show) {
  const a = local(at, zone), b = local(at, other), same = a.day === b.day;
  return show(a) + (same && a.time === b.time ? '' : `, у ${mine ? 'друга' : 'тебя'} ${same ? b.time : show(b)}`);
}
function markTime(e, mine, day) {
  if (!e.at) return '';
  const fz = state.friend?.tz;
  return bothTimes(e.at, e.tz || (mine ? tz : fz), mine ? fz || e.tz || tz : tz, mine, x => (x.day === day ? '' : nice(x.day) + ' в ') + x.time);
}
function updated(at, mine) {
  if (!Date.parse(at)) return 'ещё не было';
  const fz = state.friend?.tz || tz;
  return bothTimes(Date.parse(at), mine ? tz : fz, mine ? fz : tz, mine, x => (x.day === today() ? 'сегодня' : nice(x.day)) + ' в ' + x.time);
}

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

function duel(me, fr, t) {
  const col = (cls, who, s, day, mine) => {
    const e = s.list.find(d => d.date === day);
    return `<div class="${cls}"><p class="who">${esc(who.name)}</p>
    <p class="small soft">${e?.status ? ['Сегодня: ' + STATUS[e.status], markTime(e, mine, day)].filter(Boolean).join(', ') : 'Сегодня отметки пока нет'}</p>
    <dl><div><dt>стрик</dt><dd>${s.streak}</dd></div><div><dt>всего отжиманий</dt><dd>${s.total}</dd></div>
    <div><dt>лучший стрик</dt><dd>${s.best}</dd></div></dl>
    <p class="small soft upd">Последняя запись в таблицу: ${updated(who.updated, mine)}</p></div>`;
  };
  return `<section class="block duel">${col('a', state.me, me, t, true)}
    ${fr ? col('b', state.friend, fr, state.friend.today, false)
      : `<div class="b"><p class="who">Ждём друга</p><p class="small soft">Код группы</p><p class="code">${esc(state.group)}</p>
         <button class="btn in" data-do="share">Позвать</button></div>`}</section>`;
}

/* Лесенка: вверх мои дни, вниз дни друга. Бледным показано, что впереди. */
function ladder(me, fr, t) {
  const W = 20, n = Math.max(me.list.length + 7, 16);
  const series = s => {
    const out = s.list.map(d => ({ ...d }));
    let next = s.streak + 1;
    if (out.length && !out.at(-1).status) next++;
    while (out.length < n) out.push({ target: next++, future: true });
    return out;
  };
  const a = series(me), b = fr ? series(fr) : [];
  const max = Math.max(8, ...a.map(d => d.target), ...b.map(d => d.target));
  const H = 92, mid = H + 4, px = v => Math.max(4, v / max * H);
  const bar = (d, i, up, c) => {
    const x = i * W + 3, w = W - 6, h = px(d.target), y = up ? mid - 3 - h : mid + 21;
    if (d.future) return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${c}" opacity=".13"/>`;
    if (d.status === 'done') return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${c}"/>`;
    if (d.status === 'excused' || (!d.status && i === (up ? me : fr).list.length - 1))
      return `<rect x="${x + 1}" y="${y + 1}" width="${w - 2}" height="${Math.max(2, h - 2)}" rx="3" fill="none" stroke="${c}" stroke-width="2" ${d.status ? '' : 'stroke-dasharray="3 3"'}/>`;
    const cy = up ? mid - 10 : mid + 28, cx = i * W + W / 2;
    return `<path d="M${cx - 4} ${cy - 4}l8 8m0-8l-8 8" stroke="var(--bad)" stroke-width="2.5" stroke-linecap="round"/>`;
  };
  let svg = '';
  for (let i = 0; i < n; i++) {
    svg += bar(a[i], i, true, 'var(--me)');
    if (fr) svg += bar(b[i], i, false, 'var(--friend)');
    const num = i + 1;
    if (num === 1 || num % 5 === 0) svg += `<text x="${i * W + W / 2}" y="${mid + 13}" text-anchor="middle">${num}</text>`;
  }
  const height = fr ? mid + 21 + H + 2 : mid + 18;
  return `<section class="block"><h2>Лесенка</h2><div class="ladder" tabindex="0" role="img"
    aria-label="Отжимания по дням. ${esc(state.me.name)}: стрик ${me.streak}, всего ${me.total}.${fr ? ` ${esc(state.friend.name)}: стрик ${fr.streak}, всего ${fr.total}.` : ''}">
    <svg width="${n * W}" height="${height}" viewBox="0 0 ${n * W} ${height}" aria-hidden="true">${svg}</svg></div>
    <p class="small soft" style="margin-top:10px">${fr ? `Вверх ${esc(state.me.name)}, вниз ${esc(state.friend.name)}. ` : ''}Контур: уважительная причина, крестик: день без отметки.</p></section>`;
}

function feed(me, fr) {
  const line = (d, cls, name, mine, last) => {
    const open = !d.status && d.date === last;
    const txt = d.status === 'done' ? `${d.target} ${pushups(d.target)}` : d.status === 'excused' ? 'уважительная причина'
      : open ? 'отметки пока нет' : 'не выполнил';
    let time = '';
    if (d.status && d.at) {
      time = 'Отмечено: ' + markTime(d, mine, d.date);
      if (mine && pending[d.date]?.mark) time += ', ещё не отправлено';
      // Отметка пролежала на телефоне без сети: показываем, когда она дошла
      else if (d.received - d.at > 6e5) time += `. Дошло: ${bothTimes(d.received, mine ? tz : state.friend.tz, mine ? state.friend?.tz || tz : tz, mine, x => nice(x.day) + ' в ' + x.time)}`;
    }
    const body = `<span class="dot"></span><span><p><b>${esc(name)}</b>: ${txt}</p>
      ${time ? `<p class="small soft">${time}</p>` : ''}
      ${d.reason ? `<p>${esc(d.reason)}</p>` : ''}${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}</span>`;
    const c = `ent ${cls} ${d.status || (open ? 'none' : 'missed')}`;
    return mine ? `<button class="${c}" data-day="${d.date}">${body}</button>` : `<div class="${c}">${body}</div>`;
  };
  // У друга восточнее новый день мог уже начаться
  const all = (fr && fr.list.length > me.list.length ? fr : me).list.map(d => d.date).reverse();
  const rows = all.slice(0, feedLimit).map(date => {
    const m = me.list.find(x => x.date === date), o = fr && fr.list.find(x => x.date === date);
    return `<div class="day"><time datetime="${date}">${nice(date)}</time>${m ? line(m, 'a', state.me.name, true, today()) : ''}
      ${o ? line(o, 'b', state.friend.name, false, state.friend.today) : ''}</div>`;
  }).join('');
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
  $('#hint').textContent = draft.date < today() ? 'Этот день был до установки приложения. Отметить его можно один раз, друг увидит, когда ты это сделал.'
    : draft.status === 'excused' ? 'Стрик сохранится, завтра будет столько же.'
    : draft.status ? '' : 'Если до полуночи ничего не выбрать, день не засчитается.';
}
function saveDay(v) {
  const note = v.note.trim(), reason = draft.status === 'excused' ? (v.reason || '').trim() : '';
  const patch = {};
  if (note !== draft.wasNote) patch.note = note;
  if (draft.open && (draft.status !== draft.was || reason !== draft.wasReason)) {
    if (!canMark(draft.date, myDays()[draft.date] || {})) { toast('День уже закончился, статус не изменить'); return; }
    patch.mark = mark(draft.status, reason);
  }
  closeSheet();
  if (Object.keys(patch).length) save(draft.date, patch);
}

/* ───────── настройки ───────── */
function openSettings() {
  const m = state.me;
  sheet.innerHTML = `<form class="stack" data-form="settings">
    <div class="head"><h2>Настройки</h2><button type="button" class="link" data-do="close">Закрыть</button></div>
    <label class="f">Имя<input name="name" maxlength="20" required value="${esc(m.name)}"></label>
    <div class="two"><label class="f">Напоминание<input type="time" name="r1" value="${esc(m.r1)}"></label>
      <label class="f">Последний шанс<input type="time" name="r2" value="${esc(m.r2)}"></label></div>
    <p class="small soft">Придут, только если день ещё не отмечен. Пустое время выключает напоминание. Время пушей в полдень и около 23:55 не меняется.</p>
    <label class="check"><input type="checkbox" name="friendPush" ${m.friendPush ? 'checked' : ''}>Сообщать, когда друг отметил день</label>
    <button class="btn main">Сохранить</button>
    ${pushHere() ? '<button type="button" class="btn in" data-do="test">Прислать пробное уведомление</button>' : ''}
    <div><p class="small soft">Код группы</p><p class="code" style="margin-bottom:0">${esc(state.group)}</p></div>
    <div><p class="small soft">Твой ключ входа. Сохрани его: пригодится, если сменишь телефон. Другу не показывай.</p>
      <p class="code" style="margin-bottom:0">${esc(key)}</p><button type="button" class="link" data-do="copykey">Скопировать ключ</button></div>
    <button type="button" class="link" data-do="logout">Выйти из группы на этом телефоне</button></form>`;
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
    if (!btn.dataset.sure) { btn.dataset.sure = 1; btn.textContent = 'Точно выйти? Вернуться можно только по ключу'; return; }
    busy(btn, async () => {
      if (Object.keys(pending).length) throw new Error('Есть неотправленные отметки. Дождись связи и повтори');
      if (pushHere()) await change('subscribe', { sub: null });
      await syncing;
      lostKey = ''; loginMode = 'create'; skipInstall = true;
      for (const k of ['key', 'state', 'endpoint', 'vapid', 'joining']) await store.set(k, null);
      key = state = null;
      closeSheet(); render(); scrollTo(0, 0);
    });
  },
  close: closeSheet,
  more() { feedLimit += 30; render(); },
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
    const dirty = [...sheet.querySelectorAll('input, textarea')].some(i => i.type === 'checkbox' ? i.checked !== i.defaultChecked : i.value !== i.defaultValue);
    return dirty ? toast('Есть несохранённое. Нажми «Сохранить» или «Закрыть»') : closeSheet();
  }
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.do) DO[b.dataset.do](b);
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
      await change('settings', { name: v.name, r1: v.r1, r2: v.r2, friendPush: !!v.friendPush });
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


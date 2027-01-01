'use strict';
/* Общая часть: её подключают и страница (app.js), и фоновый процесс (sw.js). */

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Almaty';

/* ───────── даты и слова ───────── */
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const shift = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const between = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const nice = s => new Date(s + 'T00:00:00Z').toLocaleDateString('ru', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const plural = (n, one, few, many) => {
  const a = n % 10, b = n % 100;
  return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
};
const pushups = n => plural(n, 'отжимание', 'отжимания', 'отжиманий');

// Момент времени глазами конкретного часового пояса: { day: '2027-01-01', time: '21:14' }
function local(at, zone) {
  const o = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  let f;
  try { f = new Intl.DateTimeFormat('en-GB', { ...o, timeZone: zone }); } catch { f = new Intl.DateTimeFormat('en-GB', o); }
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/* ───────── правила челленджа (та же функция есть в Code.gs) ─────────
 * Число на день (level) у всех общее и никогда не уменьшается. Стрик считается отдельно.
 *   все сделали                          → стрик +1, число +1
 *   кто-то по уважительной, остальные ок → стрик и число стоят
 *   у кого-то нет отметки                → стрик 0, число стоит: завтра столько же
 * Участник в счёте со дня входа (включительно) и до дня выхода.
 * m.today: какой у участника сейчас день (для друзей на момент последней связи с таблицей). Про дни начиная с него
 * ещё ничего не известно, поэтому пропуском их не считаем, а предполагаем, что он успеет (guess). */
function groupStats(members, start, now) {
  const list = [];
  let end = now, streak = 0, best = 0, level = 1, sure = 1, guess = [];
  for (const m of members) if (!m.left && m.today > end) end = m.today;
  const out = { streak: 0, best: 0, target: 1, sure: 1, guess: [] };
  for (let d = start; d <= end; d = shift(d, 1)) {
    const row = { date: d, target: level, streak, state: '', missed: [], waiting: [] };
    const before = streak;
    if (d === now) { out.guess = guess.slice(); out.sure = sure; } // sure: число, если ожидаемые отметки так и не придут
    let done = 0, excused = 0;
    for (const m of members) {
      if (m.left && d >= m.left) continue;
      const st = m.days[d]?.status;
      if (st === 'done') done++;
      else if (st === 'excused') excused++;
      else if (m.joined && d < m.joined) continue;
      else if (d >= m.today) row.waiting.push(m.id);
      else row.missed.push(m.id);
    }
    if (row.missed.length || !(done || excused || row.waiting.length)) { row.state = 'missed'; streak = 0; }
    else {
      row.state = row.waiting.length ? 'open' : excused ? 'frozen' : 'done';
      if (!excused) { streak++; level++; }
      if (row.state === 'open') guess = guess.concat(row.waiting);
      else { best = Math.max(best, streak); if (!excused) sure++; }
    }
    row.frozen = excused > 0;
    list.push(row);
    if (d === now) Object.assign(out, { streak: row.state === 'open' ? before : streak, best, target: row.target });
  }
  out.list = list;
  out.next = level;
  return out;
}

// Личная статистика. targets: число на каждый день, нужно для старых отметок, где не записано, сколько сделано.
function personalStats(m, start, targets) {
  const s = { streak: 0, best: 0, total: 0, done: 0, excused: 0, missed: 0 };
  for (let d = start; d <= m.today && !(m.left && d >= m.left); d = shift(d, 1)) {
    const e = m.days[d] || {};
    if (e.status === 'done') { s.done++; s.total += e.count || targets[d] || 1; s.streak++; s.best = Math.max(s.best, s.streak); }
    else if (e.status === 'excused') s.excused++;
    else if (d < m.today) { s.streak = 0; if (!m.joined || d >= m.joined) s.missed++; }
  }
  return s;
}

// Состояние от прошлой версии приложения или таблицы: там был один friend и не было размера
function normalize(s) {
  if (s?.me) { s.friends ||= s.friend ? [s.friend] : []; s.size ||= 2; }
  return s;
}

function compute(state, pending) {
  const now = today();
  const me = { ...state.me, days: mergeDays(state.me.days, pending), today: now, tz };
  const members = [me, ...state.friends];
  const g = groupStats(members, state.start, now);
  const targets = Object.fromEntries(g.list.map(r => [r.date, r.target]));
  for (const m of members) m.stats = personalStats(m, state.start, targets);
  return { now, g, me, members, targets, active: members.filter(m => !m.left), total: members.reduce((n, m) => n + m.stats.total, 0) };
}

// Неотправленные изменения поверх того, что пришло из таблицы
function mergeDays(days, pending) {
  const out = { ...days };
  for (const p of Object.values(pending)) {
    const e = { ...out[p.date] };
    if (p.mark) Object.assign(e, { status: p.mark.status, reason: p.mark.reason, count: p.mark.count, at: p.mark.at, tz: p.mark.tz, received: '' });
    if (p.note !== undefined) e.note = p.note;
    out[p.date] = e;
  }
  return out;
}

/* ───────── база на телефоне ───────── */
const db = {
  _open: null,
  open() {
    return this._open ||= new Promise((ok, no) => {
      const r = indexedDB.open('plus-one', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('kv');
        r.result.createObjectStore('pending', { keyPath: 'date' });
      };
      r.onsuccess = () => {
        r.result.onclose = () => { this._open = null; };
        ok(r.result);
      };
      r.onerror = () => { this._open = null; no(r.error); };
    });
  },
  // fn получает хранилище и может вернуть запрос; ждём завершения всей транзакции
  // Айфон может оборвать связь с базой, пока приложение свёрнуто: тогда открываем заново и повторяем
  async run(name, mode, fn) {
    try { return await this.once(name, mode, fn); } catch { this._open = null; return this.once(name, mode, fn); }
  },
  async once(name, mode, fn) {
    const d = await this.open();
    const t = d.transaction(name, mode);
    return new Promise((ok, no) => {
      const r = fn(t.objectStore(name));
      t.oncomplete = () => ok(r?.result);
      t.onerror = t.onabort = () => no(t.error);
    });
  },
  get(k) { return this.run('kv', 'readonly', s => s.get(k)); },
  set(k, v) { return this.run('kv', 'readwrite', s => { v == null ? s.delete(k) : s.put(v, k); }); },
  async pending() {
    const list = await this.run('pending', 'readonly', s => s.getAll());
    return Object.fromEntries(list.map(p => [p.date, p]));
  },
  // Дописываем к тому, что уже ждёт отправки по этому дню
  queue(date, patch) {
    return this.run('pending', 'readwrite', s => {
      const r = s.get(date);
      r.onsuccess = () => s.put({ ...r.result, date, ...patch, ver: Date.now() + Math.random() });
    });
  },
  // Убираем отправленное, если за время отправки его не поменяли
  sent(p) {
    return this.run('pending', 'readwrite', s => {
      const r = s.get(p.date);
      r.onsuccess = () => { if (r.result && r.result.ver === p.ver) s.delete(p.date); };
    });
  },
  clearPending() { return this.run('pending', 'readwrite', s => { s.clear(); }); },
};

/* ───────── таблица ───────── */
async function api(key, action, data = {}) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 40000); // зависший запрос не должен заблокировать следующие
  let res;
  try {
    // text/plain, чтобы браузер не слал preflight: Apps Script на него не отвечает
    const r = await fetch(self.API_URL, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, key, tz, ...data }), signal: stop.signal,
    });
    res = await r.json();
  } catch {
    throw Object.assign(new Error('Нет связи с таблицей. Проверь интернет'), { code: 'network' });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw Object.assign(new Error(res.error), { code: res.code });
  return res.data;
}

// Страница и фоновый процесс не отправляют одновременно. Если сосед завис (айфон заморозил страницу),
// через 8 секунд идём без очереди: повтор безопасен, сервер узнаёт отметку по времени.
async function inTurn(fn) {
  if (!navigator.locks) return fn();
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 8000);
  let started = false;
  try {
    return await navigator.locks.request('plus-one-sync', { signal: stop.signal }, () => {
      started = true;
      clearTimeout(timer);
      return fn();
    });
  } catch (err) {
    if (started || err.name !== 'AbortError') throw err;
    return fn();
  } finally {
    clearTimeout(timer);
  }
}

// Отправляет всё накопленное и кладёт свежее состояние в базу телефона
// onlyPending: если отправлять нечего, в сеть не ходим
function syncAll({ onlyPending = false } = {}) {
  return inTurn(async () => {
    const key = await db.get('key');
    const out = { sent: [], rejected: [] };
    if (!key) return out;
    let state = null;
    const list = Object.values(await db.pending());
    if (onlyPending && !list.length) return out;
    for (const p of list) {
      try {
        state = await api(key, 'save', { date: p.date, mark: p.mark, note: p.note });
        out.sent.push(p);
      } catch (err) {
        if (err.code !== 'user') throw err; // сбой, а не отказ: отметку бережём и шлём позже
        out.rejected.push(err.message);
        state = null;
        // Отметку не приняли, но заметку из-за этого не теряем
        if (p.mark && p.note !== undefined) {
          try { await api(key, 'save', { date: p.date, note: p.note }); } catch (e) { if (e.code !== 'user') throw e; }
        }
      }
      await db.sent(p);
    }
    state ||= await api(key, 'state');
    if (await db.get('key') === key) await db.set('state', normalize(state));
    return out;
  });
}

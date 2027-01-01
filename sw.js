self.window = self; // config.js прошлой версии пишет адрес в window
importScripts('config.js', 'core.js');

const CACHE = 'plus-one-v5';
// ?v= как в index.html: чтобы после обновления новая страница не взяла старый файл из кэша браузера
const FILES = ['./', 'app.js?v=5', 'core.js?v=5', 'style.css?v=5', 'config.js', 'manifest.webmanifest',
  'fonts/unbounded-cyrillic.woff2', 'fonts/unbounded-latin.woff2', 'icons/192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('plus-one-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Сначала сеть, без интернета берём из кэша. Запросы к таблице не трогаем.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const fresh = e.request.mode === 'navigate' ? fetch(e.request) : fetch(e.request, { cache: 'no-cache' });
  e.respondWith(fresh.then(res => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy)));
    }
    return res;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});

const tellPages = async () =>
  (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).forEach(c => c.postMessage('refresh'));

// Андроид будит нас сам, когда появилась сеть. Если не вышло, браузер повторит позже.
self.addEventListener('sync', e => {
  if (e.tag === 'send') e.waitUntil(syncAll({ onlyPending: true }).then(r => r.sent.length && tellPages()));
});

// На айфоне такого события нет, поэтому отправляем накопленное, когда пуш будит приложение.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* пуш без текста */ }
  e.waitUntil((async () => {
    const before = await db.pending().catch(() => ({}));
    // Сначала уведомление, потом отправка: за показ с задержкой айфон отзывает подписку.
    const n = await textFor(d, before).catch(() => d);
    await self.registration.showNotification(n.title || '+1 отжимание', {
      body: n.body || 'Загляни в приложение: есть новости по челленджу.',
      tag: d.tag || 'remind', renotify: true, icon: 'icons/192.png', badge: 'icons/badge.png',
    });
    await syncAll().catch(() => {});
    if (Object.keys(await db.pending()).length) await self.registration.sync?.register('send').catch(() => {});
    await tellPages();
  })());
});

// Напоминание могло пролежать в пути, а отметка уже сделана на телефоне: тогда текст другой.
async function textFor(d, before) {
  if (d.tag !== 'remind' || !d.date) return d;
  const state = normalize(await db.get('state'));
  if (!state) return d;
  const days = mergeDays(state.me.days, before), e = days[d.date];
  if (e?.status) {
    const day = d.date === today() ? 'сегодня' : nice(d.date);
    if (!before[d.date]?.mark) return { title: `За ${day} уже отмечено`, body: 'Ничего делать не надо.' };
    return { title: `Отметка за ${day} сохранена`, body: `Отмечено в ${local(e.at, e.tz).time}, отправляю в таблицу.` };
  }
  if (d.until && today() > d.until) {
    const t = today();
    if (days[t]?.status) return { title: 'За сегодня уже отмечено', body: 'Ничего делать не надо.' };
    const n = compute(state, before).g.target;
    return { title: `Сегодня ${n} ${pushups(n)}`, body: 'Начался новый день.' };
  }
  return d;
}

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list =>
    list.length ? list[0].focus() : self.clients.openWindow('./')));
});

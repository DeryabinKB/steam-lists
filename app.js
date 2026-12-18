'use strict';
/* Steam Lists — списки игр Steam с переносом, своим порядком и фильтрами.
   Данные: приватный репо пользователя (lists.json пишет приложение,
   library.json и steam-collections.json пишет скрипт tools/steam-sync.ps1).
   Настройки (репо, токен) только в localStorage этого браузера. */

const $ = s => document.querySelector(s);
const LS = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem('sl.' + k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem('sl.' + k, JSON.stringify(v)),
};
const cfg = LS.get('cfg', { repo: '', token: '' });

const state = {
  games: new Map(),          // appid -> game
  lists: LS.get('lists', []),// [{id,name,items:[appid],steamId?}]
  view: LS.get('view', 'all'),// 'all' | 'none' | list id
  sel: new Set(),
  lastClick: null,
  shas: {},
  dirty: false,
  tags: new Set(),           // активные теги-фильтры (свои теги — с префиксом #)
  ntags: new Set(),          // теги-исключения («без этого тега»)
  pins: LS.get('pins', {}),  // закреплённые ачивки: {appid: {apiname: {n,d,i}}}
  wish: null,                // приватный вишлист, см. normWish
  utags: LS.get('utags', []),// свои теги: [{id,name,cat?:id категории вишлиста Steam,hide?:true}]
  gtags: LS.get('gtags', {}),// appid -> [id тега]
  prices: LS.get('prices', null), // prices.json: цены и скидки игр вишлиста
  wgames: new Map(),         // appid -> игра вишлиста (собирается из wish + prices)
  acq: LS.get('acq', null),  // acquired.json: когда игра добавлена в библиотеку {apps:{appid: unix}, pk:{пакет:{n,a}}}
};
const acqOf = id => state.acq?.apps?.[id] || 0;
// вишлист: items — что в нём есть (своё и из Steam), gone — убрано здесь, но ещё лежит в вишлисте Steam,
// steam — снимок вишлиста Steam с прошлой синхронизации (база для слияния категорий), cc/cc2 — регион цен и запасной
function normWish(w) {
  w = w || {};
  const st = w.steam ? { at: w.steam.at, apps: [].concat(w.steam.apps || []).map(Number), cats: w.steam.cats || {}, map: {} } : null;
  if (st) for (const [k, v] of Object.entries(w.steam.map || {})) st.map[k] = [].concat(v || []).map(String);
  return { items: w.items || {}, gone: w.gone || {}, steam: st, ignoreCats: w.ignoreCats || {}, cc: w.cc || 'RU', cc2: w.cc2 ?? 'US' };
}
state.wish = normWish(LS.get('wish', null));
const HIDE = 'hide';   // id тега «Скрыто от Steam»
function ensureHide() { if (!state.utags.some(t => t.id === HIDE)) state.utags.unshift({ id: HIDE, name: 'Скрыто от Steam', hide: true }); }
ensureHide();
const tagsOf = id => [].concat(state.gtags[id] || []);
const hasTag = (id, tid) => tagsOf(id).includes(tid);
function setTag(id, tid, on) { const a = tagsOf(id).filter(x => x !== tid); if (on) a.push(tid); if (a.length) state.gtags[id] = a; else delete state.gtags[id]; }
const isHidden = id => hasTag(id, HIDE);
const utag = tid => state.utags.find(t => t.id === tid);

/* ---------- GitHub storage ---------- */
const enc = s => { const b = new TextEncoder().encode(s); let r = ''; for (let i = 0; i < b.length; i += 0x8000) r += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(r); };
const dec = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\n/g, '')), c => c.charCodeAt(0)));

async function gh(path, opt = {}) {
  const r = await fetch(`https://api.github.com/repos/${cfg.repo}/contents/${path}`, {
    ...opt, cache: 'no-store',
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: opt.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', ...(opt.headers || {}) },
  });
  return r;
}
async function load(path) {
  const r = await gh(path);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  const j = await r.json();
  state.shas[path] = j.sha;
  if (j.content) return JSON.parse(dec(j.content));
  const raw = await gh(path, { raw: true });          // файл > 1 МБ
  return raw.json();
}
async function store(path, obj, msg) {
  const body = { message: msg, content: enc(JSON.stringify(obj, null, 1)) };
  if (state.shas[path]) body.sha = state.shas[path];
  let r = await gh(path, { method: 'PUT', body: JSON.stringify(body) });
  if (r.status === 409 || r.status === 422) {          // файл изменился на другом устройстве
    await load(path).catch(() => {}); if (state.shas[path]) body.sha = state.shas[path];
    r = await gh(path, { method: 'PUT', body: JSON.stringify(body) });
  }
  if (!r.ok) throw new Error(`save ${path}: ${r.status}`);
  state.shas[path] = (await r.json()).content.sha;
}

/* ---------- sync ---------- */
function status(t) { $('#status').textContent = t; }
let saveTimer;
function changed() {
  state.dirty = true; LS.set('lists', state.lists); LS.set('pins', state.pins); LS.set('wish', state.wish); LS.set('utags', state.utags); LS.set('gtags', state.gtags); status('● не сохранено');
  clearTimeout(saveTimer); saveTimer = setTimeout(save, 1500);
}
async function save() {
  if (!cfg.repo || !cfg.token) { status('нет репо — только локально'); return; }
  try {
    status('сохраняю…');
    await store('lists.json', { version: 1, updated: new Date().toISOString(), lists: state.lists, pins: state.pins, wish: state.wish, tags: state.utags, gtags: state.gtags }, 'Обновлены списки');
    state.dirty = false; status('✓ сохранено');
  } catch (e) { status('⚠ ' + e.message); }
}
async function pull() {
  setLibrary(LS.get('library', null));
  render();
  if (!cfg.repo || !cfg.token) { status('настрой репо ⚙'); return; }
  try {
    status('загружаю…');
    const [lib, lists, prices, acq] = await Promise.all([load('library.json'), load('lists.json'), load('prices.json'), load('acquired.json')]);
    if (acq) { state.acq = acq; LS.set('acq', acq); }
    if (lib) { LS.set('library', lib); setLibrary(lib); }
    if (lists && !state.dirty) {
      state.lists = lists.lists || []; state.pins = lists.pins || {};
      state.wish = normWish(lists.wish); state.utags = lists.tags || []; state.gtags = lists.gtags || {}; ensureHide();
      LS.set('lists', state.lists); LS.set('pins', state.pins); LS.set('wish', state.wish); LS.set('utags', state.utags); LS.set('gtags', state.gtags);
    }
    if (prices) { state.prices = prices; LS.set('prices', prices); }
    status(lib ? '✓' : 'нет library.json — запусти steam-sync на ПК');
  } catch (e) { status('⚠ ' + e.message); render(); return; }
  pruneOwned();
  render();
  // цены вишлиста через Worker — если старше 6 часов
  const P = state.prices;
  if (cfg.worker && cfg.access && wishIds().length && (!P?.updated || Date.now() - Date.parse(P.updated) > 6 * 3600e3)) refreshWishPrices(viaWorker).catch(() => {});
  // авто-⟳: если библиотека старше часа
  const L = LS.get('library', null);
  if (L?.updated && Date.now() - Date.parse(L.updated) > 3600e3) steamSync(true);
}
function setLibrary(lib) {
  state.games.clear();
  for (const g of lib?.games || []) state.games.set(g.appid, g);
  // игры из списков, которых нет в библиотеке (ещё не синкнули) — заглушки
  for (const l of state.lists) for (const id of l.items || []) if (!state.games.has(id)) state.games.set(id, { appid: id, name: `App ${id}`, stub: true });
  // жанры (рус., из магазина) и теги (англ., SteamSpy) отдельно; теги-дубли жанров убираем
  const gc = {}, tc = {};
  for (const g of state.games.values()) {
    for (const t of g.genres || []) gc[t] = (gc[t] || 0) + 1;
    for (const t of g.tags || []) if (!GENRE_EN.has(norm(t))) tc[t] = (tc[t] || 0) + 1;
  }
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  state.topGenres = top(gc, 30); state.topTags = top(tc, 80);
  $('#libInfo').textContent = lib ? `Библиотека: ${lib.games.length} игр, обновлена ${new Date(lib.updated).toLocaleString()}` : 'Библиотека ещё не загружена.';
}

/* ---------- filter / sort ---------- */
// синтаксис: текст · tag:X · genre:X · #мойТег · минус впереди = «без» (-tag:X, -#X) · h>10 ach<100 played new · p<500 (цена) d>=50 (скидка %) sale
function parseQuery(q) {
  const f = { text: [], tag: [], genre: [], cond: [], not: [], my: [], nmy: [] };
  for (const tok of q.match(/-?#"[^"]+"|-?\w+:"[^"]+"|"[^"]+"|\S+/g) || []) {
    let t = tok.replace(/"/g, ''), neg = false;
    if (/^-(#|tag:|genre:)/i.test(t)) { neg = true; t = t.slice(1); }
    let m;
    if (t[0] === '#' && t.length > 1) (neg ? f.nmy : f.my).push(t.slice(1).toLowerCase());
    else if ((m = t.match(/^(tag|genre):(.+)$/i))) { if (neg) f.not.push([m[1].toLowerCase(), m[2].toLowerCase()]); else f[m[1].toLowerCase()].push(m[2].toLowerCase()); }
    else if ((m = t.match(/^(h|ach|p|d)([<>]=?|=)(\d+)$/i))) f.cond.push([m[1].toLowerCase(), m[2], +m[3]]);
    else if (/^played$/i.test(t)) f.cond.push(['h', '>', 0]);
    else if (/^new$/i.test(t)) f.cond.push(['h', '=', 0]);
    else if (/^sale$/i.test(t)) f.cond.push(['d', '>', 0]);
    else f.text.push(t.toLowerCase());
  }
  return f;
}
const cmp = (a, op, b) => op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : op === '>=' ? a >= b : a === b;
const achPct = g => g.ach && g.ach[1] ? Math.round(100 * g.ach[0] / g.ach[1]) : null;
const GENRE_EN = new Set(['action','adventure','indie','rpg','strategy','simulation','casual','sports','racing','massivelymultiplayer','earlyaccess','freetoplay','singleplayer','multiplayer']);
const norm = x => String(x).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const myNames = id => tagsOf(id).map(t => utag(t)?.name).filter(Boolean).map(norm);
const chipHas = (t, tags, gen, my) => t[0] === '#' ? my.includes(norm(t.slice(1))) : tags.includes(norm(t)) || gen.includes(norm(t));
function match(g, f, noChips) {
  const nm = (g.name || '').toLowerCase();
  if (f.text.some(t => !nm.includes(t))) return false;
  const tags = (g.tags || []).map(norm), gen = (g.genres || []).map(norm), my = myNames(g.appid);
  const has = t => tags.some(x => x.includes(norm(t))) || gen.some(x => x.includes(norm(t)));
  if (f.tag.some(t => !has(t))) return false;
  if (f.genre.some(t => !gen.some(x => x.includes(norm(t))))) return false;
  for (const [k, t] of f.not) if (k === 'genre' ? gen.some(x => x.includes(norm(t))) : has(t)) return false;
  if (f.my.some(t => !my.some(x => x.includes(norm(t))))) return false;
  if (f.nmy.some(t => my.some(x => x.includes(norm(t))))) return false;
  if (!noChips) {
    for (const t of state.tags) if (!chipHas(t, tags, gen, my)) return false;
    for (const t of state.ntags) if (chipHas(t, tags, gen, my)) return false;
  }
  for (const [k, op, v] of f.cond) {
    const x = k === 'h' ? (g.hours || 0) : k === 'ach' ? achPct(g) : k === 'p' ? (g.p == null ? null : g.p / 100) : (g.d || 0);
    if (x === null || !cmp(x, op, v)) return false;
  }
  return true;
}
const isSmart = l => !!(l && l.query != null);
const manual = () => state.lists.filter(l => !isSmart(l));
function smartIds(l) { const f = parseQuery(l.query); return [...state.games.keys()].filter(id => match(state.games.get(id), f, true)); }
function currentIds() {
  const inAny = new Set(manual().flatMap(l => l.items));
  const sm = state.lists.find(l => l.id === state.view && isSmart(l));
  if (sm) return smartIds(sm);
  if (state.view === 'wish') return Object.keys(state.wish.items).map(Number);
  if (state.view === 'wishout') return steamOutIds();
  if (state.view === 'all') return [...state.games.keys()];
  if (state.view === 'none') return [...state.games.keys()].filter(id => !inAny.has(id));
  return curList()?.items.slice() || [];
}
const curList = () => state.lists.find(l => l.id === state.view && !isSmart(l));
function visible() {
  const f = parseQuery($('#q').value), src = isWishView() ? state.wgames : state.games;
  let ids = currentIds().filter(id => src.has(id) && match(src.get(id), f));
  const s = $('#sort').value, G = id => src.get(id);
  const by = {
    name: (a, b) => (G(a).name || '').localeCompare(G(b).name || ''),
    hours: (a, b) => (G(b).hours || 0) - (G(a).hours || 0),
    last: (a, b) => (G(b).last || 0) - (G(a).last || 0),
    ach: (a, b) => (achPct(G(b)) ?? -1) - (achPct(G(a)) ?? -1),
    acq: (a, b) => acqOf(b) - acqOf(a) || (G(a).name || '').localeCompare(G(b).name || ''),
    added:(a, b) => (G(b).added || 0) - (G(a).added || 0),
    price: (a, b) => (G(a).p ?? 1e15) - (G(b).p ?? 1e15),
    disc: (a, b) => (G(b).d || 0) - (G(a).d || 0) || (G(a).p ?? 1e15) - (G(b).p ?? 1e15),
    rel: (a, b) => (G(b).rel || 0) - (G(a).rel || 0),
    rev: (a, b) => (G(b).rv?.[0] ?? -1) - (G(a).rv?.[0] ?? -1),
  }[s === 'order' && !curList() ? 'name' : s];
  if (by) ids.sort(by);
  return ids;
}

/* ---------- render ---------- */
const CDN = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps';
// у новых игр картинки лежат по адресу с хэшем: capsule → header.jpg → адрес из магазина (g.img) → скрыть
function imgFail(el, id) {
  const st = +(el.dataset.st || 0); el.dataset.st = st + 1;
  if (st === 0) el.src = `${CDN}/${id}/header.jpg`;
  else if (st === 1 && el.dataset.alt) el.src = el.dataset.alt;
  else { el.onerror = null; el.style.visibility = 'hidden'; }
}
function render() {
  buildWish();
  setSorts(isWishView() ? 'wish' : 'lib');
  const inAny = new Set(manual().flatMap(l => l.items));
  const side = $('#side'); side.innerHTML = '';
  const item = (id, name, n, editable, icon) => {
    const d = document.createElement('div');
    d.className = 'it' + (state.view === id ? ' on' : ''); d.dataset.id = id;
    d.innerHTML = `<span class="ic">${icon}</span><span class="nm"></span><span class="n">${n}</span>${editable ? '<span class="eds"><button class="ed" data-e="up" title="Выше">▲</button><button class="ed" data-e="ren" title="Переименовать">✎</button><button class="ed" data-e="del" title="Удалить">✕</button></span>' : ''}`;
    d.querySelector('.nm').textContent = name;
    side.append(d);
  };
  const sec = t => { const h = document.createElement('div'); h.className = 'sec'; h.textContent = t; side.append(h); };
  sec('Библиотека');
  item('all', 'Вся библиотека', state.games.size, false, '🎮');
  item('none', 'Без списка', [...state.games.keys()].filter(i => !inAny.has(i)).length, false, '📥');
  item('goals', 'Цели', pinCount(), false, '🎯');
  sec('Желаемое');
  item('wish', 'Вишлист', Object.keys(state.wish.items).length, false, '🎁');
  const outN = steamOutIds().length;
  if (outN || state.view === 'wishout') item('wishout', 'Убрать из Steam', outN, false, '🧹');
  const ws = document.createElement('button'); ws.className = 'add'; ws.textContent = '⇄ Синхронизировать со Steam'; ws.dataset.e = 'wsync';
  side.append(ws);
  sec('Мои списки');
  manual().forEach((l, i) => item(l.id, l.name, l.items.length, true, `<b>${i + 1}</b>`));
  const add = document.createElement('button'); add.className = 'add'; add.textContent = '+ Новый список'; add.dataset.e = 'add';
  side.append(add);
  sec('Умные списки');
  state.lists.filter(isSmart).forEach(l => item(l.id, l.name, smartIds(l).length, true, '⚡'));
  const sadd = document.createElement('button'); sadd.className = 'add'; sadd.textContent = '⚡ Из текущего поиска'; sadd.dataset.e = 'smart';
  side.append(sadd);

  const tb = $('#tagbar'); tb.innerHTML = ''; tb.classList.toggle('open', !!state.tagsOpen);
  const row = (label, items, cls) => {
    const r = document.createElement('div'); r.className = 'trow ' + cls;
    r.innerHTML = `<span class="lab">${label}</span><div class="chs"></div>`;
    const box = r.querySelector('.chs');
    // выбранные — первыми, чтобы были видны и в свёрнутом виде
    // выбранные — первыми, чтобы были видны и в свёрнутом виде. Клик: включить → исключить («без») → выключить
    const picked = t => state.tags.has(t) || state.ntags.has(t);
    const sorted = [...items].sort((a, b) => picked(b[0]) - picked(a[0]));
    for (const [t, n, label] of sorted) {
      const s = document.createElement('span'); s.className = 'ch' + (state.tags.has(t) ? ' on' : state.ntags.has(t) ? ' no' : '');
      s.title = state.ntags.has(t) ? 'Без этого тега. Клик — сбросить' : state.tags.has(t) ? 'Клик — наоборот, БЕЗ этого тега' : 'Клик — только с этим тегом';
      s.innerHTML = `<i></i><small>${n}</small>`; s.querySelector('i').textContent = label || t;
      s.onclick = () => { if (state.tags.has(t)) { state.tags.delete(t); state.ntags.add(t); } else if (state.ntags.has(t)) state.ntags.delete(t); else state.tags.add(t); render(); };
      box.append(s);
    }
    if (cls === 'my') { const e = document.createElement('span'); e.className = 'ch ed'; e.textContent = '✎ теги'; e.title = 'Создать, переименовать, удалить свои теги'; e.onclick = () => openTags([]); box.append(e); }
    tb.append(r);
  };
  const wv = isWishView();
  const myRow = utagCounts(wv ? currentIds() : [...state.games.keys()]);
  if (wv) {
    row('Мои', myRow, 'my');
    const st = storeTagCounts(currentIds()); if (st.length) row('Теги', st, 'tag');
  } else {
    if (myRow.some(x => x[1])) row('Мои', myRow, 'my');
    if (state.topGenres?.length) row('Жанры', state.topGenres, 'gen');
    if (state.topTags?.length) row('Теги', state.topTags, 'tag');
  }
  if (tb.children.length) {
    const nf = state.tags.size + state.ntags.size;
    const ctl = document.createElement('div'); ctl.className = 'tctl';
    ctl.innerHTML = `<button class="more">${state.tagsOpen ? 'Свернуть ▴' : 'Все теги ▾'}</button>${nf ? `<button class="clr">✕ Сбросить (${nf})</button>` : ''}`;
    ctl.querySelector('.more').onclick = () => { state.tagsOpen = !state.tagsOpen; render(); };
    if (nf) ctl.querySelector('.clr').onclick = () => { state.tags.clear(); state.ntags.clear(); render(); };
    tb.append(ctl);
  }

  $('#tagbar').hidden = state.view === 'goals';
  if (state.view === 'goals') { renderGoals(); LS.set('view', state.view); return; }
  const ids = visible(); state.visible = ids;
  for (const id of [...state.sel]) if (!ids.includes(id)) state.sel.delete(id);
  if (wv) { renderWish(ids); LS.set('view', state.view); return; }
  // шапка: название и сводка по тому, что сейчас видно
  const view = state.lists.find(l => l.id === state.view);
  const title = view ? (isSmart(view) ? '⚡ ' : '') + view.name : state.view === 'none' ? 'Без списка' : 'Вся библиотека';
  const G = ids.map(i => state.games.get(i));
  const hrs = G.reduce((a, g) => a + (g.hours || 0), 0);
  const withAch = G.filter(g => g.ach && g.ach[1]);
  const achAvg = withAch.length ? Math.round(withAch.reduce((a, g) => a + g.ach[0] / g.ach[1], 0) / withAch.length * 100) : null;
  const perfect = withAch.filter(g => g.ach[0] === g.ach[1]).length;
  const fresh = G.filter(g => !g.hours).length;
  $('#head').classList.toggle('hid', !!LS.get('headHidden', false));
  $('#head').innerHTML = `<h2></h2><button class="hx" title="Скрыть/показать сводку">${LS.get('headHidden', false) ? '▸' : '▾'}</button><div class="stats">
    <span><b>${ids.length}</b> игр</span><span><b>${Math.round(hrs).toLocaleString()}</b> ч наиграно</span>
    <span><b>${fresh}</b> не запускал</span>${achAvg !== null ? `<span>ачивки в среднем <b>${achAvg}%</b></span><span>🏆 <b>${perfect}</b> на 100%</span>` : ''}
    ${view && isSmart(view) ? `<span class="q">фильтр: <code></code></span>` : ''}</div>`;
  $('#head h2').textContent = title;
  $('#head .hx').onclick = () => { LS.set('headHidden', !LS.get('headHidden', false)); render(); };
  if (view && isSmart(view)) $('#head code').textContent = view.query;

  const box = $('#list'); box.innerHTML = '';
  if (!ids.length) box.innerHTML = `<div class="empty">${state.games.size ? '🕳 Здесь пусто. Перетащи сюда игры или поменяй фильтр.' : '🎮 Библиотека пуста.<br>Нажми ?, там по шагам: репо, токен, sync.cmd на ПК.'}</div>`;
  const frag = document.createDocumentFragment();
  const date = t => t ? new Date(t * 1000).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  for (const id of ids.slice(0, 3000)) {
    const g = state.games.get(id), p = achPct(g);
    const d = document.createElement('div');
    d.className = 'g' + (state.sel.has(id) ? ' sel' : '') + (p === 100 ? ' perfect' : ''); d.dataset.id = id; d.draggable = true;
    const where = manual().filter(l => l.items.includes(id) && l.id !== state.view).map(l => l.name);
    d.innerHTML = `<img loading="lazy" alt="" src="${CDN}/${id}/capsule_184x69.jpg" data-alt="${g.img || ''}" onerror="imgFail(this, ${id})">
      <div class="t"><div class="nm"></div><div class="meta"></div><div class="chips"></div></div>
      ${p !== null ? `<button type="button" class="ach" aria-label="Открыть достижения: ${g.ach[0]} из ${g.ach[1]}"><span class="lbl">${p === 100 ? '🏆 ' : ''}${g.ach[0]}/${g.ach[1]} · ${p}%</span><span class="bar"><i style="width:${p}%"></i></span></button>` : '<span class="achSpacer"></span>'}
      <div class="num"><b>${g.hours ? g.hours.toFixed(1) : '—'}</b>${g.hours ? ' ч' : ''}<small title="Последний запуск">${date(g.last)}</small>${acqOf(id) ? `<small class="acq" title="Добавлена в библиотеку ${date(acqOf(id))}">куплена ${new Date(acqOf(id) * 1000).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' })}</small>` : ''}</div>
      <button class="inf" title="Об игре и ачивки">ⓘ</button><a class="play" href="steam://run/${id}" title="Запустить в Steam">▶</a>`;
    d.querySelector('.nm').textContent = g.name;
    d.querySelector('.meta').textContent = (g.genres || []).slice(0, 3).join(' · ');
    const ch = d.querySelector('.chips');
    myChips(ch, id);
    for (const w of where) { const c = document.createElement('span'); c.className = 'in'; c.textContent = '🗂 ' + w; ch.append(c); }
    for (const t of (g.tags || []).filter(t => !GENRE_EN.has(norm(t))).slice(0, 4)) { const c = document.createElement('span'); c.className = 'tg' + (state.tags.has(t) ? ' on' : ''); c.textContent = t; c.dataset.tag = t; ch.append(c); }
    frag.append(d);
  }
  box.append(frag);
  $('#selbar').hidden = !state.sel.size;
  $('#selCount').textContent = `✔ ${state.sel.size}`;
  if (!state.sel.size) setBg(null);
  selButtons();
  LS.set('view', state.view);
}
function selButtons() {
  const wv = isWishView(), inList = !wv && !!curList(), ordered = inList && $('#sort').value === 'order';
  $('#selbar [data-act=move]').hidden = $('#selbar [data-act=copy]').hidden = wv;
  $('#selbar [data-act=remove]').hidden = !inList;
  $('#selbar [data-act=unwish]').hidden = state.view !== 'wish';
  $('#selbar [data-act=top]').hidden = $('#selbar [data-act=bottom]').hidden = !ordered;
}
// свои теги чипами в строке игры (кликабельны — фильтр)
function myChips(box, id) {
  for (const tid of tagsOf(id)) {
    const t = utag(tid); if (!t) continue;
    const c = document.createElement('span'); c.className = 'my' + (t.hide ? ' hide' : '') + (state.tags.has('#' + t.name) ? ' on' : '');
    c.textContent = tIco(t) + t.name; c.dataset.tag = '#' + t.name; box.append(c);
  }
}

// выделение без перерисовки списка (ничего не прыгает)
// фон выбранной игры: плавная смена двух слоёв (hero из библиотеки Steam → фон страницы магазина → обложка)
let bgLayer = 0, bgFor = null;
const bgUrls = id => { const g = state.games.get(id) || {}; return [`${CDN}/${id}/library_hero.jpg`, `${CDN}/${id}/page_bg_generated_v6b.jpg`, g.img, `${CDN}/${id}/header.jpg`].filter(Boolean); };
// подгружаем фон заранее, пока курсор над игрой — к клику он уже в кэше браузера
let hoverT;
document.addEventListener('mouseover', e => {
  const g = e.target.closest && e.target.closest('.g'); if (!g) return;
  clearTimeout(hoverT); hoverT = setTimeout(() => { new Image().src = bgUrls(+g.dataset.id)[0]; }, 150);
});
function setBg(id) {
  if (id === bgFor) return; bgFor = id;
  const L = document.querySelectorAll('#bg i');
  if (id == null) { L.forEach(x => x.classList.remove('on')); return; }
  const urls = bgUrls(id);
  const tryUrl = k => {
    if (k >= urls.length || bgFor !== id) return;
    const im = new Image();
    im.onload = () => {
      if (bgFor !== id) return;
      const next = L[bgLayer ^ 1], cur = L[bgLayer];
      next.style.backgroundImage = `url("${urls[k]}")`; next.classList.toggle('blur', k >= 2);
      next.classList.add('on'); cur.classList.remove('on'); bgLayer ^= 1;
    };
    im.onerror = () => tryUrl(k + 1);
    im.src = urls[k];
  };
  tryUrl(0);
}
function updateSel() {
  for (const el of $('#list').children) if (el.dataset.id) el.classList.toggle('sel', state.sel.has(+el.dataset.id));
  setBg(state.sel.size ? (state.sel.has(state.lastClick) ? state.lastClick : [...state.sel].pop()) : null);
  $('#selbar').hidden = !state.sel.size;
  $('#selCount').textContent = `✔ ${state.sel.size}`;
}

/* ---------- list operations ---------- */
const uid = () => 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function moveTo(targetId, ids, copy) {
  const t = state.lists.find(l => l.id === targetId); if (!t || isSmart(t)) return;
  const src = curList();
  if (!copy) {   // перенос: из текущего списка, а из «Вся библиотека» — из всех остальных списков
    for (const l of src ? [src] : manual()) if (l !== t) l.items = l.items.filter(i => !ids.includes(i));
  }
  for (const id of ids) if (!t.items.includes(id)) t.items.push(id);
  state.sel.clear(); changed(); render();
}
function removeFrom(ids) { const l = curList(); if (!l) return; l.items = l.items.filter(i => !ids.includes(i)); state.sel.clear(); changed(); render(); }
function reorder(ids, beforeId) {   // вставить ids перед beforeId (null = в конец)
  const l = curList(); if (!l) return;
  const rest = l.items.filter(i => !ids.includes(i));
  const k = beforeId == null ? rest.length : Math.max(0, rest.indexOf(beforeId));
  const keep = l.items.filter(i => ids.includes(i));   // сохраняем их взаимный порядок
  rest.splice(k, 0, ...keep); l.items = rest; changed(); render();
}
function pickList(title, cb) {
  const dlg = $('#pick'); $('#pickTitle').textContent = title;
  const box = $('#pickList'); box.innerHTML = '';
  state.lists.forEach((l, i) => {
    if (l.id === state.view || isSmart(l)) return;
    const b = document.createElement('button'); b.type = 'button'; b.textContent = `${i + 1}. ${l.name}`;
    b.onclick = () => { dlg.close(); cb(l.id); }; box.append(b);
  });
  const nb = document.createElement('button'); nb.type = 'button'; nb.textContent = '+ Новый список…';
  nb.onclick = () => { dlg.close(); const id = newList(); if (id) cb(id); }; box.append(nb);
  dlg.showModal();
}
function currentQuery() {
  const qt = (t, neg) => { const my = t[0] === '#', v = my ? t.slice(1) : t; return (neg ? '-' : '') + (my ? '#' : 'tag:') + (/\s/.test(v) ? `"${v}"` : v); };
  return [$('#q').value.trim(), ...[...state.tags].map(t => qt(t)), ...[...state.ntags].map(t => qt(t, true))].filter(Boolean).join(' ');
}
function newSmart() {
  let q = currentQuery();
  q = prompt('Фильтр умного списка (как в поиске). Примеры: tag:coop new · genre:RPG h>10 · ach<100 played', q);
  if (q == null || !q.trim()) return;
  const name = prompt('Название умного списка', q.trim()); if (!name) return;
  const l = { id: uid(), name: name.trim(), query: q.trim() };
  state.lists.push(l); state.view = l.id; $('#q').value = ''; state.tags.clear(); changed(); render();
}
function newList() {
  const name = prompt('Название списка'); if (!name) return null;
  const l = { id: uid(), name: name.trim(), items: [] }; state.lists.push(l); changed(); render(); return l.id;
}

/* ---------- events ---------- */
$('#side').addEventListener('click', e => {
  const it = e.target.closest('.it'), ed = e.target.dataset.e;
  if (ed === 'add') return newList();
  if (ed === 'smart') return newSmart();
  if (ed === 'wsync') { $('#side').classList.remove('open'); return syncSteam(); }
  if (!it) return;
  const l = state.lists.find(x => x.id === it.dataset.id), i = state.lists.indexOf(l);
  if (ed === 'ren') {
    const n = prompt('Название', l.name); if (!n) return; l.name = n.trim();
    if (isSmart(l)) { const q = prompt('Фильтр (как в поиске: tag:coop new h<1 …)', l.query); if (q != null) l.query = q.trim(); }
    changed(); render(); return;
  }
  if (ed === 'del') { if (confirm(`Удалить список «${l.name}»? Игры останутся в библиотеке.`)) { state.lists.splice(i, 1); if (state.view === l.id) state.view = 'all'; changed(); render(); } return; }
  if (ed === 'up') { if (i > 0) { state.lists.splice(i - 1, 0, state.lists.splice(i, 1)[0]); changed(); render(); } return; }
  const wasWish = isWishView();
  state.view = it.dataset.id; state.sel.clear(); $('#side').classList.remove('open'); $('#scroll').scrollTop = 0;
  if (wasWish !== isWishView()) { state.tags.clear(); state.ntags.clear(); }   // у вишлиста свои теги (из магазина, по-русски)
  if (!curList() && $('#sort').value === 'order') $('#sort').value = 'name';
  if (curList()) $('#sort').value = 'order';
  render();
});
$('#list').addEventListener('click', e => {
  if (e.target.closest('a')) return;
  const gi = e.target.closest('.g');
  if (gi && (e.target.closest('.inf') || e.target.closest('.ach'))) { openGame(+gi.dataset.id, !!e.target.closest('.ach')); return; }
  const gp = e.target.closest('[data-open]'); if (gp) { openGame(+gp.dataset.open, true); return; }
  const up = e.target.closest('[data-unpin]'); if (up) { const [a, k] = up.dataset.unpin.split('|'); togglePin(+a, k); render(); return; }
  const tg = e.target.dataset.tag;
  if (tg) { state.tags.has(tg) ? state.tags.delete(tg) : state.tags.add(tg); render(); return; }
  const g = e.target.closest('.g'); if (!g) return;
  const id = +g.dataset.id;
  if (e.shiftKey && state.lastClick != null) {
    const v = state.visible, a = v.indexOf(state.lastClick), b = v.indexOf(id);
    for (const x of v.slice(Math.min(a, b), Math.max(a, b) + 1)) state.sel.add(x);
  } else state.sel.has(id) ? state.sel.delete(id) : state.sel.add(id);
  state.lastClick = id; updateSel();
});
$('#selbar').addEventListener('click', e => {
  const a = e.target.dataset.act, ids = state.visible.filter(i => state.sel.has(i));
  if (a === 'move') pickList(`Переместить ${ids.length} → `, t => moveTo(t, ids, false));
  if (a === 'copy') pickList(`Копировать ${ids.length} → `, t => moveTo(t, ids, true));
  if (a === 'remove') removeFrom(ids);
  if (a === 'tags') openTags(ids);
  if (a === 'unwish') unwish(ids);
  if (a === 'top') reorder(ids, curList().items.find(i => !state.sel.has(i)) ?? null);
  if (a === 'bottom') reorder(ids, null);
  if (a === 'all') { state.visible.forEach(i => state.sel.add(i)); updateSel(); }
  if (a === 'none') { state.sel.clear(); updateSel(); }
});

// drag & drop (ПК): на список слева = перенос (Ctrl — копия), на игру в своём списке = порядок
let dragIds = null;
$('#list').addEventListener('dragstart', e => {
  const g = e.target.closest('.g'); if (!g) return;
  if (isWishView()) { e.preventDefault(); return; }   // игры вишлиста не куплены — в списки (коллекции Steam) их не кладём
  const id = +g.dataset.id;
  if (!state.sel.has(id)) { state.sel.clear(); state.sel.add(id); g.classList.add('sel'); }
  dragIds = state.visible.filter(i => state.sel.has(i));
  e.dataTransfer.setData('text/plain', dragIds.join(','));
  e.dataTransfer.effectAllowed = 'copyMove';
});
document.addEventListener('dragend', () => { dragIds = null; document.querySelectorAll('.drop,.before').forEach(x => x.classList.remove('drop', 'before')); });
$('#side').addEventListener('dragover', e => {
  const it = e.target.closest('.it'); if (!dragIds || !it || !manual().some(l => l.id === it.dataset.id)) return;
  e.preventDefault(); e.dataTransfer.dropEffect = e.ctrlKey ? 'copy' : 'move';
  document.querySelectorAll('.drop').forEach(x => x.classList.remove('drop')); it.classList.add('drop');
});
$('#side').addEventListener('drop', e => {
  const it = e.target.closest('.it'); if (!dragIds || !it) return;
  e.preventDefault(); moveTo(it.dataset.id, dragIds, e.ctrlKey);
});
$('#list').addEventListener('dragover', e => {
  if (!dragIds || !curList() || $('#sort').value !== 'order') return;
  const g = e.target.closest('.g'); e.preventDefault();
  document.querySelectorAll('.before').forEach(x => x.classList.remove('before'));
  if (g) g.classList.add('before');
});
$('#list').addEventListener('drop', e => {
  if (!dragIds || !curList() || $('#sort').value !== 'order') return;
  e.preventDefault(); const g = e.target.closest('.g');
  reorder(dragIds, g ? +g.dataset.id : null);
});

$('#list').addEventListener('dblclick', e => {
  const g = e.target.closest('.g'); if (!g || e.target.closest('a,button')) return;
  if (isWishView()) window.open(`https://store.steampowered.com/app/${g.dataset.id}`, '_blank', 'noopener'); else openGame(+g.dataset.id);
});
$('#q').addEventListener('input', () => { if (state.view === 'goals') state.view = 'all'; render(); });
$('#sort').addEventListener('change', () => { if (isWishView()) LS.set('wsort', $('#sort').value); render(); });
$('#helpBtn').onclick = () => $('#help').showModal();
$('#menuBtn').onclick = () => $('#side').classList.toggle('open');
$('#settingsBtn').onclick = () => { $('#sRepo').value = cfg.repo; $('#sToken').value = cfg.token; $('#sWorker').value = cfg.worker || ''; $('#sAccess').value = cfg.access || ''; $('#sCC').value = state.wish.cc || 'RU'; $('#sCC2').value = state.wish.cc2 || ''; $('#genOut').textContent = ''; $('#settings').showModal(); };
$('#genAccess').onclick = () => { const a = [...crypto.getRandomValues(new Uint8Array(18))].map(b => b.toString(16).padStart(2, '0')).join(''); $('#sAccess').value = a; $('#sAccess').type = 'text'; $('#genOut').textContent = 'скопируй его в секрет ACCESS'; };
$('#settings').addEventListener('close', () => {
  if ($('#settings').returnValue !== 'save') return;
  const lk = $('#sLink').value; $('#sLink').value = '';
  if (lk.trim()) { const c = parseSetup(lk); if (!c) return alert('Не распознал ссылку из QR.'); applyCfg(c); pull(); return; }
  cfg.repo = $('#sRepo').value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, '');
  cfg.token = $('#sToken').value.trim(); cfg.worker = $('#sWorker').value.trim().replace(/\/+$/, ''); cfg.access = $('#sAccess').value.trim();
  if (cfg.worker && !/^https:\/\//.test(cfg.worker)) cfg.worker = 'https://' + cfg.worker;
  const cc = ($('#sCC').value.trim().toUpperCase().match(/^[A-Z]{2}$/) || ['RU'])[0], cc2 = ($('#sCC2').value.trim().toUpperCase().match(/^[A-Z]{2}$/) || [''])[0];
  if (cc !== state.wish.cc || cc2 !== state.wish.cc2) { state.wish.cc = cc; state.wish.cc2 = cc2; changed(); }
  $('#sAccess').type = 'password'; LS.set('cfg', cfg); pull();
});
$('#reload').onclick = () => { $('#settings').close(); pull(); };
let pcWatch;
const pcSync = () => {
  location.href = 'steamlists://sync';
  status('🖥 идёт сбор на ПК…');
  // ждём, пока скрипт отправит новую библиотеку, и сами подхватываем её
  const was = LS.get('library', null)?.updated; let n = 0; clearInterval(pcWatch);
  pcWatch = setInterval(async () => {
    if (++n > 180) { clearInterval(pcWatch); return; }
    try { const r = await gh('library.json'); if (!r.ok) return; const j = await r.json(); state.shas['library.json'] = j.sha;
      const lib = j.content ? JSON.parse(dec(j.content)) : await (await gh('library.json', { raw: true })).json();
      if (lib.updated !== was) { clearInterval(pcWatch); det.clear(); LS.set('library', lib); setLibrary(lib); render(); status('✓ подхватил данные с ПК'); }
    } catch {}
  }, 20000);
};
$('#pcSync').onclick = pcSync; $('#pcBtn').onclick = pcSync;
$('#steamBtn').onclick = toSteam;
$('#syncBtn').onclick = () => steamSync();
$('#exportJson').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ lists: state.lists }, null, 1)], { type: 'application/json' }));
  a.download = `steam-lists-${new Date().toISOString().slice(0, 10)}.json`; a.click();
};
$('#importSteam').onclick = async () => {
  try {
    const sc = await load('steam-collections.json');
    if (!sc) return alert('Нет steam-collections.json. Запусти на ПК: steam-sync.ps1');
    let added = 0, upd = 0;
    for (const c of sc.collections) {
      const l = manual().find(x => x.steamId === c.id) || manual().find(x => x.name === c.name);
      if (l) { const before = l.items.length; for (const id of c.apps) if (!l.items.includes(id)) l.items.push(id); if (l.items.length > before) upd++; l.steamId = c.id; }
      else { state.lists.push({ id: uid(), name: c.name, steamId: c.id, items: c.apps.slice() }); added++; }
    }
    setLibrary(LS.get('library', null)); changed(); render();
    alert(`Импорт: новых списков ${added}, дополнено ${upd}.` + (sc.dynamic?.length ? `\nДинамические коллекции Steam пропущены: ${sc.dynamic.join(', ')}` : ''));
  } catch (e) { alert('Ошибка: ' + e.message); }
};
window.addEventListener('beforeunload', e => { if (state.dirty) { save(); e.preventDefault(); } });
document.addEventListener('visibilitychange', () => { if (document.hidden && state.dirty) save(); else if (!document.hidden && !state.dirty) pull(); });

/* ---------- карточка игры и ачивки ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const unent = s => { const t = document.createElement('textarea'); t.innerHTML = s || ''; return t.value; };
const det = new Map();   // appid -> Promise(карточка | null)
function getDet(id) {
  if (!det.has(id)) det.set(id, cfg.repo && cfg.token ? load(`games/${id}.json`).catch(() => null) : Promise.resolve(null));
  return det.get(id);
}
const pinCount = () => Object.values(state.pins).reduce((a, o) => a + Object.keys(o).length, 0);
function togglePin(appid, a) {
  const o = state.pins[appid] || (state.pins[appid] = {});
  if (o[a.id || a]) delete o[a.id || a]; else o[a.id] = { n: a.n, d: a.d, i: a.i };
  if (!Object.keys(o).length) delete state.pins[appid];
  changed();
}
const fmtDate = t => t > 1 ? new Date(t * 1000).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const rareCls = p => p == null ? '' : p < 5 ? 'r1' : p < 20 ? 'r2' : '';
// прогресс ачивки (34/100): связь «счётчик → ачивка» из файлов Steam на ПК (prog), значения — stats
function achProg(d, a) {
  const pr = d?.prog?.[a.id]; if (!pr || a.t > 0) return null;
  const [stat, min, max] = pr; if (!(max > min)) return null;
  const cur = Math.max(min, Math.min(max, +(d.stats?.[stat] ?? min)));
  return { cur, max, pct: Math.round(100 * (cur - min) / (max - min)) };
}
const progHtml = pg => pg ? `<div class="apg"><div class="bar"><i style="width:${pg.pct}%"></i></div><small>${pg.cur.toLocaleString()} / ${pg.max.toLocaleString()}</small></div>` : '';
function achRow(appid, a, pinned, d) {
  const done = a.t > 0, hid = a.h && !done && !a.d;
  return `<div class="ar${done ? ' done' : ''}"><img loading="lazy" src="${esc(done ? a.i : (a.g || a.i))}" alt="">
    <div class="at"><b>${esc(a.n)}</b><span>${hid ? '<i>Скрытое достижение</i>' : esc(a.d)}</span>${progHtml(achProg(d, a))}</div>
    <div class="ap ${rareCls(a.p)}">${a.p != null ? a.p + '%' : ''}<small>${done ? '✓ ' + fmtDate(a.t) : ''}</small></div>
    <button class="pin${pinned ? ' on' : ''}" data-pin="${esc(a.id)}" title="${pinned ? 'Открепить' : 'Закрепить в «Цели»'}">📌</button></div>`;
}
let gameOpen = null;
async function openGame(id, toAch) {
  const g = state.games.get(id) || { appid: id, name: `App ${id}` };
  gameOpen = { id, filter: 'all', sort: 'steam' };
  const dlg = $('#game'); dlg.innerHTML = '<div class="gd"><div class="gload">Загружаю…</div></div>';
  if (!dlg.open) dlg.showModal();
  const d = await getDet(id); if (gameOpen?.id !== id) return;
  gameOpen.d = d; drawGame(g, d);
  if (toAch) dlg.querySelector('.achs')?.scrollIntoView({ block: 'start' });
}
function drawGame(g, d) {
  const arr = x => x == null ? [] : [].concat(x);
  const id = g.appid, inf = { ...(d?.info || {}) }, ach = arr(d?.ach), st = gameOpen;
  inf.dev = arr(inf.dev); inf.pub = arr(inf.pub); inf.shots = arr(inf.shots);
  const done = ach.filter(a => a.t > 0).length, p = ach.length ? Math.round(100 * done / ach.length) : null;
  const steamid = LS.get('library', {})?.steamid;
  const link = (u, t) => `<a href="${esc(u)}" target="_blank" rel="noopener">${t}</a>`;
  const by = [inf.dev?.join(', '), inf.pub?.length && inf.pub.join(', ') !== inf.dev?.join(', ') ? inf.pub.join(', ') : '', inf.release].filter(Boolean).map(esc).join(' · ');
  let list = ach.filter(a => st.filter === 'all' || (st.filter === 'todo' ? !(a.t > 0) : st.filter === 'done' ? a.t > 0 : state.pins[id]?.[a.id]));
  if (st.sort === 'rare') list = list.slice().sort((a, b) => (a.p ?? 101) - (b.p ?? 101));
  if (st.sort === 'common') list = list.slice().sort((a, b) => (b.p ?? -1) - (a.p ?? -1));
  if (st.sort === 'close') list = list.slice().sort((a, b) => (achProg(d, b)?.pct ?? (b.t > 0 ? -2 : -1)) - (achProg(d, a)?.pct ?? (a.t > 0 ? -2 : -1)));
  if (st.sort === 'date') list = list.slice().sort((a, b) => (b.t || 0) - (a.t || 0));
  const inLists = manual().map(l => `<span class="lt${l.items.includes(id) ? ' on' : ''}" data-lt="${esc(l.id)}">${esc(l.name)}</span>`).join('');
  const myT = state.utags.map(t => `<span class="lt${hasTag(id, t.id) ? ' on' : ''}" data-ut="${esc(t.id)}">${tIco(t)}${esc(t.name)}</span>`).join('');
  $('#game').innerHTML = `<div class="gd">
    <div class="ghero"><img src="${CDN}/${id}/library_hero.jpg" onerror="this.onerror=null;this.src='${CDN}/${id}/header.jpg'" alt="">
      <div class="gtitle"><h3>${esc(d?.name || g.name)}</h3><div>${by}${inf.mc ? ` · <span class="mc">Metacritic ${inf.mc}</span>` : ''}</div></div>
      <button class="gx" data-x>✕</button></div>
    <div class="gbody">
      ${inf.desc ? `<p class="gdesc">${esc(unent(inf.desc))}</p>` : ''}
      <div class="gstats"><span><b>${g.hours ? g.hours.toFixed(1) : '0'}</b> ч</span>${g.last ? `<span>последний запуск <b>${fmtDate(g.last)}</b></span>` : '<span>не запускал</span>'}
        ${acqOf(id) ? `<span>в библиотеке с <b>${fmtDate(acqOf(id))}</b></span>` : ''}
        ${p !== null ? `<button type="button" class="gach" data-ach-jump>Ачивки <b>${done}/${ach.length}</b> · ${p}%</button>` : ''}</div>
      ${p !== null ? `<div class="bar big"><i style="width:${p}%"></i></div>` : ''}
      <div class="glinks"><a class="primary" href="steam://run/${id}">▶ Играть</a>
        ${link(`https://store.steampowered.com/app/${id}`, 'Магазин')}
        ${link(steamid ? `https://steamcommunity.com/profiles/${steamid}/stats/${id}/achievements` : `https://steamcommunity.com/stats/${id}/achievements`, 'Ачивки в Steam')}
        ${link(`https://steamcommunity.com/app/${id}`, 'Сообщество Steam')}
        ${link(`https://steamcommunity.com/app/${id}/guides`, 'Гайды')}
        ${link(`https://steamdb.info/app/${id}/`, 'SteamDB')}
        ${link(`https://www.pcgamingwiki.com/api/appid.php?appid=${id}`, 'PCGamingWiki')}
        ${link(`https://howlongtobeat.com/?q=${encodeURIComponent(g.name || '')}`, 'Сколько проходить')}
        ${inf.site ? link(inf.site, 'Сайт') : ''}</div>
      ${inLists ? `<div class="glists"><span class="lab">Списки</span>${inLists}</div>` : ''}
      <div class="glists"><span class="lab">Мои теги</span>${myT}</div>
      ${inf.shots?.length ? `<div class="shots">${inf.shots.map(u => `<a href="${esc(u.replace('.600x338', ''))}" target="_blank"><img loading="lazy" src="${esc(u)}" alt=""></a>`).join('')}</div>` : ''}
      <div class="achs"><div class="ahead"><h4>Достижения ${ach.length ? `${done}/${ach.length}` : ''}</h4>
        ${ach.length ? `<span class="af">${[['all', 'Все'], ['todo', 'Не получены'], ['done', 'Получены'], ['pin', '📌']].map(([k, t]) => `<button data-f="${k}" class="${st.filter === k ? 'on' : ''}">${t}</button>`).join('')}</span>
        <select data-s>${[['steam', 'Порядок Steam'], ['close', 'Ближе к получению'], ['rare', 'Сначала редкие'], ['common', 'Сначала частые'], ['date', 'Недавно полученные']].map(([k, t]) => `<option value="${k}"${st.sort === k ? ' selected' : ''}>${t}</option>`).join('')}</select>` : ''}</div>
        ${d && g.ach && g.ach[0] > done && d.src !== 'local' && d.src !== 'api' ? `<p class="hint">Всего получено <b>${g.ach[0]}/${g.ach[1]}</b>, но какие именно — Steam сейчас не отдаёт (профиль закрыт). Точно видно для игр, запускавшихся на этом ПК: нажми «🖥 С ПК».</p>` : ''}
        ${!d ? `<p class="hint">Нет подробностей об игре. Запусти на ПК новый <code>sync.cmd</code> (ZIP в «?»), он соберёт описания и ачивки.</p>`
          : ach.length ? list.map(a => achRow(id, a, !!state.pins[id]?.[a.id], d)).join('') || '<p class="hint">Пусто.</p>' : '<p class="hint">У игры нет достижений.</p>'}
      </div>
    </div></div>`;
}
$('#game').addEventListener('click', e => {
  const dlg = $('#game'), st = gameOpen; if (!st) return;
  if (e.target === dlg || e.target.closest('[data-x]')) { dlg.close(); return; }
  if (e.target.closest('[data-ach-jump]')) { dlg.querySelector('.achs').scrollIntoView({ block: 'start' }); return; }
  const g = state.games.get(st.id) || { appid: st.id, name: `App ${st.id}` };
  const f = e.target.closest('[data-f]'); if (f) { st.filter = f.dataset.f; drawGame(g, st.d); return; }
  const pn = e.target.closest('[data-pin]');
  if (pn) { const a = [].concat(st.d.ach).find(x => x.id === pn.dataset.pin); togglePin(st.id, a); const on = !!state.pins[st.id]?.[a.id]; pn.classList.toggle('on', on); pn.title = on ? 'Открепить' : 'Закрепить в «Цели»'; render(); return; }
  const ut = e.target.closest('[data-ut]');
  if (ut) { setTag(st.id, ut.dataset.ut, !hasTag(st.id, ut.dataset.ut)); ut.classList.toggle('on'); changed(); render(); return; }
  const lt = e.target.closest('[data-lt]');
  if (lt) { const l = manual().find(x => x.id === lt.dataset.lt); if (!l) return; if (l.items.includes(st.id)) l.items = l.items.filter(i => i !== st.id); else l.items.push(st.id); lt.classList.toggle('on'); changed(); render(); }
});
$('#game').addEventListener('change', e => { if (e.target.matches('[data-s]')) { gameOpen.sort = e.target.value; drawGame(state.games.get(gameOpen.id) || { appid: gameOpen.id }, gameOpen.d); } });
$('#game').addEventListener('close', () => { gameOpen = null; });

// «Цели»: все закреплённые ачивки по играм; статус «получено» — из свежих карточек
function renderGoals() {
  const box = $('#list'); state.visible = []; state.sel.clear(); $('#selbar').hidden = true; setBg(null);
  const ids = Object.keys(state.pins).map(Number).sort((a, b) => (state.games.get(b)?.last || 0) - (state.games.get(a)?.last || 0));
  $('#head').innerHTML = `<h2>🎯 Цели</h2><div class="stats"><span><b>${pinCount()}</b> закреплено в <b>${ids.length}</b> играх</span></div>`;
  if (!ids.length) { box.innerHTML = '<div class="empty">📌 Здесь будут закреплённые ачивки.<br>Открой игру (ⓘ или двойной клик) и нажми 📌 у нужных.</div>'; return; }
  box.innerHTML = ids.map(id => {
    const g = state.games.get(id) || { name: `App ${id}` }, pins = state.pins[id];
    return `<div class="goal" data-gid="${id}"><div class="gh" data-open="${id}"><img src="${CDN}/${id}/capsule_184x69.jpg" onerror="this.style.visibility='hidden'" alt=""><b>${esc(g.name)}</b><span class="gp"></span></div>
      ${Object.entries(pins).map(([k, a]) => `<div class="ar" data-a="${esc(k)}"><img loading="lazy" src="${esc(a.i)}" alt=""><div class="at"><b>${esc(a.n)}</b><span>${esc(a.d)}</span></div><div class="ap"><small></small></div><button class="pin on" data-unpin="${id}|${esc(k)}" title="Открепить">📌</button></div>`).join('')}</div>`;
  }).join('');
  for (const id of ids) getDet(id).then(d => {
    const el = box.querySelector(`.goal[data-gid="${id}"]`); if (!el || !d?.ach) return; d.ach = [].concat(d.ach);
    const done = d.ach.filter(a => a.t > 0).length; el.querySelector('.gp').textContent = `${done}/${d.ach.length}`;
    for (const r of el.querySelectorAll('.ar')) {
      const a = d.ach.find(x => x.id === r.dataset.a); if (!a) continue;
      if (a.t > 0) { r.classList.add('done'); r.querySelector('small').textContent = '✓ получено ' + fmtDate(a.t); }
      else { const pg = achProg(d, a); if (pg) r.querySelector('.at').insertAdjacentHTML('beforeend', progHtml(pg)); }
      if (a.p != null) { const ap = r.querySelector('.ap'); ap.classList.add(...[rareCls(a.p)].filter(Boolean)); ap.prepend(a.p + '%'); }
    }
  });
}

/* ---------- ⟳ обновление из Steam прямо в браузере (через Worker) ---------- */
async function wk(path, params) {
  const r = await fetch(`${cfg.worker}${path}?${new URLSearchParams(params)}`, { headers: { 'X-Access': cfg.access } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Worker ${r.status}`);
  return j;
}
async function ghApi(path, method = 'GET', body) {
  const r = await fetch(`https://api.github.com/repos/${cfg.repo}${path ? '/' + path : ''}`, { method, cache: 'no-store',
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json' }, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`GitHub ${path.split('/')[0]}… ${r.status}`);
  return r.json();
}
// много файлов одним коммитом (как в steam-sync.ps1)
async function pushFiles(files, msg) {
  const br = (await ghApi('')).default_branch;
  for (let t = 0; ; t++) {
    try {
      const head = (await ghApi(`git/ref/heads/${br}`)).object.sha;
      const base = (await ghApi(`git/commits/${head}`)).tree.sha;
      const tree = await ghApi('git/trees', 'POST', { base_tree: base, tree: Object.entries(files).map(([path, content]) => ({ path, mode: '100644', type: 'blob', content })) });
      const c = await ghApi('git/commits', 'POST', { message: msg, tree: tree.sha, parents: [head] });
      await ghApi(`git/refs/heads/${br}`, 'PATCH', { sha: c.sha }); return;
    } catch (e) { if (t >= 2) throw e; await new Promise(r => setTimeout(r, 2000)); }
  }
}
let syncing = false;
async function steamSync(quiet) {
  if (syncing) return;
  if (quiet && (!cfg.repo || !cfg.token || !cfg.worker || !cfg.access || !LS.get('library', null)?.steamid)) return;
  if (!cfg.repo || !cfg.token) return alert('Сначала ⚙: репо и токен GitHub.');
  if (!cfg.worker || !cfg.access) { alert('Для ⟳ нужен Cloudflare Worker. Инструкция: «?» → «Обновление без ПК».'); $('#help').showModal(); return; }
  const old = LS.get('library', null);
  let steamid = old?.steamid;
  if (!steamid) { steamid = (prompt('SteamID64 (17 цифр, 7656…). Его видно в адресе профиля или на steamid.io') || '').trim(); if (!/^\d{17}$/.test(steamid)) return; }
  syncing = true; $('#syncBtn').classList.add('spin');
  try {
    status('Steam: библиотека…');
    const owned = (await wk('/owned', { steamid })).games;
    if (!owned.length) throw new Error('Steam вернул пустую библиотеку');
    const prev = new Map((old?.games || []).map(g => [g.appid, g]));
    const games = owned.map(o => { const p = prev.get(o.appid) || {}; return { appid: o.appid, name: o.name || p.name, hours: o.hours, last: o.last, genres: p.genres || [], tags: p.tags || [], img: p.img || null, ach: p.ach || null }; });
    // что обновлять: новые игры и те, в которые играл с прошлого раза
    const todo = games.filter(g => { const p = prev.get(g.appid); return !p || !(p.genres?.length || p.tags?.length) || p.last !== g.last; });
    // необработанные игры сохраняем со старыми данными, чтобы прерванный ⟳ потом продолжил с них
    const done = new Set(), todoIds = new Set(todo.map(g => g.appid));
    const lib = () => ({ version: 1, steamid, source: 'api', updated: new Date().toISOString(),
      games: games.map(g => !todoIds.has(g.appid) || done.has(g.appid) ? g : prev.get(g.appid)).filter(Boolean) });
    let files = {}, n = 0, errs = 0;
    let pend = [];
    const flush = async () => {
      if (!Object.keys(files).length && !pend.length) return;
      status(`отправляю… ${n}/${todo.length}`);
      if (Object.keys(files).length) await pushFiles(files, `⟳ карточки игр (${Object.keys(files).length})`);
      files = {}; pend.forEach(id => done.add(id)); pend = [];
      const L = lib(); await store('library.json', L, `⟳ библиотека (${n}/${todo.length})`); LS.set('library', L);
    };
    for (const g of todo) {
      n++; status(`Steam: ${n}/${todo.length} · ${g.name}`);
      const isNew = !prev.has(g.appid) || !(prev.get(g.appid).genres?.length || prev.get(g.appid).tags?.length);
      let d;
      try { d = await wk('/game', { appid: g.appid, steamid, played: g.hours > 0 ? 1 : '', tags: isNew ? 1 : '' }); }
      catch (e) { errs++; if (errs > 20) { await flush().catch(() => {}); throw e; } continue; }
      if (d.genres?.length) g.genres = d.genres;
      if (d.tags?.length) g.tags = d.tags;
      if (d.img && !g.img) g.img = d.img;
      const od = (d.info || d.ach.length) ? await getDet(g.appid) : null;   // prog и локальные ачивки кладёт только PC-скрипт — сохраняем
      // Steam не отдал ачивки (закрытый профиль) — оставляем, что было, нулями не затираем
      if (g.hours > 0 && !d.playerOk && od?.ach) { const ot = Object.fromEntries([].concat(od.ach).map(a => [a.id, a.t])); d.ach.forEach(a => { a.t = ot[a.id] || 0; }); }
      if (g.hours > 0 && d.ach.length && d.playerOk) g.ach = [d.ach.filter(a => a.t > 0).length, d.ach.length];
      if (d.info || d.ach.length) {
        files[`games/${g.appid}.json`] = JSON.stringify({ appid: g.appid, name: d.name || g.name, info: d.info || od?.info || null, ach: d.ach, achLast: g.last,
          prog: od?.prog || null, stats: d.stats || od?.stats || null, src: d.playerOk ? 'api' : (od?.src || null), updated: new Date().toISOString() });
        det.delete(g.appid);
      }
      pend.push(g.appid);
      if (pend.length >= 40) await flush();
      await new Promise(r => setTimeout(r, d.storeOk ? 900 : 5000));   // магазин Steam ограничивает частоту
    }
    await flush();
    if (!todo.length) { const L = lib(); await store('library.json', L, `⟳ библиотека (${games.length} игр)`); LS.set('library', L); }
    setLibrary(LS.get('library', null)); render();
    status(`✓ обновлено: ${todo.length} игр` + (errs ? `, ошибок ${errs}` : ''));
  } catch (e) { status('⚠ ' + e.message); if (!quiet) alert('Обновление прервано: ' + e.message + '\nУже обработанное сохранено, следующий ⟳ продолжит.'); }
  finally { syncing = false; $('#syncBtn').classList.remove('spin'); }
}

// «💾 В Steam»: сохранить в репо и запустить выгрузку на этом ПК через ссылку steamlists://
async function toSteam() {
  if (!confirm('Записать списки в коллекции Steam?\n\nОткроется окно на ПК: Steam закроется, списки запишутся, Steam запустится снова. Перед записью делается бэкап.')) return;
  clearTimeout(saveTimer); if (state.dirty) await save();
  if (state.dirty) { alert('Списки не сохранились в репо (см. статус справа сверху). Проверь сеть и попробуй ещё раз.'); return; }
  location.href = 'steamlists://export';
  status('если окно не открылось — один раз запусти новый sync.cmd');
}

/* ---------- вишлист: приватный, с ценами, своими тегами и синхронизацией категорий со Steam ----------
   Игры вишлиста живут в lists.json (wish/tags/gtags), цены — в prices.json.
   Со Steam приложение говорит тремя путями:
   - «мост»: закладка на странице магазина Steam открывает приложение и передаёт ему запросы к API Steam
     от имени залогиненного пользователя (токен остаётся на странице Steam). Вишлист, категории, цены, поиск;
   - Worker (если настроен): только цены и поиск, сам, раз в 6 часов;
   - sync.cmd на ПК: только цены. */
const isWishView = () => state.view === 'wish' || state.view === 'wishout';
const owned = id => state.games.has(id) && !state.games.get(id).stub;
const wishIds = () => [...new Set([...Object.keys(state.wish.items), ...Object.keys(state.wish.gone)])].map(Number);
const storeUrl = id => `https://store.steampowered.com/app/${id}`;
// есть в вишлисте Steam (по последней синхронизации), но здесь помечены 🔒 или убраны — снять руками
function steamOutIds() { const W = state.wish; return (W.steam?.apps || []).filter(a => W.gone[a] || (W.items[a] && isHidden(a))); }
function buildWish() {
  const W = state.wish, P = state.prices?.items || {}, TN = state.prices?.tagNames || {}, inSteam = new Set(W.steam?.apps || []), m = new Map();
  for (const id of wishIds()) {
    const it = W.items[id] || {}, p = P[id] || {};
    m.set(id, { appid: id, name: p.n || it.n || `App ${id}`, added: it.t || 0, inSteam: inSteam.has(id), tags: [].concat(p.tags || []).map(t => TN[t]).filter(Boolean),
      img: p.img || '', p: p.p ?? null, o: p.o ?? null, d: p.d || 0, f: p.f || '', fo: p.fo || '', e: p.e || 0, cc: p.cc || '', free: !!p.free,
      soon: !!p.soon, rel: p.rel || 0, cs: p.cs || '', rv: p.rv || null, na: p.na || null, known: !!P[id] });
  }
  state.wgames = m;
}
function pruneOwned() {   // купил — из вишлиста убираем (Steam делает так же)
  if (!state.games.size) return;
  let n = 0;
  for (const k of Object.keys(state.wish.items)) if (owned(+k)) { delete state.wish.items[k]; n++; }
  for (const k of Object.keys(state.wish.gone)) if (owned(+k)) delete state.wish.gone[k];
  if (n) { changed(); status(`куплено — убрано из вишлиста: ${n}`); }
}
const utagCounts = ids => state.utags.map(t => ['#' + t.name, ids.filter(id => hasTag(id, t.id)).length, (t.hide || t.cat || t.local ? tIco(t) : '') + t.name]);
function storeTagCounts(ids) {
  const c = {}; for (const id of ids) for (const t of state.wgames.get(id)?.tags || []) c[t] = (c[t] || 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 80);
}
const SORTS = {
  lib: [['order', 'Мой порядок'], ['name', 'По названию'], ['hours', 'По часам'], ['last', 'Последний запуск'], ['acq', 'Дата добавления'], ['ach', 'По ачивкам']],
  wish: [['added', 'Недавно добавленные'], ['disc', 'Сначала скидки'], ['price', 'Сначала дешёвые'], ['name', 'По названию'], ['rel', 'По дате выхода'], ['rev', 'По отзывам']],
};
function setSorts(kind) {
  const s = $('#sort'); if (s.dataset.kind === kind) return;
  const cur = s.value;
  s.innerHTML = SORTS[kind].map(([v, t]) => `<option value="${v}">${t}</option>`).join(''); s.dataset.kind = kind;
  s.value = kind === 'wish' ? LS.get('wsort', 'added') : SORTS.lib.some(x => x[0] === cur) && cur !== 'order' ? cur : curList() ? 'order' : 'name';
  if (!s.value) s.selectedIndex = 0;
}
const CUR = { RU: 'RUB', US: 'USD', KZ: 'KZT', UA: 'UAH', BY: 'USD', TR: 'USD', AR: 'USD', GB: 'GBP', PL: 'PLN', BR: 'BRL', IN: 'INR', CN: 'CNY', JP: 'JPY', DE: 'EUR', FR: 'EUR', ES: 'EUR', IT: 'EUR', NL: 'EUR', FI: 'EUR', AT: 'EUR' };
function money(c, cc) {
  const v = c / 100, cur = CUR[cc];
  try { return cur ? v.toLocaleString('ru-RU', { style: 'currency', currency: cur, maximumFractionDigits: v % 1 ? 2 : 0 }) : v.toLocaleString('ru-RU') + ' ' + (cc || ''); }
  catch { return String(v); }
}
const fmtDay = t => new Date(t * 1000).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 90 ? 'только что' : s < 3600 ? `${Math.round(s / 60)} мин назад` : s < 86400 ? `${Math.round(s / 3600)} ч назад` : new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}
// минимальная цена за время отслеживания (в том же регионе)
function minPrice(id, g) {
  const h = state.prices?.hist?.[id]; if (!h || g.p == null) return null;
  let m = null; for (const e of h) if (e[3] === g.cc && (m === null || e[1] < m)) m = e[1];
  return m;
}
function priceHtml(g) {
  const lo = minPrice(g.appid, g);
  const main = g.na === 'region' ? '<span class="na">нет в регионе</span>' : g.na === 'gone' ? '<span class="na">нет в магазине</span>'
    : g.free ? '<b class="pf">Бесплатно</b>' : g.p == null ? `<span class="na">${g.known ? (g.soon ? 'скоро' : 'нет цены') : 'цена ?'}</span>`
    : `${g.d > 0 ? `<span class="dc">−${g.d}%</span>` : ''}<span class="pp">${g.d > 0 && g.fo ? `<s>${esc(g.fo)}</s>` : ''}<b>${esc(g.f || money(g.p, g.cc))}</b></span>`;
  const sub = [g.d > 0 && g.e ? 'до ' + fmtDay(g.e) : '', lo != null && !g.na ? (lo < g.p ? 'мин. ' + money(lo, g.cc) : g.d > 0 ? '🔥 минимум' : '') : '',
    g.cc && g.cc !== (state.wish.cc || 'RU') ? 'регион ' + g.cc : ''].filter(Boolean).join(' · ');
  return main + (sub ? `<small>${sub}</small>` : '');
}
function wishMeta(g) {
  const rel = g.soon ? (g.cs || 'скоро выйдет') : g.rel ? fmtDate(g.rel) : '';
  const ad = fmtDate(Math.floor((g.added || 0) / 1000));
  return [rel, g.rv ? `${g.rv[2] || 'отзывы'} · ${g.rv[0]}%` : '', ad ? 'добавлено ' + ad : ''].filter(Boolean).join(' · ');
}
function renderWish(ids) {
  const out = state.view === 'wishout', W = state.wish, cc = W.cc || 'RU', all = Object.keys(W.items).length;
  const G = ids.map(i => state.wgames.get(i));
  const inCc = G.filter(g => g.p != null && g.cc === cc && !g.na);
  const sum = inCc.reduce((a, g) => a + g.p, 0), full = inCc.reduce((a, g) => a + (g.o ?? g.p), 0), inSt = G.filter(g => g.inSteam).length;
  $('#head').classList.remove('hid');
  $('#head').innerHTML = `<h2>${out ? '🧹 Убрать из вишлиста Steam' : '🎁 Вишлист'}</h2>
    <div class="hbtns">${out ? '' : '<button data-h="add" class="primary">+ Добавить</button>'}<button data-h="sync" title="Забрать вишлист и категории из Steam, отправить свои теги, обновить цены">⇄ Steam</button>${out ? '' : '<button data-h="export" title="То, что сейчас видно по фильтрам: страница для печати, сохранения в PDF или файлом .html">⎙ HTML / PDF</button>'}</div>
    <div class="stats">${out ? `<span>Эти игры есть в вишлисте Steam, но здесь помечены 🔒 или убраны. Открой страницу игры, нажми «В вишлисте» → убрать. Потом «⇄ Steam» — и они пропадут отсюда.</span>`
      : `<span><b>${ids.length}</b>${ids.length !== all ? ` из ${all}` : ''} игр</span><span>🔥 <b>${G.filter(g => g.d > 0).length}</b> со скидкой</span>
      ${sum ? `<span>всего <b>${money(sum, cc)}</b>${full > sum ? ` <s>${money(full, cc)}</s>` : ''}</span>` : ''}
      <span>в Steam <b>${inSt}</b> · только здесь <b>${ids.length - inSt}</b></span>
      <span>${state.prices?.updated ? 'цены ' + ago(state.prices.updated) : 'цены ещё не загружались'}</span>${W.steam?.at ? `<span>⇄ ${ago(W.steam.at)}</span>` : ''}`}</div>`;
  $('#head [data-h=add]')?.addEventListener('click', openAdd);
  $('#head [data-h=sync]').addEventListener('click', () => syncSteam());
  $('#head [data-h=export]')?.addEventListener('click', exportWish);
  const box = $('#list'); box.innerHTML = '';
  if (!ids.length) box.innerHTML = `<div class="empty">${out ? '✨ Всё чисто: в вишлисте Steam нет скрытых игр.' : all ? '🕳 Ничего не подходит под фильтр.'
    : '🎁 Вишлист пуст.<br>«+ Добавить» — ссылка на игру в магазине Steam или её номер.<br>«⇄ Steam» — забрать вишлист и категории из Steam.'}</div>`;
  const frag = document.createDocumentFragment();
  for (const id of ids) frag.append(wishRow(id, state.wgames.get(id), out));
  box.append(frag);
  $('#selbar').hidden = !state.sel.size; $('#selCount').textContent = `✔ ${state.sel.size}`;
  if (!state.sel.size) setBg(null);
  selButtons();
}
function wishRow(id, g, out) {
  const d = document.createElement('div');
  d.className = 'g w' + (state.sel.has(id) ? ' sel' : '') + (g.d > 0 ? ' sale' : ''); d.dataset.id = id;
  d.innerHTML = `<img loading="lazy" alt="" src="${CDN}/${id}/capsule_184x69.jpg" data-alt="${esc(g.img)}" onerror="imgFail(this, ${id})">
    <div class="t"><div class="nm"></div><div class="meta"></div><div class="chips"></div></div>
    <div class="price">${priceHtml(g)}</div>
    ${out ? `<a class="unw" href="${storeUrl(id)}" target="_blank" rel="noopener" title="Открой страницу и сними «В вишлисте»">Убрать в Steam ↗</a>`
      : `<a class="inf" href="${storeUrl(id)}" target="_blank" rel="noopener" title="Открыть в магазине Steam">↗</a>`}`;
  d.querySelector('.nm').textContent = g.name;
  d.querySelector('.meta').textContent = wishMeta(g);
  const ch = d.querySelector('.chips'), chip = (cls, t) => { const c = document.createElement('span'); c.className = cls; c.textContent = t; ch.append(c); return c; };
  myChips(ch, id);
  if (out) chip('in', state.wish.gone[id] ? '✕ убрано здесь' : '🔒 скрыта');
  else if (g.inSteam) chip('st', 'в вишлисте Steam');
  for (const t of g.tags.slice(0, 4)) chip('tg' + (state.tags.has(t) ? ' on' : ''), t).dataset.tag = t;
  return d;
}
function unwish(ids) {
  const W = state.wish, inSteam = new Set(W.steam?.apps || []); let st = 0;
  for (const id of ids) { if (inSteam.has(id)) { W.gone[id] = 1; st++; } delete W.items[id]; }
  state.sel.clear(); changed(); render();
  if (st) status(`${st} из них лежат в вишлисте Steam — см. «🧹 Убрать из Steam»`);
}
function addWish(id, name, hide) {
  const W = state.wish;
  if (!W.items[id]) W.items[id] = name ? { t: Date.now(), n: name } : { t: Date.now() };
  delete W.gone[id];
  if (hide) setTag(id, HIDE, true);
  changed(); render();
  const call = channel();
  if (call) fetchItems(call, [id]).then(o => mergePrices(o, call)).then(render).catch(e => status('⚠ цена: ' + e.message));
}

/* --- свои теги: диалог --- */
let tagIds = [];
const tIco = t => t.hide ? '🔒 ' : t.local ? '🚫 ' : t.cat ? '☁ ' : '# ';
function openTags(ids) { tagIds = ids; $('#tagNew').value = ''; drawTags(); $('#tagDlg').showModal(); }
function drawTags() {
  $('#tagTitle').textContent = tagIds.length ? `Теги для ${tagIds.length} ${tagIds.length === 1 ? 'игры' : 'игр'}` : 'Мои теги';
  const box = $('#tagList'); box.innerHTML = '';
  for (const t of state.utags) {
    const n = tagIds.filter(id => hasTag(id, t.id)).length;
    const r = document.createElement('label'); r.className = 'tr';
    r.innerHTML = `${tagIds.length ? `<input type="checkbox" data-c="${esc(t.id)}"${n && n === tagIds.length ? ' checked' : ''}>` : ''}<span class="tn"></span>
      <small>${t.hide ? '🔒 не держать в вишлисте Steam' : t.local ? '🚫 не в Steam (хранится в Steam Lists)' : t.cat ? '☁ категория вишлиста Steam' : ''}</small>
      ${t.hide ? '' : `<button type="button" data-l="${esc(t.id)}" title="${t.local ? 'Сейчас не уходит в Steam. Нажми — будет синхронизироваться со Steam как категория' : 'Сейчас уходит в Steam. Нажми — тег останется в Steam Lists на всех устройствах, но в Steam не попадёт'}">${t.local ? '🚫' : '☁'}</button>`}
      <button type="button" data-r="${esc(t.id)}" title="Переименовать">✎</button>${t.hide ? '' : `<button type="button" data-d="${esc(t.id)}" title="Удалить тег">✕</button>`}`;
    r.querySelector('.tn').textContent = t.name;
    const cb = r.querySelector('input'); if (cb) cb.indeterminate = n > 0 && n < tagIds.length;
    box.append(r);
  }
}
$('#tagList').addEventListener('change', e => {
  const tid = e.target.dataset.c; if (!tid) return;
  for (const id of tagIds) setTag(id, tid, e.target.checked);
  changed(); render(); drawTags();
});
$('#tagList').addEventListener('click', e => {
  const r = e.target.closest('[data-r]'), d = e.target.closest('[data-d]'), l = e.target.closest('[data-l]');
  if (l) {
    e.preventDefault(); const t = utag(l.dataset.l);
    if (t.local) delete t.local;   // при следующей «⇄ Steam» станет категорией (если им помечены игры из вишлиста Steam)
    else {
      if (t.cat && !confirm(`Не отправлять «${t.name}» в Steam? Тег останется в Steam Lists на всех устройствах.\nКатегория в вишлисте Steam останется как есть (удаляется в самом Steam), но синхронизироваться с ней тег больше не будет.`)) return;
      if (t.cat) { state.wish.ignoreCats[t.cat] = 1; delete t.cat; }
      t.local = true;
    }
    changed(); render(); drawTags();
  }
  if (r) {
    e.preventDefault(); const t = utag(r.dataset.r); const n = prompt('Название тега', t.name); if (!n || !n.trim()) return;
    if (state.utags.some(x => x !== t && norm(x.name) === norm(n))) return alert('Такой тег уже есть.');
    for (const s of [state.tags, state.ntags]) if (s.delete('#' + t.name)) s.add('#' + n.trim());
    t.name = n.trim(); changed(); render(); drawTags();
  }
  if (d) {
    e.preventDefault(); const t = utag(d.dataset.d);
    if (!confirm(`Удалить тег «${t.name}»? С игр он снимется.` + (t.cat ? '\nКатегория в вишлисте Steam останется (удаляется в самом Steam), обратно сюда она больше не подтянется.' : ''))) return;
    if (t.cat) state.wish.ignoreCats[t.cat] = 1;
    for (const k of Object.keys(state.gtags)) setTag(k, t.id, false);
    state.utags = state.utags.filter(x => x !== t); state.tags.delete('#' + t.name); state.ntags.delete('#' + t.name);
    changed(); render(); drawTags();
  }
});
$('#tagAdd').onclick = () => {
  const v = $('#tagNew').value.trim(); if (!v) return;
  if (state.utags.some(t => norm(t.name) === norm(v))) return alert('Такой тег уже есть.');
  const t = { id: uid(), name: v }; if ($('#tagLocal').checked) t.local = true; state.utags.push(t);
  for (const id of tagIds) setTag(id, t.id, true);
  $('#tagNew').value = ''; changed(); render(); drawTags();
};
$('#tagNew').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#tagAdd').click(); } });

/* --- добавить игру --- */
function openAdd() { $('#addQ').value = ''; $('#addRes').innerHTML = ''; $('#addDlg').showModal(); $('#addQ').focus(); }
async function addGo() {
  const v = $('#addQ').value.trim(), hide = $('#addHide').checked, res = $('#addRes'); if (!v) return;
  const m = v.match(/\/app\/(\d+)(?:\/([^/?#\s]+))?/i) || v.match(/^(\d{1,10})$/);
  if (m) {
    let name = ''; try { name = m[2] ? decodeURIComponent(m[2]).replace(/_/g, ' ').trim() : ''; } catch {}
    if (owned(+m[1]) && !confirm('Эта игра уже есть в библиотеке. Всё равно добавить?')) return;
    addWish(+m[1], name, hide); $('#addQ').value = ''; res.textContent = '✓ добавлено' + (name ? ': ' + name : ''); return;
  }
  const call = channel();
  if (!call) { res.innerHTML = 'Поиск по названию работает, когда есть связь со Steam (кнопка «⇄ Steam»). Без неё вставь ссылку на игру из магазина: на странице игры скопируй адрес.'; return; }
  res.textContent = 'ищу…';
  try {
    const r = await call('search', { term: v, cc: state.wish.cc || 'RU' });
    const items = (r.items || []).filter(x => x.type === 'app' || !x.type);
    if (!items.length) { res.textContent = 'Ничего не нашлось. Попробуй ссылку на игру.'; return; }
    res.innerHTML = items.slice(0, 10).map(x => `<button type="button" class="sr" data-id="${x.id}" data-n="${esc(x.name)}"><img src="${esc(x.tiny_image || '')}" alt=""><span>${esc(x.name)}</span>
      <small>${x.price ? money(x.price.final, state.wish.cc || 'RU') : ''}${state.wish.items[x.id] ? ' · уже в вишлисте' : ''}</small></button>`).join('');
  } catch (e) { res.textContent = '⚠ ' + e.message; }
}
$('#addGo').onclick = addGo;
$('#addQ').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addGo(); } });
$('#addRes').addEventListener('click', e => {
  const b = e.target.closest('.sr'); if (!b) return;
  addWish(+b.dataset.id, b.dataset.n, $('#addHide').checked); b.disabled = true; b.querySelector('small').textContent = '✓ добавлено';
});

/* --- связь со Steam --- */
const STORE = 'https://store.steampowered.com';
const bridge = { win: null, sid: null, app: 0, pend: new Map(), n: 0 };
(function () {
  const q = new URLSearchParams(location.search);
  if (q.has('bridge') && window.opener) { bridge.win = window.opener; bridge.app = +q.get('bridge') || 0; }
})();
window.addEventListener('message', e => {
  if (e.origin !== STORE || !bridge.win || e.source !== bridge.win) return;
  const d = e.data, p = d && bridge.pend.get(d.id); if (!p) return;
  bridge.pend.delete(d.id); if (d.sid) bridge.sid = d.sid; bridge.v = d.v || 1;
  if (d.err) p.no(new Error(d.err)); else p.ok(d.r || {});
});
function viaBridge(m, p, post) {
  return new Promise((ok, no) => {
    if (!bridge.win || bridge.win.closed) return no(new Error('вкладка магазина Steam закрыта — нажми закладку «⇄ Steam Lists» ещё раз'));
    const id = ++bridge.n; bridge.pend.set(id, { ok, no });
    bridge.win.postMessage({ id, m, p, post: !!post }, STORE);
    setTimeout(() => { if (bridge.pend.delete(id)) no(new Error('Steam не ответил. Вкладка магазина открыта? Нажми закладку ещё раз.')); }, 45000);
  });
}
/* --- protobuf: с конца 2026 вишлист Steam доступен только через /um/ магазина (по cookie входа, без токена),
   а этот адрес понимает лишь двоичный protobuf. Схемы — из кода магазина (CWishlist_*). Типы: u=uint32/int32/enum, b=bool,
   s=string, f=fixed64 (steamid), l=uint64 (id категорий, строкой), [t]=repeated, {…}=вложенное сообщение */
const PB = (() => {
  const CTX = { language: [1, 's'], country_code: [3, 's'] };
  const CAT = { categoryid: [1, 'l'], name: [2, 's'], item_count: [3, 'u'] };
  const S = {
    'Wishlist/GetWishlistCategories': [{}, { categories: [1, [CAT]] }],
    'Wishlist/GetWishlistSortedFiltered': [{ steamid: [1, 'f'], context: [2, CTX], start_index: [6, 'u'], page_size: [7, 'u'] },
      { items: [1, [{ appid: [1, 'u'], priority: [2, 'u'], date_added: [3, 'u'], category_ids: [5, ['l']] }]] }],
    'Wishlist/SetWishlistItemCategoryBulk': [{ appids: [1, ['u']], categoryid: [2, 'l'], category_name: [3, 's'], remove: [4, 'b'] },
      { category: [1, CAT], appids_updated: [2, ['u']], appids_failed: [3, ['u']] }],
    'Wishlist/RenameWishlistCategory': [{ categoryid: [1, 'l'], name: [2, 's'] }, CAT],
  };
  const vint = (o, n) => { n = BigInt.asUintN(64, BigInt(n)); do { let b = Number(n & 127n); n >>= 7n; o.push(n ? b | 128 : b); } while (n); };
  const enc = (sch, v, o = []) => {
    for (const [k, [no, t]] of Object.entries(sch)) {
      const x = v[k]; if (x == null || x === '' || x === false) continue;
      if (Array.isArray(t)) {
        if (typeof t[0] === 'object') { for (const e of x) { const b = enc(t[0], e); vint(o, no * 8 + 2); vint(o, b.length); o.push(...b); } }
        else { const b = []; for (const e of x) vint(b, e); vint(o, no * 8 + 2); vint(o, b.length); o.push(...b); }   // packed
      } else if (typeof t === 'object') { const b = enc(t, x); vint(o, no * 8 + 2); vint(o, b.length); o.push(...b); }
      else if (t === 's') { const b = new TextEncoder().encode(String(x)); vint(o, no * 8 + 2); vint(o, b.length); o.push(...b); }
      else if (t === 'f') { vint(o, no * 8 + 1); let n = BigInt(x); for (let i = 0; i < 8; i++) { o.push(Number(n & 255n)); n >>= 8n; } }
      else { vint(o, no * 8); vint(o, t === 'b' ? 1 : x); }
    }
    return o;
  };
  const dec = (sch, u, a = 0, z = u.length) => {
    const by = {}, out = {};
    for (const [k, [no, t]] of Object.entries(sch)) { by[no] = [k, t]; if (Array.isArray(t)) out[k] = []; }
    const rv = () => { let n = 0n, s = 0n, b; do { b = u[a++]; n |= BigInt(b & 127) << s; s += 7n; } while (b & 128); return n; };
    const prim = (t, n) => t === 'l' ? n.toString() : t === 'b' ? n !== 0n : Number(n);
    while (a < z) {
      const key = Number(rv()), no = key >> 3, wt = key & 7, f = by[no];
      if (wt === 0) { const n = rv(); if (f) { const t = Array.isArray(f[1]) ? f[1][0] : f[1]; Array.isArray(f[1]) ? out[f[0]].push(prim(t, n)) : out[f[0]] = prim(t, n); } }
      else if (wt === 1) { let n = 0n; for (let i = 7; i >= 0; i--) n = (n << 8n) | BigInt(u[a + i]); a += 8; if (f) out[f[0]] = n.toString(); }
      else if (wt === 5) a += 4;
      else if (wt === 2) {
        const len = Number(rv()), e = a + len;
        if (f) {
          const rep = Array.isArray(f[1]), t = rep ? f[1][0] : f[1];
          if (typeof t === 'object') { const m = dec(t, u, a, e); rep ? out[f[0]].push(m) : out[f[0]] = m; }
          else if (t === 's') out[f[0]] = new TextDecoder().decode(u.subarray(a, e));
          else { const s = a; while (a < e) out[f[0]].push(prim(t, rv())); a = s; }   // packed
        }
        a = e;
      } else throw new Error('protobuf: неизвестный тип ' + wt);
    }
    return out;
  };
  const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s || ''), c => c.charCodeAt(0));
  const E = (sch, v) => b64(Uint8Array.from(enc(sch, v))), D = (sch, s) => dec(sch, unb64(s));
  return { S, E, D, enc: (m, v) => E(S[m][0], v), dec: (m, s) => D(S[m][1], s) };
})();
// вызов метода вишлиста через закладку: /um/<Сервис>/<Метод>/ на магазине, с cookie входа
async function viaUm(m, p, post) {
  const path = m.replace(/^I(\w+)Service\//, '$1/');
  if (!PB.S[path]) throw new Error('нет схемы для ' + m);
  let r;
  try { r = await viaBridge('um', { path, b64: PB.enc(path, p), post: !!post }); }
  catch (e) { if (/не разрешён: um/.test(e.message)) throw new Error('закладка «⇄ Steam Lists» старая — удали её и перетащи на панель заново из ⚙'); throw e; }
  if (r.status === 401 || r.status === 403) throw new Error('Steam не пустил (' + r.status + '): в этом браузере ты не вошёл в магазин Steam. Нажми «Войти» на store.steampowered.com и повтори');
  if (r.status !== 200 || (r.eresult && r.eresult !== '1')) throw new Error(`Steam ответил ${r.status}${r.eresult ? ', код ' + r.eresult : ''} ${r.msg || ''} (${path})`);
  return PB.dec(path, r.b64);
}
const viaWorker = (m, p) => wk('/steam', { m, input_json: JSON.stringify(p) });
const bridgeOn = () => !!bridge.win && !bridge.win.closed;
const channel = () => bridgeOn() ? viaBridge : cfg.worker && cfg.access ? viaWorker : null;
const DR = { include_basic_info: true, include_assets: true, include_release: true, include_tag_count: 20, include_reviews: true };
const ctx = cc => ({ language: 'russian', country_code: cc, steam_realm: 1 });
function storeToPrice(si, cc) {
  const b = si.best_purchase_option, a = si.assets, rl = si.release || {}, rs = si.reviews?.summary_filtered;
  return { n: si.name, cc, free: !!si.is_free, soon: !!rl.is_coming_soon,
    p: b ? +b.final_price_in_cents : null, o: b ? +(b.original_price_in_cents || b.final_price_in_cents) : null, d: b?.discount_pct || 0,
    f: b?.formatted_final_price || '', fo: b?.formatted_original_price || '', e: b?.active_discounts?.[0]?.discount_end_date || 0,
    rel: rl.steam_release_date || rl.original_release_date || 0, cs: rl.custom_release_date_message || '',
    tags: (si.tags || []).map(t => t.tagid), rv: rs ? [rs.percent_positive, rs.review_count, rs.review_score_label || ''] : null,
    img: a?.asset_url_format && a.small_capsule ? 'https://shared.akamai.steamstatic.com/store_item_assets/' + a.asset_url_format.replace('${FILENAME}', a.small_capsule) : '' };
}
// цены пачками по 50; что не продаётся в основном регионе — спрашиваем в запасном
async function fetchItems(call, ids) {
  const W = state.wish, cc = W.cc || 'RU', cc2 = W.cc2, out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50), retry = [];
    status(`Steam: цены ${Math.min(i + 50, ids.length)}/${ids.length}…`);
    const r = await call('IStoreBrowseService/GetItems', { ids: chunk.map(appid => ({ appid })), context: ctx(cc), data_request: DR });
    for (const si of r.store_items || []) {
      const id = si.appid || si.id;
      if (si.success === 1) out[id] = storeToPrice(si, cc);
      else if (si.unvailable_for_country_restriction && cc2 && cc2 !== cc) retry.push(id);
      else out[id] = { n: si.name, na: si.unvailable_for_country_restriction ? 'region' : 'gone' };
    }
    if (retry.length) {
      const r2 = await call('IStoreBrowseService/GetItems', { ids: retry.map(appid => ({ appid })), context: ctx(cc2), data_request: DR });
      for (const si of r2.store_items || []) { const id = si.appid || si.id; out[id] = si.success === 1 ? storeToPrice(si, cc2) : { n: si.name, na: 'region' }; }
    }
  }
  return out;
}
async function mergePrices(out, call) {
  const P = state.prices || { version: 1 };
  P.items ||= {}; P.hist ||= {}; P.tagNames ||= {};
  const now = Math.floor(Date.now() / 1000);
  for (const [k, n] of Object.entries(out)) {
    const o = P.items[k] || {};
    const v = n.na ? { ...o, n: n.n || o.n, na: n.na } : { ...n, n: n.n || o.n };
    P.items[k] = v;
    if (!v.na && v.p != null) {   // история цен: пишем только изменения
      const h = P.hist[k] || (P.hist[k] = []), l = h[h.length - 1];
      if (!l || l[1] !== v.p || l[2] !== v.d || l[3] !== v.cc) h.push([now, v.p, v.d, v.cc]);
      if (h.length > 300) h.splice(0, h.length - 300);
    }
  }
  if (call && Object.values(P.items).some(v => (v.tags || []).some(t => !P.tagNames[t])))
    try { const r = await call('IStoreService/GetTagList', { language: 'russian' }); for (const t of r.tags || []) P.tagNames[t.tagid] = t.name; } catch {}
  P.updated = new Date().toISOString();
  state.prices = P; LS.set('prices', P);
  if (cfg.repo && cfg.token) await store('prices.json', P, 'Цены вишлиста').catch(e => status('⚠ ' + e.message));
}
async function refreshWishPrices(call) {
  const ids = wishIds(); if (!ids.length) return;
  await mergePrices(await fetchItems(call, ids), call);
  render(); status(`✓ цены обновлены (${ids.length})`);
}

// слияние со Steam «в три стороны»: что поменялось с прошлой синхронизации здесь — уходит в Steam, что в Steam — приходит сюда
const SETCAT = 'IWishlistService/SetWishlistItemCategoryBulk';
function mergeSteam(cats, items) {
  const W = state.wish, base = W.steam || { apps: [], cats: {}, map: {} }, baseApps = new Set(base.apps), ign = W.ignoreCats;
  const sApps = new Set(items.map(i => i.appid)), sMap = {}, sCats = {}, ops = [];
  for (const i of items) sMap[i.appid] = [].concat(i.category_ids || []).map(String);
  for (const c of cats) sCats[String(c.categoryid)] = c.name;
  for (const k of Object.keys(ign)) if (!(k in sCats)) delete ign[k];
  // 1) категории Steam ↔ свои теги
  for (const [cid, name] of Object.entries(sCats)) {
    if (ign[cid]) continue;
    let t = state.utags.find(x => x.cat === cid);
    if (!t) {
      if (state.utags.some(x => x.local && norm(x.name) === norm(name))) { ign[cid] = 1; continue; }   // одноимённый тег «не в Steam»
      t = state.utags.find(x => !x.cat && !x.hide && norm(x.name) === norm(name));
      if (t) t.cat = cid; else state.utags.push(t = { id: uid(), name, cat: cid });
    } else if (t.name !== name) {
      if (base.cats[cid] === name) ops.push({ m: 'IWishlistService/RenameWishlistCategory', p: { categoryid: cid, name: t.name }, ren: [cid, t.name] });   // переименовал здесь
      else t.name = name;                                                                                                                              // переименовал в Steam
    }
  }
  for (const t of state.utags) if (t.cat && !(t.cat in sCats)) {   // категории в Steam больше нет: тег оставляем, игры Steam из него убираем
    for (const a of sApps) if ((base.map[a] || []).includes(t.cat)) setTag(a, t.id, false);
    delete t.cat;
  }
  // 2) какие игры в каких категориях (скрытые 🔒 не трогаем — они уедут из вишлиста Steam)
  const add = {}, rem = {};
  for (const t of state.utags.filter(x => x.cat && !ign[x.cat])) for (const a of sApps) {
    if (isHidden(a)) continue;
    const inApp = hasTag(a, t.id), inSteam = sMap[a].includes(t.cat);
    if (inApp === inSteam) continue;
    const known = baseApps.has(a), inBase = known && (base.map[a] || []).includes(t.cat);
    if (known && inApp === inBase) setTag(a, t.id, inSteam);   // поменялось в Steam
    else if (!known && !inApp) setTag(a, t.id, true);           // игра новая в вишлисте Steam — объединяем
    else { const o = inApp ? add : rem; (o[t.cat] ||= []).push(a); }   // поменялось здесь
  }
  for (const [cid, a] of Object.entries(add)) ops.push({ m: SETCAT, p: { appids: a, categoryid: cid }, cat: cid, apps: a, on: true });
  for (const [cid, a] of Object.entries(rem)) ops.push({ m: SETCAT, p: { appids: a, categoryid: cid, remove: true }, cat: cid, apps: a, on: false });
  // свои теги без категории → создать категорию в Steam, если ими помечены игры из вишлиста Steam
  for (const t of state.utags) if (!t.cat && !t.hide && !t.local) {
    const a = [...sApps].filter(x => !isHidden(x) && hasTag(x, t.id));
    if (a.length) ops.push({ m: SETCAT, p: { appids: a, category_name: t.name }, tag: t, apps: a, on: true });
  }
  // 3) состав вишлиста
  let added = 0, removed = 0;
  for (const i of items) { const k = i.appid; if (!W.items[k] && !W.gone[k] && !owned(k)) { W.items[k] = { t: (i.date_added || 0) * 1000 || Date.now() }; added++; } }
  for (const a of baseApps) if (!sApps.has(a) && W.items[a] && !isHidden(a)) { delete W.items[a]; removed++; }   // убрал в Steam или купил
  for (const k of Object.keys(W.gone)) if (!sApps.has(+k)) delete W.gone[k];
  return { ops, added, removed, sApps, sMap, sCats };
}
let wsyncing = false;
async function syncSteam() {
  if (!bridgeOn()) return bridgeHelp();
  if (wsyncing) return; wsyncing = true;
  const btns = document.querySelectorAll('[data-h=sync],[data-e=wsync]'); btns.forEach(b => b.classList.add('busy'));
  try {
    const W = state.wish, cc = W.cc || 'RU';
    status('Steam: категории…');
    const cats = (await viaUm('IWishlistService/GetWishlistCategories', {})).categories || [];
    const steamid = bridge.sid || LS.get('library', null)?.steamid;
    if (!steamid) throw new Error('не вижу аккаунт — войди в магазин Steam и нажми закладку ещё раз');
    const items = [];
    for (let start = 0; ; start += 100) {
      const r = await viaUm('IWishlistService/GetWishlistSortedFiltered', { steamid, context: ctx(cc), start_index: start, page_size: 100 });
      const got = r.items || []; items.push(...got); status(`Steam: вишлист ${items.length}…`);
      if (got.length < 100 || start > 20000) break;
    }
    const res = mergeSteam(cats, items);
    let n = 0;
    for (const op of res.ops) {
      status(`Steam: отправляю теги ${++n}/${res.ops.length}…`);
      const r = await viaUm(op.m, op.p, true);
      if (op.tag) { const c = r.category; if (c?.categoryid != null) { op.tag.cat = String(c.categoryid); res.sCats[op.tag.cat] = c.name || op.tag.name; op.cat = op.tag.cat; } }
      if (op.ren) res.sCats[op.ren[0]] = op.ren[1];
      if (op.cat) for (const a of op.apps) { const s = new Set(res.sMap[a]); op.on ? s.add(op.cat) : s.delete(op.cat); res.sMap[a] = [...s]; }
    }
    W.steam = { at: new Date().toISOString(), apps: [...res.sApps], cats: res.sCats, map: res.sMap };
    changed(); render();
    // цены: для игр из вишлиста Steam они пришли вместе с ним, остальные — отдельным запросом
    const got = {};
    for (const i of items) { const si = i.store_item; if (si && si.visible !== false && (si.success == null || si.success === 1) && si.name) got[i.appid] = storeToPrice(si, cc); }
    Object.assign(got, await fetchItems(viaBridge, wishIds().filter(id => !got[id])));
    await mergePrices(got, viaBridge);
    render();
    let acqMsg = '';
    if (needAcq()) try { acqMsg = await syncAcquired(); } catch (e) { acqMsg = ' · ⚠ даты покупки: ' + e.message; }
    const out = steamOutIds().length;
    status(`✓ Steam: в вишлисте ${items.length}` + (res.added ? `, новых ${res.added}` : '') + (res.removed ? `, убрано ${res.removed}` : '') + (res.ops.length ? `, изменений категорий ${res.ops.length}` : '') + (out ? ` · 🧹 убрать из Steam: ${out}` : '') + acqMsg);
  } catch (e) { status('⚠ ' + e.message); const msg = 'Синхронизация со Steam прервана: ' + e.message; let cp = false; try { await navigator.clipboard.writeText(msg); cp = true; } catch {} alert(msg + (cp ? '\n\n(текст уже скопирован — можно вставить Ctrl+V)' : '')); }
  finally { wsyncing = false; btns.forEach(b => b.classList.remove('busy')); }
}
/* --- когда игра добавлена в библиотеку: страница «Лицензии и активации ключей» аккаунта (дата + название пакета),
   список своих пакетов (dynamicstore/userdata) и состав пакетов (IStoreBrowseService) → acquired.json --- */
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseLicDate(s) {
  let m = s.match(/(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})/);
  if (m && m[2].toLowerCase() in MON) return Date.UTC(+m[3], MON[m[2].toLowerCase()], +m[1]) / 1000;
  m = s.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m && m[1].toLowerCase() in MON) return Date.UTC(+m[3], MON[m[1].toLowerCase()], +m[2]) / 1000;
  return 0;
}
function parseLicenses(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html'), rows = [];
  for (const tr of doc.querySelectorAll('.account_table tr')) {
    const td = tr.querySelectorAll('td'); if (td.length < 2) continue;
    const t = parseLicDate(td[0].textContent); if (!t) continue;
    const pid = +((td[1].innerHTML.match(/RemoveFreeLicense\(\s*(\d+)/) || [])[1] || 0);
    td[1].querySelectorAll('.free_license_remove_link').forEach(x => x.remove());
    rows.push({ t, n: td[1].textContent.replace(/\s+/g, ' ').trim(), pid });
  }
  return rows;
}
const libGames = () => [...state.games.values()].filter(g => !g.stub);
// раз в 12 часов или когда в библиотеке появились игры без даты
const needAcq = () => !state.acq?.updated || Date.now() - Date.parse(state.acq.updated) > 12 * 3600e3 || libGames().filter(g => !acqOf(g.appid)).length > (state.acq.miss ?? 1e9);
async function syncAcquired() {
  if ((bridge.v || 1) < 2) throw new Error('закладка «⇄ Steam Lists» старая — перетащи её на панель закладок заново (⚙)');
  status('Steam: лицензии…');
  const page = async path => { const r = await viaBridge('page', { path }); if (r.status !== 200) throw new Error(`${path}: ${r.status}`); return r.text; };
  const rows = parseLicenses(await page('/account/licenses/?l=english'));
  if (!rows.length) throw new Error('не вижу лицензий — ты вошёл в магазин Steam?');
  const owned = [].concat(JSON.parse(await page('/dynamicstore/userdata/')).rgOwnedPackages || []);
  const A = { ...(state.acq || {}) }; A.pk = { ...(A.pk || {}) };
  const need = owned.filter(p => !A.pk[p]);
  for (let i = 0; i < need.length; i += 50) {
    status(`Steam: состав пакетов ${Math.min(i + 50, need.length)}/${need.length}…`);
    const chunk = need.slice(i, i + 50);
    const r = await viaBridge('IStoreBrowseService/GetItems', { ids: chunk.map(packageid => ({ packageid })), context: { language: 'english', country_code: 'US', steam_realm: 1 }, data_request: {} });
    for (const si of r.store_items || []) A.pk[si.id] = { n: si.name || '', a: si.included_appids || [] };
    for (const p of chunk) A.pk[p] ||= { n: '', a: [] };
  }
  // пакет → игры: по номеру (бесплатные лицензии), по точному названию пакета, иначе по названию игры
  const byName = {}; for (const v of Object.values(A.pk)) if (v.n && v.a.length) (byName[norm(v.n)] ||= []).push(...v.a);
  const lib = libGames(), libIds = new Set(lib.map(g => g.appid)), libByName = {};
  for (const g of lib) libByName[norm(g.name)] = g.appid;
  const apps = {};
  for (const r of rows) {
    let list = r.pid && A.pk[r.pid]?.a?.length ? A.pk[r.pid].a : byName[norm(r.n)];
    if (!list?.length) { const id = libByName[norm(r.n)] || libByName[norm(r.n.replace(/\s*(?:[-–:(]|\b(?:retail|steam store|edition|complimentary|limited)\b).*$/i, ''))]; list = id ? [id] : []; }
    for (const a of list) if (libIds.has(a) && (!apps[a] || r.t < apps[a])) apps[a] = r.t;
  }
  A.apps = apps; A.updated = new Date().toISOString(); A.miss = lib.filter(g => !apps[g.appid]).length;
  state.acq = A; LS.set('acq', A);
  if (cfg.repo && cfg.token) await store('acquired.json', A, 'Даты добавления игр').catch(e => status('⚠ ' + e.message));
  render();
  return ` · даты покупки: ${Object.keys(apps).length} из ${lib.length}`;
}

function bridgeHelp() { $('#bridgeDlg').showModal(); }
$('#openStore').onclick = () => { window.open(STORE + '/', '_blank'); };
// приложение открыто закладкой со страницы магазина
async function bridgeStart() {
  state.view = 'wish'; state.tags.clear(); state.ntags.clear(); render();
  status('🔗 связь со Steam есть');
  const id = bridge.app;
  if (id && !state.wish.items[id] && !owned(id)) {
    let name = `игру ${id}`;
    try { const o = await fetchItems(viaBridge, [id]); if (o[id]?.n) name = `«${o[id].n}»`; } catch {}
    if (confirm(`Добавить ${name} в вишлист приложения со скрытием от Steam (🔒)?\n\nОтмена — просто синхронизировать.`)) addWish(id, '', true);
  }
  await syncSteam();
}

// код закладки: выполняется на странице магазина Steam, где ты залогинен. Открывает приложение и выполняет
// для него только разрешённые запросы к API Steam. Токен Steam приложению не передаётся.
function steamBridge(APP) {
  var ORIGIN = new URL(APP).origin;
  var API = { 'IStoreBrowseService/GetItems': 1, 'IStoreService/GetTagList': 1 };
  var UM = { 'Wishlist/GetWishlistCategories': 0, 'Wishlist/GetWishlistSortedFiltered': 0, 'Wishlist/SetWishlistItemCategoryBulk': 1, 'Wishlist/RenameWishlistCategory': 1 };
  if (location.hostname !== 'store.steampowered.com') {
    if (confirm('Steam Lists: эта кнопка работает на сайте магазина Steam. Открыть его? Там нажми её ещё раз.')) location.href = 'https://store.steampowered.com/';
    return;
  }
  var el = document.getElementById('application_config');
  var ui = {}; try { ui = JSON.parse(el.getAttribute('data-userinfo')) || {}; } catch (x) {}
  var sid = ui.steamid || (/^\d{17}$/.test(window.g_steamID) ? window.g_steamID : '');
  if (!sid && +window.g_AccountID) try { sid = String(BigInt('76561197960265728') + BigInt(window.g_AccountID)); } catch (x) {}
  var app = (location.pathname.match(/^\/app\/(\d+)/) || [])[1] || '';
  var w = window.open(APP + '?bridge=' + app, 'steamlists_bridge');
  if (!w) { alert('Steam Lists: браузер заблокировал окно. Разреши всплывающие окна для store.steampowered.com и нажми ещё раз.'); return; }
  window.__slW = w;
  if (window.__slOn === 3) return;
  window.__slOn = 3;
  var umSend = function (path, b64) {
    var h = { Accept: 'application/octet-stream' };
    if (!UM[path]) return fetch('/um/' + path + '/?input_protobuf_encoded=' + encodeURIComponent(b64), { credentials: 'same-origin', headers: h });
    h['Content-Type'] = 'application/octet-stream';
    return fetch('/um/' + path + '/', { method: 'POST', credentials: 'same-origin', headers: h, body: Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); }) });
  };
  var refresh = async function () {
    try {
      var a = await fetch('https://login.steampowered.com/jwt/ajaxrefresh', { method: 'POST', credentials: 'include', body: new URLSearchParams({ redir: location.href }) });
      if (!a.ok) return false;
      var j = await a.json(); if (!j.success || !j.login_url) return false;
      var f = new URLSearchParams(); for (var k in j) if (typeof j[k] === 'string') f.append(k, j[k]);
      return (await fetch(j.login_url, { method: 'POST', credentials: 'include', body: f })).ok;
    } catch (x) { return false; }
  };
  addEventListener('message', async function (e) {
    var q = e.data;
    if (e.origin !== ORIGIN || e.source !== window.__slW || !q || !q.id) return;
    var reply = function (o) { o.id = q.id; o.sid = sid; o.v = 3; e.source.postMessage(o, ORIGIN); };
    try {
      if (q.m === 'search') {
        var s = await fetch('/api/storesearch/?' + new URLSearchParams({ term: (q.p && q.p.term) || '', cc: (q.p && q.p.cc) || 'RU', l: 'russian' }));
        return reply({ r: await s.json() });
      }
      if (q.m === 'page') {
        var path = String((q.p && q.p.path) || '');
        if (!/^\/(account\/licenses\/|dynamicstore\/userdata\/)/.test(path)) throw new Error('страница не разрешена: ' + path);
        var pg = await fetch(path, { credentials: 'include' });
        return reply({ r: { status: pg.status, text: await pg.text() } });
      }
      if (q.m === 'um') {
        var up = String((q.p && q.p.path) || ''), b64 = String((q.p && q.p.b64) || '');
        if (!(up in UM)) throw new Error('запрос не разрешён: ' + up);
        var r = await umSend(up, b64);
        if (r.status === 401 && await refresh()) r = await umSend(up, b64);
        var u = new Uint8Array(await r.arrayBuffer()), bs = '';
        for (var i = 0; i < u.length; i += 8192) bs += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
        return reply({ r: { status: r.status, eresult: r.headers.get('x-eresult') || '', msg: r.headers.get('x-error_message') || '', b64: btoa(bs) } });
      }
      if (!(q.m in API)) throw new Error('запрос не разрешён: ' + q.m);
      var ar = await fetch('https://api.steampowered.com/' + q.m + '/v1/?' + new URLSearchParams({ input_json: JSON.stringify(q.p || {}) }));
      var er = ar.headers.get('X-eresult');
      if (!ar.ok || (er && er !== '1')) throw new Error('Steam ответил ' + ar.status + (er ? ', код ' + er : '') + ' ' + (ar.headers.get('X-error_message') || ''));
      reply({ r: (await ar.json()).response || {} });
    } catch (err) { reply({ err: String((err && err.message) || err) }); }
  });
}
const APP_URL = location.origin + location.pathname.replace(/[^/]*$/, '');
const bookmarkletUrl = () => 'javascript:' + encodeURIComponent(`(${steamBridge.toString()})(${JSON.stringify(APP_URL)})`);
for (const a of document.querySelectorAll('.bmk')) {
  a.href = bookmarkletUrl();
  a.onclick = e => { e.preventDefault(); alert('Перетащи эту кнопку мышкой на панель закладок браузера (показать панель: Ctrl+Shift+B).\nПотом нажимай её на любой странице магазина Steam, где ты залогинен.'); };
}

/* --- экспорт: страница для печати / PDF / файл .html --- */
function exportWish() {
  const ids = state.visible || []; if (!ids.length) return alert('Нечего экспортировать: список пуст.');
  const G = ids.map(id => state.wgames.get(id)), cc = state.wish.cc || 'RU', q = currentQuery();
  const day = new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
  const inCc = G.filter(g => g.p != null && g.cc === cc && !g.na);
  const sum = inCc.reduce((a, g) => a + g.p, 0), full = inCc.reduce((a, g) => a + (g.o ?? g.p), 0);
  const rows = G.map((g, i) => {
    const my = tagsOf(g.appid).map(utag).filter(Boolean).map(t => `<span class="my">${t.hide ? '🔒 ' : ''}${esc(t.name)}</span>`).join('');
    const st = g.tags.slice(0, 6).map(t => `<span>${esc(t)}</span>`).join('');
    return `<tr><td class="n">${i + 1}</td><td class="im"><img src="${CDN}/${g.appid}/capsule_184x69.jpg" data-alt="${esc(g.img)}" onerror="fb(this)" alt=""></td>
      <td><a href="${storeUrl(g.appid)}">${esc(g.name)}</a><div class="m">${esc(wishMeta(g))}</div>${my || st ? `<div class="tg">${my}${st}</div>` : ''}</td><td class="pr">${priceHtml(g)}</td></tr>`;
  }).join('\n');
  const fname = `wishlist-${new Date().toISOString().slice(0, 10)}.html`;
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Вишлист — ${esc(day)}</title><style>
@page{size:A4;margin:12mm}
body{font:13px/1.4 system-ui,Segoe UI,Roboto,sans-serif;color:#1b2838;margin:0 auto;max-width:960px;padding:16px;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.bar{position:sticky;top:0;background:#eef3f8;padding:10px;border-radius:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:14px}
.bar button{font:inherit;padding:7px 14px;border-radius:6px;border:1px solid #9ab;background:#fff;cursor:pointer}.bar button:first-child{background:#1a5d93;color:#fff;border-color:#1a5d93}
.bar span{color:#567;font-size:12px}
h1{margin:0 0 2px;font-size:22px}.sub{color:#567;margin:0 0 12px}.sub s{color:#89a}
table{width:100%;border-collapse:collapse}tr{break-inside:avoid;page-break-inside:avoid}
td{border-top:1px solid #dde5ec;padding:6px;vertical-align:middle}
td.n{color:#89a;width:22px;text-align:right;font-size:11px}
td.im{width:124px}td.im img{width:120px;height:45px;object-fit:cover;border-radius:4px;display:block;background:#e8eef3}
a{color:#1a5d93;text-decoration:none;font-weight:600;font-size:14px}
.m{color:#567;font-size:11px;margin-top:2px}
.tg{margin-top:3px}.tg span{display:inline-block;font-size:10px;background:#eef3f8;color:#456;border-radius:8px;padding:0 6px;margin:1px 3px 0 0}.tg .my{background:#e3efd9;color:#3d5a2a}
td.pr{text-align:right;white-space:nowrap;width:140px}
.dc{display:inline-block;background:#4c6b22;color:#d2efa9;font-weight:700;padding:1px 5px;border-radius:3px;margin-right:6px}
.pp s{color:#89a;font-size:11px;margin-right:4px}.pp b{font-size:14px}.na{color:#89a}.pf{color:#4c6b22}
small{display:block;color:#678;font-size:10px;margin-top:2px}
@media print{.bar{display:none}body{padding:0;max-width:none}}
@media (max-width:600px){td.im{width:68px}td.im img{width:64px;height:24px}td.pr{width:auto}}
</style><script>function fb(im){im.onerror=null;if(im.dataset.alt)im.src=im.dataset.alt;else im.style.visibility='hidden'}</script></head><body>
<div class="bar"><button onclick="print()">⎙ Печать / PDF</button><button id="dl">⬇ Скачать .html</button><span>PDF: в окне печати выбери «Сохранить как PDF».</span></div>
<h1>${state.view === 'wishout' ? 'Убрать из вишлиста Steam' : 'Вишлист'}</h1>
<p class="sub">${ids.length} игр · ${esc(day)}${sum ? ` · всего ${money(sum, cc)}${full > sum ? ` <s>${money(full, cc)}</s>` : ''}` : ''}${q ? ` · фильтр: ${esc(q)}` : ''}</p>
<table>${rows}</table>
<script>var b=document.getElementById('dl');if(b)b.onclick=function(){var c=document.documentElement.cloneNode(true);c.querySelector('.bar').remove();var a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['<!doctype html>'+c.outerHTML],{type:'text/html'}));a.download=${JSON.stringify(fname)};a.click()}</script>
</body></html>`;
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  if (!window.open(url, '_blank')) location.href = url;
}

/* ---------- перенос настроек на другое устройство: QR со ссылкой, настройки в #фрагменте (на сервер не уходит) ---------- */
const b64u = o => enc(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => JSON.parse(dec(s.replace(/-/g, '+').replace(/_/g, '/')));
const setupLink = () => location.origin + location.pathname + '#s=' + [cfg.repo, cfg.token, (cfg.worker || '').replace(/^https:\/\//, ''), cfg.access || ''].join('~');
$('#copyLink').onclick = async () => {
  if (!cfg.repo || !cfg.token) return alert('Сначала настрой репо и токен на этом устройстве.');
  try { await navigator.clipboard.writeText(setupLink()); $('#copyHint').hidden = false; }
  catch { prompt('Скопируй ссылку (Ctrl+C):', setupLink()); }
};
$('#qrBtn').onclick = async () => {
  if (!cfg.repo || !cfg.token) return alert('Сначала настрой репо и токен на этом устройстве.');
  const box = $('#qrBox'); box.hidden = !box.hidden; if (box.hidden) { $('#qr').innerHTML = ''; return; }
  if (!window.qrcode) await new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js'; sc.integrity = 'sha384-lQXOAyZwHXE55JFyrOMB7nY2Wv+m5ZWNtJcHrd1rceRQXAYNLak8ukN5TjBTcIwz'; sc.crossOrigin = 'anonymous'; sc.onload = ok; sc.onerror = no; document.head.append(sc); }).catch(() => {});
  if (!window.qrcode) { $('#qr').textContent = 'Не загрузился генератор QR, проверь сеть.'; return; }
  // компактно, чтобы QR был крупным и легко читался: репо~токен~хост воркера~пароль
  const url = setupLink();
  const q = qrcode(0, 'L'); q.addData(url); q.make();
  $('#qr').innerHTML = q.createSvgTag({ cellSize: 8, margin: 4 });
  setTimeout(() => { box.hidden = true; $('#qr').innerHTML = ''; }, 120000);   // спрятать через 2 минуты
};
// разбор ссылки/кода с настройками: «…#s=репо~токен~воркер~пароль» (или старый #setup=)
function parseSetup(str) {
  let h = String(str || '').trim(); try { h = decodeURIComponent(h); } catch {}
  const i = h.search(/#(s|setup)=/); if (i < 0) return null; h = h.slice(i);
  const m = h.match(/^#s=([^~\s]+)~([^~\s]+)~([^~\s]*)~([^~\s]*)/), m2 = h.match(/^#setup=([\w-]+)/);
  try {
    const c = m ? { repo: m[1], token: m[2], worker: m[3] ? 'https://' + m[3] : '', access: m[4] } : m2 ? unb64u(m2[1]) : null;
    return c && c.repo && c.token ? c : null;
  } catch { return null; }
}
function applyCfg(c) {
  Object.assign(cfg, { repo: c.repo.trim(), token: c.token.trim(), worker: (c.worker || '').trim(), access: (c.access || '').trim() });
  LS.set('cfg', cfg); LS.set('helped', true);
}
(function applySetup() {
  if (!/#(s|setup)=/.test(location.href)) return;
  const c = parseSetup(location.href);
  history.replaceState(null, '', location.pathname);   // убрать токен из адресной строки и истории
  if (c) { applyCfg(c); setTimeout(() => status('✓ настройки перенесены'), 50); }
  else alert('Ссылка с настройками не распозналась. Скопируй текст из сканера и вставь в ⚙ → «Ссылка из QR».');
})();

// клик по затемнению вокруг окна — закрыть (для всех окон)
for (const dlg of document.querySelectorAll('dialog')) dlg.addEventListener('mousedown', e => {
  if (e.target !== dlg) return;
  const r = dlg.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
pull().then(() => { if (bridge.win) bridgeStart(); });
if (!cfg.repo && !LS.get('helped', false) && !bridge.win) { LS.set('helped', true); $('#help').showModal(); }

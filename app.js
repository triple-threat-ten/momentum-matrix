// app.js — DOM, rendering, events, state. Depends on logic.js + storage.js.


// ─── STATE ───────────────────────────────────────────────────────────────────

let tasks = [], inbox = [];
let activeId = null;           // task open on its page
// Home state — the mode is never persisted (spec §4.3)
let currentMode    = 'balanced';
let heroPickerId   = null;   // task whose inline duration picker is open in the #1 card
let captureOpen    = false;

let doneModalOpen = false, trophyTaskId = null;

// ── Timer state ──
let timerTaskId        = null;  // id of task currently being timed
let timerEndsAt        = null;  // absolute ms when block ends
let timerDuration      = null;  // total block ms
let timerPaused        = false;
let timerPauseLeft     = null;  // ms remaining when paused
let timerTick          = null;  // setInterval handle
let timerSelectedMins  = 25;    // last-used preset (persists across opens)
let searchActive = false, searchSelectedIdx = -1, searchResults = [];

// ─── DOM HELPERS ─────────────────────────────────────────────────────────────

const g = id => document.getElementById(id);

// In-app confirm — replaces native confirm() which some browsers suppress
function mmConfirm(message, onOk, okLabel = 'Confirm') {
  const overlay = g('confirmOverlay');
  g('confirmMessage').textContent = message;
  overlay.classList.remove('hidden');
  const ok     = g('confirmOk'); ok.textContent = okLabel;
  const cancel = g('confirmCancel');
  function close() {
    overlay.classList.add('hidden');
    ok.removeEventListener('click', handleOk);
    cancel.removeEventListener('click', handleCancel);
  }
  function handleOk()     { close(); onOk(); }
  function handleCancel() { close(); }
  ok.addEventListener('click', handleOk);
  cancel.addEventListener('click', handleCancel);
}

// O(1) task lookup — kept in sync with the tasks array at every mutation site.
let taskMap = new Map();
function rebuildTaskMap() { taskMap = new Map(tasks.map(t => [t.id, t])); }
const byId = id => taskMap.get(id);

// Single choke point for all task mutations.
// Guarantees taskMap and localStorage stay in sync after every change.
function commitTask(fn) { fn(); rebuildTaskMap(); save(); }

function openModal(id)  { g(id).classList.remove('hidden'); }
function closeModal(id) { g(id).classList.add('hidden'); }

// Attach a capture-phase Escape listener to an overlay element.
// Fires before the global keydown handler — stops propagation so only the
// topmost visible layer responds. Attach once at boot; guard on hidden state.
function onEscapeCapture(overlayId, closeFn) {
  g(overlayId).addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (g(overlayId).classList.contains('hidden')) return;
    e.stopPropagation();
    closeFn();
  }, true);
}
// ─── TASK CRUD ───────────────────────────────────────────────────────────────

// New tasks start their urgency clock now — also when triaged from an older inbox item (§5.4)
function makeTask(id, name, i, u, s, note, createdAt) {
  const sc = calcScore(i, u, s), now = Date.now();
  return { id, name, i, u, s, sc, tier:getTier(sc), done:false, bricks:[], planned:[], createdAt, urgencySetAt:now,
           urgencyLog:[{ ts:now, from:null, to:u, i, s, bricks:0, via:'new' }], doneAt:null, views:[], edits:[], note };
}

function markDone(id) {
  if (timerTaskId === id) timerStopSilent();
  const t = byId(id);
  commitTask(() => { t.done = true; t.doneAt = Date.now(); });
}
function undoDone(id) {
  const back = byId(id); if (!back || !back.done) return;
  commitTask(() => { back.done = false; back.doneAt = null; });
  renderMoving();
}

// Every "done" comes through here. A task with bricks or steps shows its Blueprint first (F-019);
// the others finish at once. from: 'list' (short message) or 'panel' (finished screen).
function finishTask(id, from = 'list') {
  const t = byId(id); if (!t || t.done) return;
  if (hasBlueprint(t)) return openReview(id);
  if (from === 'panel') { markDone(id); render(); return openFinish(id); }
  toggleDone(id);
}

function toggleDone(id) {
  const t = byId(id); if (!t) return;
  if (t.done) return undoDone(id);
  // The finished task shows its tick and leaves; only then does the list close the gap (F-020)
  const els = document.querySelectorAll(`#home [data-task-id="${id}"], #allScreen [data-task-id="${id}"]`);
  markDone(id);
  showUndoToast(TICKED(t.name), () => undoDone(id));
  if (!els.length || CALM_MQ.matches) return render();
  els.forEach(el => el.classList.add('is-leaving'));
  setTimeout(renderMoving, 620);
}

// Re-render, then let every task slide from its old place to the new one, slowly enough to be followed.
const CALM_MQ = window.matchMedia('(prefers-reduced-motion: reduce)');
const MOVE_MS = 700;
function renderMoving() {
  const items = () => [...document.querySelectorAll('#home [data-task-id], #allScreen [data-task-id]')].filter(el => el.offsetParent);
  const key = el => (el.closest('#allScreen') ? 'all ' : 'home ') + el.dataset.taskId;
  const before = new Map(items().map(el => [key(el), { top: el.getBoundingClientRect().top, lead: el.classList.contains('lead') }]));
  render();
  if (CALM_MQ.matches) return;
  items().forEach(el => {
    const was = before.get(key(el)), is = el.getBoundingClientRect(), lead = el.classList.contains('lead');
    const appears = !was || was.lead !== lead;   // new in the five, or changed place with number 1
    const dy = was ? was.top - is.top : 0;
    if (!appears && Math.abs(dy) < 1) return;
    el.animate(appears
      ? [{ opacity:0, transform:'translateY(28px)' }, { opacity:1, transform:'none' }]
      : [{ transform:`translateY(${dy}px)` }, { transform:'none' }],
      { duration:MOVE_MS, easing:'cubic-bezier(.3,.7,.2,1)' });
  });
}

function renderInbox() { renderTidy(); }   // called by sync.js and storage.js

// ─── FULL-SCREEN PAGES ───────────────────────────────────────────────────────
// Only the page on top can be used: everything behind it is out of reach of the keyboard and screen readers.

const LAYERS = ['home', 'allScreen', 'taskScreen', 'driftBoxOverlay', 'captureRow', 'rateScreen', 'landScreen', 'reviewScreen', 'finishScreen'];
const isOpen = id => !g(id).classList.contains('hidden');
function syncLayers() {
  const top = LAYERS.reduce((best, id, k) => k && id !== 'driftBoxOverlay' && isOpen(id) ? k : best, 0);
  LAYERS.forEach((id, k) => { g(id).inert = k < top; });
  if (isOpen('welcome')) g('home').inert = true;
  document.body.classList.toggle('has-page', isOpen('taskScreen'));
  g('btnClockOpen').disabled = LAYERS.slice(3).some(isOpen);   // something is being typed, rated or reviewed on top
}
function showPage(id) { g(id).classList.remove('hidden'); g(id).scrollTop = 0; syncLayers(); }
function hidePage(id) { g(id).classList.add('hidden'); syncLayers(); }
// Sign-out, import, reset: back to the list
function closePages() { closeCapture(); closeLand(); closeRate(); closeReview(); closeTask(); }

// Largest size at which `text` fits a box, so long names shrink instead of breaking the screen.
// `probe` is a hidden copy without animation: measuring the real one would catch it halfway.
function fitSize(probe, { width, height, max, min }) {
  probe.style.width = width + 'px'; probe.style.overflowWrap = 'normal';
  const fits = px => { probe.style.fontSize = px + 'px'; return probe.scrollWidth <= width + 1 && probe.offsetHeight <= height; };
  if (fits(max)) return max;
  let lo = min, hi = max;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(mid)) lo = mid; else hi = mid; }
  return lo;
}

// A task's name with its pencil, and the field that replaces it. Enter or leaving saves, Esc cancels, an empty name keeps the old one.
function nameHtml(name) {
  const cut = name.lastIndexOf(' ') + 1;   // the pencil stays with the last word
  return `${esc(name.slice(0, cut))}<span class="${name.length - cut < 20 ? 'last' : ''}">${esc(name.slice(cut))}<svg class="pencil" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l1-4L14 3l3 3L7 16z"/></svg></span>`;
}
const nameButton = (name, action) => `<button data-action="${action}" aria-label="${TASK_RENAME}: ${esc(name)}">${nameHtml(name)}</button>`;
function editName(box, name, onEnd) {
  box.innerHTML = `<textarea id="nameInput" rows="1" aria-label="${TASK_NAME}" spellcheck="false" enterkeyhint="done">${esc(name)}</textarea>`;
  const el = g('nameInput');
  const grow = () => { el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; };
  let over = false;
  const end = keep => {
    if (over) return; over = true;
    const typed = el.value.replace(/\s+/g, ' ').trim(), hadFocus = typingIn('nameInput');
    el.id = '';                      // the field is no longer the one being typed in
    onEnd(keep && typed ? typed : name);
    if (hadFocus) box.querySelector('button')?.focus({ preventScroll: true });
  };
  el.addEventListener('input', grow);
  el.addEventListener('blur', () => end(true));
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter')  { e.preventDefault(); end(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(false); }
  });
  el.focus(); el.setSelectionRange(el.value.length, el.value.length); grow();
}

// ─── THE THREE QUESTIONS ─────────────────────────────────────────────────────
// Same control on the rating screen and on the task page: real radio buttons (Tab and arrow keys work),
// tapped or slid across. Nothing chosen = the four levels wait in white boxes.

const AXES = ['i', 'u', 's'];
function buildAxes(boxId, onPick) {
  const box = g(boxId);
  box.innerHTML = AXES.map(k => `<div class="ax ax-${k}" data-axis="${k}" role="radiogroup" aria-labelledby="${boxId}-${k}">
    <div class="ax-head"><span class="ax-q" id="${boxId}-${k}">${RATE_Q[k]}</span><span class="ax-line" aria-live="polite"></span></div>
    <div class="ax-track">${[1, 2, 3, 4].map(v =>
      `<label class="ax-stop"><input type="radio" name="${boxId}-${k}" value="${v}"><span>${RATE_WORDS[k][v]}</span></label>`).join('')}</div>
  </div>`).join('');
  // A click also comes from the arrow keys, and from pressing the current level again ("still true")
  box.addEventListener('click', e => { if (e.target.matches('input')) onPick(e.target.closest('.ax').dataset.axis, +e.target.value); });
  let from = 0, at = 0;
  const level = e => {
    const track = e.target.closest?.('.ax-track'); if (!track) return 0;
    const r = track.getBoundingClientRect();
    return Math.max(1, Math.min(4, Math.ceil((e.clientX - r.left) / r.width * 4)));
  };
  box.addEventListener('pointerdown', e => { from = at = level(e); });
  box.addEventListener('pointermove', e => {
    if (!e.buttons || !from) return;
    const v = level(e); if (!v || v === at) return;   // still on the same level
    at = v;
    e.target.closest('.ax-track').querySelector(`input[value="${v}"]`).click();
  });
  box.addEventListener('pointerup', () => { from = 0; }); box.addEventListener('pointercancel', () => { from = 0; });
}
function paintAxes(boxId, values) {
  g(boxId).querySelectorAll('.ax').forEach(ax => {
    const k = ax.dataset.axis, v = values[k] || 0;
    ax.classList.toggle('is-open', !v);
    ax.querySelectorAll('input').forEach(inp => { inp.checked = +inp.value === v; });
    const line = ax.querySelector('.ax-line'), text = v ? LEVEL_MEANS[k][v] : '';
    if (line.textContent !== text) line.textContent = text;
  });
}
function paintScore(prefix, sc) {
  g(prefix + 'Bar').style.width = (sc ?? 0) + '%';
  g(prefix + 'Score').textContent = sc ?? '';
}

// ─── RATING A NEW TASK (spec §4.2) ───────────────────────────────────────────

let rate = null;   // { name, note, itemId, capturedAt, queue, total, i, u, s, step }   0 = not answered; step: first rating ever, one question per screen
const RATED_KEY = 'mm_rated_once';   // per device
const ratedBefore = () => !!localStorage.getItem(RATED_KEY) || tasks.length > 0;
const rateLeft    = () => AXES.filter(k => !rate[k]).length;
const rateDraft   = () => ({ id: 'new', i: rate.i, u: rate.u, s: rate.s, sc: calcScore(rate.i, rate.u, rate.s), name: rate.name });

function openRate(item, queue = [], total = 1) {
  rate = { name: item.name, note: item.note || '', itemId: item.itemId || null, capturedAt: item.capturedAt || null,
           queue, total, i: 0, u: 0, s: 0, step: ratedBefore() ? null : 0 };
  showRateName();
  g('rateMore').classList.toggle('hidden', !rate.itemId);
  g('btnRateSkip').classList.toggle('hidden', total < 2);
  g('rateScreen').classList.add('is-still');   // no animation while the screen opens
  showPage('rateScreen');
  renderRate();
  focusAxis();
  requestAnimationFrame(() => requestAnimationFrame(() => g('rateScreen').classList.remove('is-still')));
}
function showRateName() {
  g('rateName').innerHTML = nameButton(rate.name, 'rate-rename');
  g('rateGhost').innerHTML = nameHtml(rate.name);
}
function renameRate() {
  g('rateHero').classList.add('is-naming');
  editName(g('rateName'), rate.name, name => {
    g('rateHero').classList.remove('is-naming');
    if (!rate) return;
    rate.name = name;
    if (!rate.itemId) quickInput.value = name;            // going back finds the corrected words
    else { const x = inbox.find(i => i.id === rate.itemId); if (x && x.name !== name) { x.name = name; save(); } }
    showRateName(); renderRate();
  });
}
function closeRate() {
  if (!rate) return;
  rate = null;
  hidePage('rateScreen');
}
// Keyboard: start on the first question without an answer
function focusAxis() {
  if (!DESK_MQ.matches) return g('btnRateBack').focus({ preventScroll: true });
  const k = rate.step !== null ? AXES[rate.step] : AXES.find(a => !rate[a]) || 's';
  g('rateAxes').querySelector(`.ax-${k} input${rate[k] ? ':checked' : ''}`).focus({ preventScroll: true });
}

function ratePick(axis, v) {
  if (!rate) return;
  rate[axis] = v;
  renderRate();
}

function renderRate() {
  if (!rate) return;
  const steps = rate.step !== null, left = rateLeft(), last = !steps || rate.step === 2;
  g('rateScreen').classList.toggle('is-steps', steps);
  AXES.forEach((k, n) => g('rateAxes').querySelector('.ax-' + k).classList.toggle('is-now', !steps || n === rate.step));
  paintAxes('rateAxes', rate);
  paintScore('rate', left ? null : rateDraft().sc);
  g('ratePos').textContent = steps ? RATE_POS(rate.step + 1, 3) : rate.total > 1 ? RATE_POS(rate.total - rate.queue.length, rate.total) : '';
  const go = g('btnRateGo'), ready = steps && !last ? !!rate[AXES[rate.step]] : !left;
  go.classList.toggle('is-waiting', !ready);
  go.setAttribute('aria-disabled', !ready);
  if (!ready)                go.textContent = steps ? RATE_PICK : RATE_TO_GO[left];
  else if (!last)            go.textContent = RATE_NEXT;
  else if (rate.u === 1)     go.textContent = RATE_SOMEDAY;
  else {
    const { n, total } = rankOf(rateDraft(), tasks);
    go.innerHTML = `<span>${RATE_ADD}</span> <span class="rate-rank"><b>${RANK_N(n)}</b> ${RANK_OF(total)}</span>`;
  }
  go.classList.toggle('has-rank', ready && last && rate.u > 1);
  placeName();
}

// The name reacts: importance = size, ease = weight, urgency = place and fade (spec §4.2).
// Phone: Now at the bottom. Desktop: Now at the top. Not answered = mid-size, plain, in the middle, and no scale.
function placeName() {
  const hero = g('rateHero'), name = g('rateName'), desk = DESK_MQ.matches, H = hero.clientHeight, W = hero.clientWidth;
  if (!rate || !H) return;
  const { i, u, s } = rate, weight = [600, 900, 720, 500, 300][s];
  const edge = desk ? 66 : 47;                                     // from the line to the name
  const ghost = g('rateGhost');
  ghost.style.fontWeight = weight;
  const room = Math.max(66, H - 266);                              // phone: from Now to Someday
  const full = fitSize(ghost, desk ? { width: W - 190, height: 230, max: 88, min: 24 }
                                   : { width: W - 124, height: Math.max(56, H - edge - room - 56), max: 84, min: 16 });
  ghost.style.fontSize = full + 'px';
  const span = desk ? H - edge - Math.max(84, ghost.offsetHeight) - 34 : room;
  const off  = desk ? [span / 2, span, span * .58, span * .26, 0]
                    : [span / 2, span, Math.max(44, span * .544), Math.max(22, span * .215), 0];
  const min  = desk ? 24 : 16;
  const size = Math.round(Math.max(full * [.68, .43, .59, .8, 1][i], min + (full - min) * [.5, 0, .33, .67, 1][i]));
  Object.assign(name.style, {
    fontSize: size + 'px', fontWeight: weight, width: ghost.style.width, opacity: (desk ? [1, .3, .6, .82, 1] : [1, .46, .64, .84, 1])[u],
    transform: `translateY(${desk ? off[u] : -off[u]}px)`,
  });
  hero.classList.toggle('has-scale', !!u);
  g('rateLevels').innerHTML = [4, 3, 2, 1].map(v =>
    `<span class="${v === u ? 'is-on' : ''}" style="${desk ? 'top' : 'bottom'}:${edge - (desk ? 0 : 3) + off[v]}px">${URG_WORDS[v]}<i></i></span>`).join('');
}

function rateGo() {
  if (!rate) return;
  if (rate.step !== null && rate.step < 2) {
    if (!rate[AXES[rate.step]]) return nudgeAxis(AXES[rate.step]);
    rate.step++; renderRate(); focusAxis(); return;
  }
  if (rateLeft()) return nudgeAxis(AXES.find(k => !rate[k]));
  if (rate.total > 1) { const next = rate.queue; commitRated(); return nextRated(next, rate.total); }
  if (rate.u === 1) { const id = commitRated(); closeRate(); return openAll(id); }
  openLand();
}
// Pressed too early: point at the first question without an answer
function nudgeAxis(k) {
  const ax = g('rateAxes').querySelector('.ax-' + k);
  ax.scrollIntoView({ block: 'nearest' });
  ax.classList.remove('is-nudged'); void ax.offsetWidth; ax.classList.add('is-nudged');
  ax.querySelector('input').focus({ preventScroll: true });
}

function commitRated() {
  const now = Date.now(), id = uid();   // own id: the New item is marked deleted in the cloud (v26.2)
  commitTask(() => {
    tasks.push(makeTask(id, rate.name, rate.i, rate.u, rate.s, rate.note, rate.capturedAt || now));
    if (rate.itemId) inbox = inbox.filter(x => x.id !== rate.itemId);
  });
  localStorage.setItem(RATED_KEY, '1');
  if (!rate.itemId) quickInput.value = '';
  render();
  return id;
}

function rateBack() {
  if (!rate) return;
  if (rate.step) { rate.step--; renderRate(); focusAxis(); return; }
  const fresh = !rate.itemId;
  closeRate();
  if (fresh) openCapture();     // back to the typed words
  else g('btnTidy').focus({ preventScroll: true });
}

// ── From Tidy up: one new task after the other ("1 of 3") ──

const asItem = x => ({ name: x.name, note: x.note, itemId: x.id, capturedAt: x.capturedAt });
function openTriage() {
  if (!inbox.length) return;
  openRate(asItem(inbox[0]), inbox.slice(1).map(x => x.id), inbox.length);
}
function nextRated(queue, total) {
  const left = queue.filter(id => inbox.some(x => x.id === id));
  if (!left.length) { closeRate(); g('btnTidy').focus({ preventScroll: true }); return; }
  openRate(asItem(inbox.find(x => x.id === left[0])), left.slice(1), total);
}
function rateSkip() { if (rate) nextRated(rate.queue, rate.total); }
function rateLetGo() {
  if (!rate?.itemId) return;
  const at = inbox.findIndex(x => x.id === rate.itemId), item = inbox[at]; if (!item) return;
  inbox = inbox.filter(x => x.id !== item.id); save(); renderTidy();
  nextRated(rate.queue, rate.total);
  showUndoToast(UNDO_LET_GO(item.name), () => { inbox.splice(Math.min(at, inbox.length), 0, item); save(); renderTidy(); });
}
// After a sync, another device may have already rated or removed the one on screen: move on, so it can't be added twice.
function triageAfterMerge() {
  if (!rate?.itemId || inbox.some(x => x.id === rate.itemId)) return;
  showStorageToast(TRIAGE_HANDLED_ELSEWHERE);
  closeLand();
  nextRated(rate.queue, rate.total);
}

// ─── WHERE IT LANDS (spec §4.3) ──────────────────────────────────────────────

let landing_ = false;
function openLand() {
  landing_ = true;
  renderLand();
  showPage('landScreen');
  g('btnLandOk').focus({ preventScroll: true });
}
function renderLand() {
  if (!landing_ || !rate) return;
  const at = landing(rateDraft(), tasks, DESK_MQ.matches ? 6 : innerHeight < 620 ? 3 : 4);
  g('landTitle').textContent = LAND_TITLE(at.n, at.total);
  g('landLine').textContent  = LAND_LINE(at.index);
  g('landRows').innerHTML = at.rows.map(r =>
    `<div class="land-row${r.me ? ' is-me' : ''}"><span class="land-n">${RANK_N(r.n)}</span><span class="land-name">${esc(r.t.name)}</span></div>`).join('');
}
function closeLand() { if (!landing_) return; landing_ = false; hidePage('landScreen'); }
function landBack()  { closeLand(); if (rate) focusAxis(); }
function landOk() {
  if (!landing_ || !rate) return;
  commitRated(); closeLand(); closeRate();
  g('btnAdd').focus({ preventScroll: true });
}

// ─── TASK PAGE (spec §5) ─────────────────────────────────────────────────────
// Phone: one column. Desktop: the task on the left, what you're doing with it on the right.

let taskOpener = null;   // gets the focus back on close
let taskAsk    = false;  // the choice of time is showing in place of the buttons
let tune       = null;   // rating open: { touched, base, last }

function openTask(id, { rating = false } = {}) {
  const t = byId(id); if (!t || t.done) return;
  if (activeId && activeId !== id) closeTask();   // from the clock, while another task is open
  if (!t.views) t.views = []; t.views.push(Date.now());
  if (activeId !== id) { activeId = id; taskAsk = false; tune = null; wall = { edit: null, open: null }; g('planInput').value = ''; }
  if (!isOpen('taskScreen')) taskOpener = document.activeElement;
  hideUndoToast();
  if (rating) openTune();
  showPage('taskScreen');
  renderTask();
  (rating ? g('taskAxes').querySelector('.ax-u input:checked') : g('btnTaskBack')).focus({ preventScroll: true });
}
const openRating = id => openTask(id, { rating: true });   // Still “Soon”? badge: straight to the rating

function closeTask() {
  if (!activeId) return;
  commitNote();
  if (document.activeElement?.closest?.('#taskScreen')) document.activeElement.blur();   // a name being typed is saved
  activeId = null; taskAsk = false; tune = null; wall = { edit: null, open: null };
  hidePage('taskScreen');
  renderMain();
  if (taskOpener && document.contains(taskOpener) && !taskOpener.closest('[inert]')) taskOpener.focus({ preventScroll: true });
  taskOpener = null;
}

const typingIn = id => { const a = document.activeElement; return !!a && a.id === id; };

function renderTask() {
  if (!activeId) return;
  const t = byId(activeId);
  if (!t || t.done) return closeTask();      // finished or removed, here or on another device
  const { n, total } = rankOf(t, tasks);
  g('taskRank').textContent = isDrifted(t) ? TASK_SOMEDAY : `${RANK_N(n)} ${RANK_OF(total)}`;
  if (!typingIn('nameInput')) g('taskName').innerHTML = nameButton(t.name, 'task-rename');
  // Rating: three words, or the three questions in the same card
  const open = !!tune;
  g('taskRating').classList.toggle('is-open', open);
  g('btnTaskRate').setAttribute('aria-expanded', open);
  g('taskRateAct').textContent = open ? TASK_MY_CALL : TASK_CHANGE;
  g('taskCells').innerHTML = open ? '' : AXES.map(k =>
    `<span class="tr-cell"><i class="dot-${k}"></i><span>${RATE_Q[k]}</span><b>${RATE_WORDS[k][t[k]]}</b></span>`).join('');
  g('taskAxes').classList.toggle('hidden', !open);
  paintAxes('taskAxes', t);
  const late = !!slipLevel(t);
  g('taskAged').textContent = late ? RATED_AGO(URG_WORDS[t.u], ratedAgoPhrase(t)) : '';
  g('taskAged').classList.toggle('hidden', !late);
  paintScore('task', t.sc);
  renderTaskGo(t);

  if (!typingIn('taskNote')) { g('taskNote').value = t.note || ''; }
  const planned = t.planned || [], bricks = t.bricks || [];
  g('planCount').textContent = PLAN_COUNT(planned.length, bricks.length);
  g('planHint').textContent = planned.length ? PLAN_HINT : '';
  g('planHint').classList.toggle('hidden', !planned.length);
  const label = planned.length || bricks.length ? PLAN_MORE : PLAN_FIRST;
  g('planInput').placeholder = label; g('planInput').setAttribute('aria-label', label);
  if (!typingIn('stepInput')) g('taskWall').innerHTML = wallRows(t, 'task');
  fitTask();
}

function renderTaskGo(t) {
  const running = timerTaskId === t.id;
  g('taskGo').innerHTML = taskAsk
    ? `${timesHtml('')}<button class="lead-cancel" data-action="task-ask-cancel">${PICKER_CANCEL}</button>`
    : `<button class="task-main${running ? ' is-clock' : ''}" data-action="${running ? 'timer-stop' : 'task-start'}">${running ? SESSION_STOP_CLOCK : HERO_CTA}</button>
       <button class="task-done" data-action="task-finish">${HERO_DONE}</button>`;
  g('taskGo').classList.toggle('is-asking', taskAsk);
}
// Choice of time, until the full-screen clock of step 3. stepId: the planned step that was tapped
const timesHtml = stepId => `<p class="ask">${PICKER_LABEL}</p><div class="times" role="group" aria-label="${PICKER_LABEL}">${
  [15, 25, 50].map(m => `<button data-action="task-time" data-mins="${m}" data-id="${esc(stepId)}">${m} min</button>`).join('')}</div>`;

function taskStart(mins, stepId) {
  const id = activeId, t = byId(id); if (!t) return;
  if (stepId) {      // the step you start becomes the next one
    const p = t.planned.find(x => String(x.id) === stepId);
    if (p && t.planned[0] !== p) commitTask(() => { t.planned = [p, ...t.planned.filter(x => x !== p)]; });
  }
  closeTask(); closeAll();
  timerStart(id, mins);
}

// Long names shrink; on desktop, so that the whole block fits
function fitTask() {
  const name = g('taskName'); if (!activeId || !name.offsetParent) return;
  const desk = DESK_MQ.matches, block = document.querySelector('.task-block');
  const fits = px => {
    name.style.fontSize = px + 'px';
    return name.scrollWidth <= name.clientWidth + 1 && name.offsetHeight <= (desk ? 300 : 170) && (!desk || block.scrollHeight <= block.clientHeight + 1);
  };
  name.style.overflowWrap = 'normal';
  let lo = desk ? 24 : 20, hi = desk ? 68 : 40;
  if (fits(hi)) return;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(mid)) lo = mid; else hi = mid; }
  if (!fits(lo)) name.style.overflowWrap = 'anywhere';
}

function startRename() {
  const t = byId(activeId); if (!t) return;
  editName(g('taskName'), t.name, name => {
    const x = byId(t.id); if (x && name !== x.name) commitTask(() => { x.name = name; });
    render();
  });
}

function commitNote() {
  const t = byId(activeId), el = g('taskNote');
  if (t && el.value !== (t.note || '')) commitTask(() => { t.note = el.value; });
}

// ── Rating on the page: every choice is saved at once. The urgency clock restarts when Urgency is touched,
//    even at the same level, or with "That's my call". Leaving with Esc or the arrow doesn't restart it. ──
const tuneBase = t => ({ i: t.i, u: t.u, s: t.s, urgencySetAt: t.urgencySetAt, urgencyLog: t.urgencyLog, bricks: t.bricks });
function openTune() { const t = byId(activeId); if (t) tune = { touched: false, edited: false, base: tuneBase(t), last: t.urgencyLog }; }
function saveTune(axis, v) {
  const t = byId(activeId); if (!t || !tune) return;
  if (t.urgencyLog !== tune.last) tune.base = tuneBase(t);        // changed by another device meanwhile
  commitTask(() => {
    const now = Date.now();
    if (axis) t[axis] = v;
    if (axis === 'u' || !axis) {
      // One entry per opening, from the rating it had to the one it ends with: trying levels isn't changing your mind
      t.urgencyLog = tune.last = nextUrgencyLog(tune.base, { i: t.i, u: t.u, s: t.s }, 'panel', now);
      t.urgencySetAt = now; tune.touched = true;
    }
    t.sc = calcScore(t.i, t.u, t.s); t.tier = getTier(t.sc);
    if (!tune.edited) { (t.edits ||= []).push(now); tune.edited = true; }
  });
  render();
}
function toggleTune() {
  if (!tune) { openTune(); renderTask(); g('taskAxes').querySelector('input:checked')?.focus({ preventScroll: true }); return; }
  if (!tune.touched) saveTune(null);
  tune = null; render();
}

// ── Let it go: no confirmation, a few seconds to undo ──
function letGo(id, { after, restored } = {}) {
  const idx = tasks.findIndex(t => t.id === id); if (idx < 0) return;
  if (activeId === id) commitNote();
  const snapshot = JSON.parse(JSON.stringify(tasks[idx]));
  if (timerTaskId === id) timerStopSilent();
  commitTask(() => { tasks.splice(idx, 1); });
  if (activeId === id) closeTask();
  if (after) after(); else render();
  showUndoToast(UNDO_LET_GO(snapshot.name), () => {
    const back = migrateTask(snapshot);
    commitTask(() => { tasks.splice(Math.min(idx, tasks.length), 0, back); });
    restored?.();
    render();
  });
}

// ─── BLUEPRINT: THE WALL OF STEPS ────────────────────────────────────────────
// Used by the task page and by the review before finishing. Dashed = planned, solid = ticked. The next step sits
// just above the last one ticked, the oldest is at the bottom. In the data, ticked steps are `bricks`, planned ones `planned`.

let wall = { edit: null, open: null };   // edit: id being edited, or 'add' (review) · open: planned step showing its choices (task page)
const newBrick = text => ({ id: Date.now() + Math.random(), text, ts: Date.now() });
const stepBtn  = (action, id, label, cls = '') => `<button class="st-btn ${cls}" data-action="${action}" data-id="${esc(id)}">${label}</button>`;

function stepDay(ts) {
  const d = new Date(ts), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ts).setHours(0, 0, 0, 0)) / DAY_MS);
  if (days <= 0) return DAY_TODAY;
  if (days === 1) return DAY_YESTERDAY;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
}

function stepHtml(x, kind, where, next) {
  const id = String(x.id), text = x.text || STEP_BLANK, plan = kind === 'plan';
  if (wall.edit === id) {
    return `<div class="st st-${kind} is-editing"><input id="stepInput" type="text" maxlength="200" value="${esc(x.text || '')}" aria-label="${STEP_EDIT}" enterkeyhint="done">
      <span class="st-acts">${stepBtn('st-save', id, STEP_SAVE, 'is-main')}${plan ? stepBtn('st-drop', id, STEP_DROP) : stepBtn('st-remove', id, STEP_REMOVE)}${stepBtn('st-cancel', id, STEP_CANCEL)}</span></div>`;
  }
  const square = `<button class="st-tick" data-action="${plan ? 'st-tick' : 'st-untick'}" data-id="${esc(id)}" aria-label="${esc(plan ? STEP_TICK(text) : STEP_UNTICK(text))}"><span class="st-box">${TICK_SVG}</span></button>`;
  const over = plan ? (next ? `<small>${STEP_NEXT}</small>` : '') : `<small>${stepDay(x.ts)}</small>`;
  if (where === 'review') {
    return `<div class="st st-${kind}"><span class="st-text">${over}${esc(text)}</span><span class="st-acts">${plan ? stepBtn('st-drop', id, STEP_DROP) : ''}${stepBtn('st-edit', id, STEP_EDIT)}</span>${square}</div>`;
  }
  const open = plan && wall.open === id;
  return `<div class="st st-${kind}${open ? ' is-open' : ''}"><button class="st-text" data-action="${plan ? 'st-open' : 'st-edit'}" data-id="${esc(id)}"${plan ? ` aria-expanded="${open}"` : ''}>${over}${esc(text)}</button>${square}
    ${open ? `<div class="st-more">${timesHtml(id)}<span class="st-acts">${stepBtn('st-edit', id, STEP_EDIT)}${stepBtn('st-drop', id, STEP_DROP)}</span></div>` : ''}</div>`;
}

function wallRows(t, where) {
  const planned = t.planned || [], bricks = [...(t.bricks || [])].reverse();
  const plan = planned.map((p, n) => stepHtml(p, 'plan', where, n === 0)).reverse().join('');
  // On the task page, short ticked steps share a row, each as wide as its text
  const pair = DESK_MQ.matches ? 46 : 30, len = b => (b.text || STEP_BLANK).length;
  let laid = '';
  for (let k = 0; k < bricks.length; k++) {
    const a = bricks[k], b = bricks[k + 1], busy = x => wall.edit === String(x.id);
    if (where === 'task' && b && !busy(a) && !busy(b) && len(a) + len(b) <= pair) {
      const w = x => `minmax(0,${Math.max(12, Math.min(26, len(x)))}fr)`;
      laid += `<div class="st-pair" style="grid-template-columns:${w(a)} ${w(b)}">${stepHtml(a, 'laid', where)}${stepHtml(b, 'laid', where)}</div>`; k++;
    } else laid += stepHtml(a, 'laid', where);
  }
  return plan + laid;
}

// Every correction is saved at once
function wallAct(action, id) {
  const review = reviewId !== null, t = byId(review ? reviewId : activeId); if (!t) return;
  const taskId = t.id, same = x => String(x.id) === String(id);
  const input = g('stepInput'), typed = input ? input.value.trim() : '';
  const keep = { bricks: [...t.bricks], planned: [...t.planned] };
  const undoable = msg => showUndoToast(msg, () => {
    const x = byId(taskId); if (!x) return;
    commitTask(() => Object.assign(x, keep)); render();
  });
  const redraw = focusInput => {
    if (typingIn('stepInput')) input.blur();
    render();
    const el = g('stepInput');
    if (focusInput && el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    else if (action === 'st-open') document.querySelector('#taskWall .is-open')?.scrollIntoView({ block: 'nearest' });
    else if (review && !document.activeElement?.closest('#reviewScreen')) g('btnReviewYes').focus({ preventScroll: true });
  };
  if (action === 'st-edit') { wall = { edit: String(id), open: null }; return redraw(true); }
  if (action === 'st-add')  { wall = { edit: 'add', open: null };      return redraw(true); }
  if (action === 'st-open') { wall = { edit: null, open: wall.open === String(id) ? null : String(id) }; return redraw(); }
  if (action === 'st-save') {
    if (wall.edit === 'add') { if (typed) commitTask(() => t.bricks.push(newBrick(typed))); }
    else if (typed) commitTask(() => {   // an edited step keeps its date; empty text keeps the old one
      const change = x => String(x.id) === wall.edit ? { ...x, text: typed } : x;
      t.bricks = t.bricks.map(change); t.planned = t.planned.map(change);
    });
  }
  if (action === 'st-tick') commitTask(() => {
    const p = t.planned.find(same); if (!p) return;
    t.planned = t.planned.filter(x => !same(x)); t.bricks.push(newBrick(p.text));
  });
  if (action === 'st-untick') {          // planned again, as the next step
    commitTask(() => {
      const b = t.bricks.find(same); if (!b) return;
      t.bricks = t.bricks.filter(x => !same(x)); t.planned = [{ id: b.id, text: b.text || STEP_BLANK }, ...t.planned];
    });
    undoable(STEP_UNTICKED);
  }
  if (action === 'st-drop')   { commitTask(() => { t.planned = t.planned.filter(x => !same(x)); }); undoable(STEP_REMOVED); }
  if (action === 'st-remove') { commitTask(() => { t.bricks  = t.bricks.filter(x => !same(x)); });  undoable(STEP_REMOVED); }
  wall = { edit: null, open: null };
  redraw();
}

function planStep() {
  const t = byId(activeId), el = g('planInput'), text = el.value.trim(); if (!t) return;
  if (!text) return el.focus();
  commitTask(() => t.planned.push({ id: Date.now() + Math.random(), text }));
  el.value = '';
  render();
  el.focus({ preventScroll: true });
}

// What the end of a session adds: a step already ticked (wrap-up screens: step 3). It never moves you to another screen.
function addBrick(id, text) {
  const t = byId(id); if (!t || !text?.trim()) return;
  const step = newBrick(text.trim());
  commitTask(() => t.bricks.push(step));
  render();
  showUndoToast(STEP_ADDED, () => {
    const x = byId(id); if (!x) return;
    commitTask(() => { x.bricks = x.bricks.filter(b => b.id !== step.id); }); render();
  });
}

// ─── TIMER ENGINE ────────────────────────────────────────────────────────────
// Persists across page refresh via localStorage.

const TIMER_STORAGE_KEY = 'mm_timer';

function timerSave() {
  if (!timerTaskId) { localStorage.removeItem(TIMER_STORAGE_KEY); return; }
  localStorage.setItem(TIMER_STORAGE_KEY, JSON.stringify({
    taskId: timerTaskId,
    endsAt: timerEndsAt,
    duration: timerDuration,
    paused: timerPaused,
    pauseLeft: timerPauseLeft,
    selectedMins: timerSelectedMins
  }));
}

function timerRestore() {
  try {
    const raw = localStorage.getItem(TIMER_STORAGE_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (!byId(d.taskId)) { localStorage.removeItem(TIMER_STORAGE_KEY); return; }
    timerTaskId      = d.taskId;
    timerDuration    = d.duration;
    timerSelectedMins = d.selectedMins || 25;
    if (d.paused) {
      timerPaused    = true;
      timerPauseLeft = d.pauseLeft;
      timerEndsAt    = Date.now() + timerPauseLeft;
    } else {
      timerEndsAt    = d.endsAt;
      if (timerEndsAt <= Date.now()) {
        // Block already expired while page was closed — treat as complete
        const doneId = timerTaskId;
        timerTaskId = null; timerEndsAt = null;
        localStorage.removeItem(TIMER_STORAGE_KEY);
        timerShowPrompt(doneId, 'brick');
        return;
      }
      timerTick = setInterval(timerFrame, 500);
    }
    timerSyncAll();
  } catch(e) { localStorage.removeItem(TIMER_STORAGE_KEY); }
}

// ─── #1 CARD INLINE PICKER ("I'm on it") ────────────────────────────────────

function heroShowPicker(taskId) { heroPickerId = taskId; renderMain(); }
function heroHidePicker()       { heroPickerId = null;   renderMain(); }
function heroPickDuration(mins) {
  const taskId = heroPickerId; if (!taskId) return;
  heroPickerId = null;
  timerStart(taskId, mins);
}

function timerStart(taskId, mins) {
  if (timerTaskId && timerTaskId !== taskId) {
    // Conflict — require explicit confirmation before switching
    const runningTask = byId(timerTaskId);
    const newTask = byId(taskId);
    const runningName = runningTask ? runningTask.name : 'current task';
    const newName = newTask ? newTask.name : 'new task';
    mmConfirm(
      CONFIRM_SWITCH_TIMER(runningName, newName),
      () => { timerStopSilent(); timerStartNow(taskId, mins); }
    );
    return;
  }
  timerStartNow(taskId, mins);
}

function timerStartNow(taskId, mins) {
  timerTaskId       = taskId;
  timerDuration     = mins * 60 * 1000;
  timerEndsAt       = Date.now() + timerDuration;
  timerPaused       = false;
  timerPauseLeft    = null;
  timerSelectedMins = mins;
  clearInterval(timerTick);
  timerTick = setInterval(timerFrame, 500);
  timerFrame();
  timerSave();
  timerSyncAll();
}

function timerFrame() {
  if (timerPaused) return;
  const rem = timerEndsAt - Date.now();
  if (rem <= 0) {
    clearInterval(timerTick); timerTick = null;
    timerRenderCountdown(0);
    const doneId = timerTaskId;
    timerTaskId = null; timerEndsAt = null;
    timerSave();
    timerSyncAll();
    timerShowPrompt(doneId, 'brick');
    return;
  }
  timerRenderCountdown(rem);
}

function timerPauseToggle() {
  if (!timerTaskId) return;
  if (timerPaused) {
    timerEndsAt = Date.now() + timerPauseLeft;
    timerPaused = false;
    timerTick = setInterval(timerFrame, 500);
    timerFrame();
  } else {
    timerPauseLeft = timerEndsAt - Date.now();
    timerPaused = true;
    clearInterval(timerTick); timerTick = null;
  }
  timerSave();
  paintClock();
}

// Stop with park prompt
function timerStop(silent) {
  clearInterval(timerTick); timerTick = null;
  const stoppedId = timerTaskId;
  timerTaskId = null; timerEndsAt = null; timerPaused = false;
  timerSave();
  timerSyncAll();
  if (!silent && stoppedId) timerShowPrompt(stoppedId, 'park');
}

// Stop silently (used internally before starting another task — no prompt shown)
function timerStopSilent() {
  clearInterval(timerTick); timerTick = null;
  timerTaskId = null; timerEndsAt = null; timerPaused = false;
  timerSave();
  timerSyncAll();
}

function timerRenderCountdown(remainingMs) {
  const secs = Math.max(0, Math.ceil(remainingMs / 1000));
  const m = Math.floor(secs / 60), s = secs % 60;
  const label = String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
  g('clockTime').textContent = label;
}

// The clock bar: same place on every screen, above whatever is open
function paintClock() {
  const task = timerTaskId !== null ? byId(timerTaskId) : null;
  g('clockBar').classList.toggle('hidden', !task);
  document.body.classList.toggle('has-clock', !!task);
  if (!task) return;
  g('clockBar').classList.toggle('is-paused', timerPaused);
  g('clockKicker').textContent = timerPaused ? SESSION_PAUSED : SESSION_KICKER;
  g('clockTask').textContent = task.name;
  g('btnClockOpen').setAttribute('aria-label', SESSION_OPEN(task.name));
  g('btnClockPause').textContent = timerPaused ? SESSION_RESUME : SESSION_PAUSE;
}
function timerSyncAll() {
  paintClock();
  if (timerTaskId !== null && timerEndsAt) timerRenderCountdown(timerPaused ? timerPauseLeft : timerEndsAt - Date.now());
  render();
  fitScreen(); fitCapture();
}

function timerShowPrompt(taskId, type) {
  const task = byId(taskId); if (!task) return;
  const isBrick = type === 'brick';

  g('timerModalTask').textContent  = task.name;
  g('timerModalTitle').textContent = isBrick ? TIMER_BRICK_TITLE : TIMER_PARK_TITLE;
  g('timerModalSub').textContent   = isBrick ? TIMER_BRICK_SUB   : TIMER_PARK_SUB;
  g('timerModalTa').value          = '';
  g('timerModalTa').placeholder    = isBrick ? TIMER_BRICK_PH    : TIMER_PARK_PH;

  // Show Resume button only for park (early stop), not for brick (block complete)
  const continueBtn = g('timerModalContinue');
  continueBtn.classList.toggle('hidden', isBrick);

  openModal('timerModalOverlay');
  setTimeout(() => g('timerModalTa').focus(), 80);

  // Detach old listeners by replacing buttons
  ['timerModalSkip','timerModalCta','timerModalContinue'].forEach(id => {
    const el = g(id); if (!el) return;
    const clone = el.cloneNode(true);
    el.replaceWith(clone);
  });

  g('timerModalContinue').textContent = TIMER_RESUME_BTN;
  g('timerModalSkip').textContent = TIMER_SKIP_BTN;
  g('timerModalCta').textContent  = isBrick ? TIMER_BRICK_BTN : TIMER_PARK_BTN;

  g('timerModalSkip').addEventListener('click', () => closeModal('timerModalOverlay'));
  g('timerModalCta').addEventListener('click', () => {
    const text = (g('timerModalTa').value || '').trim();
    if (text) addBrick(taskId, text);
    closeModal('timerModalOverlay');
  });
  // Resume: restart the timer for the same task with same duration
  g('timerModalContinue').addEventListener('click', () => {
    closeModal('timerModalOverlay');
    timerStartNow(taskId, timerSelectedMins);
  });
}

// ─── DONE MODAL ──────────────────────────────────────────────────────────────

function openDoneModal() {
  const done = tasks.filter(t => t.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)); if (!done.length) return;
  doneModalOpen = true;
  const c = CONGRATS[Math.min(Math.floor(done.length / 2), CONGRATS.length - 1)];
  g('doneEmoji').textContent    = c.emoji;
  g('doneCongrats').textContent = c.h;
  g('doneSub').textContent      = `${c.s} · ${CONGRATS_COUNT(done.length)}`;
  g('doneTaskList').innerHTML   = done.map((t, i) => `
    <div class="done-task-row" style="animation-delay:${i*.04}s">
      <span class="done-task-check">✓</span>
      <span class="done-task-name" data-action="open-trophy" data-id="${t.id}">${esc(t.name)}</span>
      
      <span class="done-task-score">${t.sc}</span>
      <button class="done-task-reopen" data-action="reopen-from-done" data-id="${t.id}">${DONE_REOPEN_BTN}</button>
    </div>`).join('');
  openModal('doneModalOverlay');
}

function reopenFromDone(id) { undoDone(id); closeDoneModal(); }
function closeDoneModal()   { closeModal('doneModalOverlay'); doneModalOpen = false; }
function maybeDoneClose(e)  { if (e.target === g('doneModalOverlay')) closeDoneModal(); }

// ─── TROPHY ──────────────────────────────────────────────────────────────────

function openTrophy(id) {
  const t = byId(id); if (!t) return; trophyTaskId = id;
  const msg = TROPHY_MSGS[Math.floor(Math.random() * TROPHY_MSGS.length)];
  g('trEmoji').textContent   = msg.emoji;
  g('trHeading').textContent = msg.h;
  g('trTask').textContent    = t.name;
  const ls = t.doneAt ? t.doneAt - t.createdAt : 0;
  g('trSub').textContent = ls > 0 ? TROPHY_SUB_DONE(fmtDuration(ls), t.sc) : TROPHY_SUB_NODONE(t.sc);
  g('trKpis').innerHTML = `
    <div class="trophy-kpi"><div class="trophy-kpi-val" style="color:var(--latent)">${ls > 0 ? fmtDuration(ls) : '—'}</div><div class="trophy-kpi-label">${TROPHY_KPI_TIME}</div></div>
    <div class="trophy-kpi"><div class="trophy-kpi-val" style="color:var(--brick)">${t.bricks.length}</div><div class="trophy-kpi-label">${TROPHY_KPI_BRICKS}</div></div>
    <div class="trophy-kpi"><div class="trophy-kpi-val" style="color:${tierUI(t.tier.key).color}">${t.sc}</div><div class="trophy-kpi-label">${TROPHY_KPI_SCORE}</div></div>`;
  const events = [
    { ts:t.createdAt, label:TROPHY_EVENTS.created, color:'#8B90A0' },
    ...(t.edits||[]).map(ts => ({ ts, label:TROPHY_EVENTS.rated, color:'#F59E0B' })),
    ...t.bricks.map(b => ({ ts:b.ts, label:esc((b.text || STEP_BLANK).length > 18 ? b.text.slice(0,16)+'…' : b.text || STEP_BLANK), color:'#7C6FF7' })),
    ...(t.doneAt ? [{ ts:t.doneAt, label:TROPHY_EVENTS.done, color:'#2DD4BF' }] : []),
  ].sort((a,b) => a.ts - b.ts);
  renderTimeline(events, t.createdAt, t.doneAt || Date.now());
  g('trBricks').innerHTML = !t.bricks.length
    ? `<div class="trophy-no-bricks">${TROPHY_NO_BRICKS}</div>`
    : t.bricks.map(b => `<div class="trophy-brick-row"><span class="trophy-brick-icon">✓</span><span class="trophy-brick-text">${esc(b.text || STEP_BLANK)}</span><span class="trophy-brick-age">${fmtAgo(b.ts)}</span></div>`).join('');
  openModal('trophyOverlay');
}

function renderTimeline(events, startTs, endTs) {
  const W=396, H=64, PAD=18, r=6, span=Math.max(endTs-startTs,1), midY=H/2;
  const xFor = ts => PAD + ((ts-startTs)/span) * (W-PAD*2);
  const placed = [];
  events.forEach(ev => {
    const x = xFor(ev.ts), last = placed[placed.length-1];
    if (last && Math.abs(x-last.x) < r*2.5) last.x += r*1.4;
    placed.push({ ...ev, x });
  });
  let svg = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" class="timeline-svg-wrap" style="width:100%;display:block;">`;
  svg += `<rect x="${PAD}" y="${midY-1}" width="${W-PAD*2}" height="2" rx="1" fill="#D8DCE8"/>`;
  if (events.length > 1) {
    svg += `<rect x="${placed[0].x}" y="${midY-1}" width="${placed[placed.length-1].x-placed[0].x}" height="2" rx="1" fill="url(#tl-grad)"/>`;
    svg += `<defs><linearGradient id="tl-grad" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#8B90A0"/><stop offset="100%" stop-color="#2DD4BF"/></linearGradient></defs>`;
  }
  placed.forEach((ev, i) => {
    const top=i%2===0, y1=top?midY-r:midY+r, lY=top?midY-r-14:midY+r+14;
    svg += `<line x1="${ev.x}" y1="${y1}" x2="${ev.x}" y2="${top?y1-6:y1+6}" stroke="${ev.color}" stroke-width="1" opacity=".5"/>`;
    svg += `<circle cx="${ev.x}" cy="${midY}" r="${r}" fill="${ev.color}" stroke="#FFFFFF" stroke-width="2"/>`;
    svg += `<text x="${ev.x}" y="${lY}" text-anchor="middle" font-size="8" font-family="Archivo,Arial,sans-serif" fill="#8B90A0" letter-spacing="0.04em">${ev.label}</text>`;
  });
  g('trTimeline').innerHTML = svg + '</svg>';
}

function closeTrophy()      { closeModal('trophyOverlay'); trophyTaskId = null; }
function maybeTrophyClose(e){ if (e.target === g('trophyOverlay')) closeTrophy(); }
function reopenFromTrophy() {
  const t = byId(trophyTaskId); if (!t) return;
  commitTask(() => { t.done = false; t.doneAt = null; });
  closeTrophy(); closeDoneModal(); render();
}

// ─── DRIFT BOX (spec §5.3) ───────────────────────────────────────────────────
// One card at a time: "How urgent is it now?" — one tap re-rates and moves on.

let dbQueue    = [];          // task ids in review order, frozen when the box opens
let dbHandled  = new Set();   // ids answered while the box is open
let dbSeeAll   = false;       // mobile: "See all N" list expanded
let dbOpener   = null;        // element to give focus back to on close
const dbReviewed = new Set(); // reviewed this session — not shown again until the app is reopened

// One Someday idea per opening of the app: once it is answered, the next one waits
let dbIdeaId = null, dbIdeaSeen = false;
const lookQueue = () => driftQueue(tasks, Date.now(), dbReviewed, dbIdeaSeen);

const driftBoxIsOpen = () => !g('driftBoxOverlay').classList.contains('hidden');

// focusId: open on that task first (used by a Slipping badge)
function openDriftBox(focusId) {
  dbOpener = document.activeElement;
  const queue = lookQueue();
  dbQueue  = queue.map(t => t.id);
  dbIdeaId = queue.find(isDrifted)?.id ?? dbIdeaId;
  if (focusId && dbQueue.includes(focusId)) dbQueue = [focusId, ...dbQueue.filter(id => id !== focusId)];
  dbHandled = new Set(); dbSeeAll = false;
  renderDriftBox();
  openModal('driftBoxOverlay');
  requestAnimationFrame(() => g('driftBoxOverlay').classList.add('is-open'));
  dbFocusCard();
}

function closeDriftBox() {
  if (!driftBoxIsOpen()) return;
  g('driftBoxOverlay').classList.remove('is-open');
  closeModal('driftBoxOverlay');
  if (dbOpener && document.contains(dbOpener)) dbOpener.focus();
}
function maybeCloseDriftBox(e) { if (e.target === g('driftBoxOverlay')) closeDriftBox(); }

// Tasks still waiting for an answer (skips anything completed or deleted elsewhere)
function dbPending() { return dbQueue.filter(id => !dbHandled.has(id) && byId(id) && !byId(id).done); }

function dbFocusCard() {
  setTimeout(() => {
    const body = g('driftBoxBody');
    const b = body.querySelector('.db-card .db-urg.is-current') || body.querySelector('.db-card .db-urg, .db-end-close');
    if (b) b.focus();
  }, 40);
}

function dbReasonHtml(t) {
  if (isDrifted(t)) return `<span class="db-reason db-reason-drifted">${REASON_DRIFTED}</span>`;
  const lvl = slipLevel(t) || 'amber';
  return `<span class="db-reason slip-${lvl}">${esc(RATED_AGO(URG_WORDS[t.u], ratedAgoPhrase(t)))}</span>`;
}

function dbUrgButtonsHtml(t, cls) {
  return [1, 2, 3, 4].map(u => `<button class="${cls}${t.u === u ? ' is-current' : ''}" data-action="db-rate" data-id="${t.id}" data-u="${u}"
    aria-pressed="${t.u === u}"${cls === 'db-mini' ? ` aria-label="${URG_WORDS[u]} — ${esc(t.name)}"` : ''}>${URG_WORDS[u]}</button>`).join('');
}

function renderDriftBox() {
  const body = g('driftBoxBody'); if (!body) return;
  const pending = dbPending();
  if (!pending.length) {
    body.innerHTML = `<div class="db-end">
      <div class="db-end-mark" aria-hidden="true">✓</div>
      <div class="db-end-title">${DB_END_TITLE}</div>
      <div class="db-end-sub">${DB_END_SUB}</div>
      <button class="db-end-close" data-action="db-close">${DB_CLOSE}</button>
    </div>`;
    return;
  }
  const total = dbQueue.length, pos = total - pending.length + 1;
  const t = byId(pending[0]), rest = pending.slice(1).map(byId);
  body.innerHTML = `
    <div class="db-progress" aria-label="${DB_PROGRESS(pos, total)}">
      <div class="db-progress-bar"><i style="width:${((pos - 1) / total * 100).toFixed(1)}%"></i></div>
      <span class="db-progress-text">${DB_PROGRESS(pos, total)}</span>
    </div>
    <article class="db-card" data-task-id="${t.id}">
      <h3 class="db-card-title">${esc(t.name)}</h3>
      ${dbReasonHtml(t)}
      <div class="db-question" id="dbQuestion">${DB_QUESTION}</div>
      <div class="db-urgs" role="group" aria-labelledby="dbQuestion">${dbUrgButtonsHtml(t, 'db-urg')}</div>
      <div class="db-secondary">
        <button class="db-link db-link-done" data-action="db-done" data-id="${t.id}">${DB_DONE}</button>
        <span class="db-sep" aria-hidden="true">·</span>
        <button class="db-link db-link-letgo" data-action="db-letgo" data-id="${t.id}">${DB_LET_GO}</button>
      </div>
    </article>
    ${rest.length ? `
    <button class="db-seeall" data-action="db-seeall" aria-expanded="${dbSeeAll}">${dbSeeAll ? DB_SEE_LESS : DB_SEE_ALL(rest.length)}</button>
    <section class="db-upnext${dbSeeAll ? ' is-open' : ''}" aria-label="${DB_COMING_UP}">
      <div class="db-upnext-title">${DB_COMING_UP} · ${rest.length}</div>
      ${rest.map(r => `<div class="db-row" data-task-id="${r.id}">
        <div class="db-row-text"><span class="db-row-name">${esc(r.name)}</span>
          <span class="db-row-reason">${isDrifted(r) ? REASON_DRIFTED : esc(RATED_AGO_SHORT(URG_WORDS[r.u], ratedAgoPhrase(r)))}</span></div>
        <div class="db-row-urgs" role="group" aria-label="${DB_QUESTION}">${dbUrgButtonsHtml(r, 'db-mini')}</div>
      </div>`).join('')}
    </section>` : ''}`;
}

function dbAfterAnswer(id) {
  dbHandled.add(id); dbReviewed.add(id);
  if (id === dbIdeaId) dbIdeaSeen = true;
  render();             // list, header counts, background screen
  renderDriftBox();
  dbFocusCard();
}

// Saving any urgency — even the same value — restarts its clock (§4.5)
function dbRate(id, u) {
  const t = byId(id); if (!t) return;
  commitTask(() => {
    Object.assign(t, rerateUrgency(t, u));
    if (!t.edits) t.edits = []; t.edits.push(Date.now());
  });
  dbAfterAnswer(id);
}

function dbDone(id) {
  const t = byId(id); if (!t) return;
  if (hasBlueprint(t)) return openReview(id, () => dbAfterAnswer(id));
  commitTask(() => { t.done = true; t.doneAt = Date.now(); });
  if (timerTaskId === id) timerStopSilent();
  dbAfterAnswer(id);
}

// "Let it go" deletes straight away, with a 5-second Undo
function dbLetGo(id) {
  letGo(id, {
    after: () => dbAfterAnswer(id),
    restored: () => {
      dbHandled.delete(id); dbReviewed.delete(id);
      if (id === dbIdeaId) dbIdeaSeen = false;
      if (driftBoxIsOpen()) { renderDriftBox(); dbFocusCard(); }
    },
  });
}

// ─── UNDO TOAST ──────────────────────────────────────────────────────────────

let undoFn = null, undoTimer = null;
function showUndoToast(text, onUndo) {
  undoFn = onUndo;
  g('undoToastText').textContent = text;
  g('undoToast').classList.remove('hidden');
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideUndoToast, 5000);
}
function hideUndoToast() { clearTimeout(undoTimer); undoFn = null; g('undoToast').classList.add('hidden'); }
function runUndo()       { const fn = undoFn; hideUndoToast(); if (fn) fn(); }

// ─── RENDER ──────────────────────────────────────────────────────────────────

// Re-rendering replaces buttons: keepFocus gives the focus back to the same one
function render() { keepFocus(_render); }
function _render() {
  paintClock();
  renderTidy();
  renderMain();
  if (activeId) renderTask();
  if (rate) renderRate();
  renderLand();
  if (reviewId) renderReview();
}

// ─── HOME (v27 spec §3) ──────────────────────────────────────────────────────
// Five tasks at most. The mode re-ranks them; everything from number 6 down is one step away.

const DESK_MQ   = window.matchMedia('(min-width: 1024px)');   // Home: desktop layout from here
const HOME_MAX   = 5;
const MODE_ORDER = ['quick', 'zone', 'focus'];
const MODE_AXIS  = { quick:'s', zone:'u', focus:'i' };
const BRICK_W    = [52, 76, 61, 84, 47, 69, 79, 56];   // widths only give the wall its rhythm, they mean nothing
const TICK_SVG   = '<svg viewBox="0 0 22 18" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 9l6 6L20 2"/></svg>';
const CLOSE_SVG  = '<svg class="mode-x" width="12" height="12" viewBox="0 0 12 12" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M1.5 1.5l9 9M10.5 1.5l-9 9"/></svg>';

function setMode(mode) {
  // Pressing the active mode again returns to Balanced
  currentMode = (mode === currentMode || !MODES.includes(mode)) ? 'balanced' : mode;
  heroPickerId = null;
  document.body.dataset.mode = currentMode;
  renderMain();
}

// Tasks that belong in the ranked list: not done, not rated Someday
function listTasks() { return tasks.filter(t => !t.done && !isDrifted(t)); }

// Re-rendering replaces the buttons: give the focus back to the same one (keyboard use)
function keepFocus(fn) {
  const a = document.activeElement, act = a?.dataset?.action, id = a?.dataset?.id;
  const box = act && a.closest('#home, #allScreen, #taskScreen, #reviewScreen');
  fn();
  if (!box || document.contains(a)) return;
  [...box.querySelectorAll(`[data-action="${act}"]`)].find(b => b.dataset.id === id)?.focus({ preventScroll: true });
}

// ── Small building blocks ──

function slipLevel(t) {
  const r = slipRatio(t);
  return r === null || r <= 1 ? '' : r >= 2 ? 'red' : 'amber';
}

// The rating in words: "Useful, now, effortless". In a mode, the word that sorts the list stands out.
function wordsHtml(t) {
  const active = MODE_AXIS[currentMode];
  const words = [['i', IMP_WORDS[t.i]], ['u', URG_WORDS[t.u]], ['s', SIM_WORDS[t.s]]];
  if (!active) return words.map(([, w], n) => n ? w.toLowerCase() : w).join(', ');
  return words.map(([k, w]) => `<span class="word${k === active ? ' is-on' : ''}">${w}</span>`).join(' ');
}

function saidHtml(t) {
  const imp = IMP_WORDS[t.i].toLowerCase(), urg = URG_WORDS[t.u].toLowerCase(), sim = SIM_WORDS[t.s].toLowerCase();
  const axis = MODE_AXIS[currentMode];
  if (axis) return LEAD_MEANS(`<span class="said-on">${{ i: imp, u: urg, s: sim }[axis]}</span>`, LEVEL_MEANS[axis][t[axis]]);
  return LEAD_SAID(imp, sim, t.u);
}

// Desktop: the badge opens the rating. Phone: the whole row opens the task, so it is only a label.
function slipBadgeHtml(t) {
  if (t.id === timerTaskId) return `<span class="still on-it">${SESSION_CHIP}</span>`;
  const label = urgencyAgeLabel(t); if (!label) return '';
  return DESK_MQ.matches
    ? `<button class="still" data-action="open-rating" data-id="${t.id}" title="${esc(SLIP_BADGE_TITLE)}">${esc(label)}</button>`
    : `<span class="still">${esc(label)}</span>`;
}

function tickHtml(t) {
  return DESK_MQ.matches
    ? `<button class="tick" data-action="toggle-done" data-id="${t.id}" aria-label="${MARK_DONE}: ${esc(t.name)}"><span class="tick-box">${TICK_SVG}</span></button>`
    : '';
}

// ── Sections ──

function buildModes() {
  document.querySelectorAll('[data-modes]').forEach(nav => {
    nav.innerHTML = MODE_ORDER.map(m =>
      `<button class="mode-btn mode-${m}" data-action="set-mode" data-mode="${m}">${CLOSE_SVG}<i></i>${MODE_UI[m].name}</button>`).join('');
  });
}
function renderModes() {
  document.querySelectorAll('.mode-btn').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === currentMode));
}

// "Can't wait": a task rated Critical and Now that isn't among the visible ones. It never moves the list.
function renderCantWait(hiddenTasks) {
  const t = hiddenTasks.filter(isCantWait).sort((a, b) => b.sc - a.sc)[0];
  g('cantWait').innerHTML = t
    ? `<button class="cant-wait" data-action="open-task" data-id="${t.id}"><b>${CANT_WAIT}</b><span>${esc(t.name)}</span></button>` : '';
}

const scoreHtml = (t, cls) => `<span class="${cls}" aria-label="${SCORE_ARIA(t.sc)}">${t.sc}</span>`;

// Desktop: the Blueprint sits at the foot of number 1, planned steps above, ticked ones below. Pressing it opens the task.
const WALL_MAX = 3;
function blueprintHtml(t) {
  const planned = t.planned || [], bricks = t.bricks || [];
  if (!planned.length && !bricks.length) return '';
  const cell = (text, cls) => `<span class="${cls}">${esc(text || STEP_BLANK)}</span>`;
  const plus = n => n > 0 ? [`<span class="bp-more">+${n}</span>`] : [];
  const top = [...planned.slice(0, WALL_MAX).map(p => cell(p.text, 'bp-plan')), ...plus(planned.length - WALL_MAX)];
  const low = [...plus(bricks.length - WALL_MAX), ...bricks.slice(-WALL_MAX).map(b => cell(b.text, 'bp-laid'))];
  return `<button class="lead-plan" data-action="open-task" data-id="${t.id}">
    <span class="bp-title">${BLUEPRINT}</span>
    ${planned.length ? `<span class="bp-next">${esc(NEXT_STEP(planned[0].text))}</span><span class="bp-row">${top.join('')}</span>` : ''}
    ${bricks.length ? `<span class="bp-row">${low.join('')}</span>` : ''}
  </button>`;
}

function leadHtml(t) {
  const bricks = t.bricks || [];
  const actions = heroPickerId === t.id
    ? `<p class="lead-ask">${PICKER_LABEL}</p>
       <div class="lead-times" role="group" aria-label="${PICKER_LABEL}">
         ${[15, 25, 50].map(m => `<button class="lead-go" data-action="hero-pick-dur" data-mins="${m}">${m} min</button>`).join('')}
       </div>
       <button class="lead-cancel" data-action="hero-pick-cancel">${PICKER_CANCEL}</button>`
    : `<div class="lead-actions">
         ${t.id === timerTaskId ? `<button class="lead-go is-clock" data-action="timer-stop">${SESSION_STOP_CLOCK}</button>` : `<button class="lead-go" data-action="hero-start" data-id="${t.id}">${HERO_CTA}</button>`}
         ${DESK_MQ.matches ? `<button class="lead-alt" data-action="toggle-done" data-id="${t.id}" aria-label="${MARK_DONE}: ${esc(t.name)}">${TICK_SVG}${HERO_DONE}</button>` : ''}
       </div>`;
  return `<section class="lead" data-task-id="${t.id}">
    <div class="lead-body">
      <div class="lead-head"><h1 class="lead-name"><button data-action="open-task" data-id="${t.id}">${esc(t.name)}</button></h1>${scoreHtml(t, 'lead-score')}</div>
      ${movedToday(t) ? `<p class="lead-moved">${MOVED_TODAY}</p>` : ''}
      <p class="lead-said">${saidHtml(t)}${t.id === timerTaskId ? '' : slipBadgeHtml(t)}</p>
      ${actions}
    </div>
    ${DESK_MQ.matches ? blueprintHtml(t) : bricks.length ? `<div class="lead-bricks" role="img" aria-label="${BRICKS_ARIA(bricks.length)}">${
      bricks.slice(-24).map((_, k) => `<i style="width:${BRICK_W[k % BRICK_W.length]}px"></i>`).join('')}</div>` : ''}
  </section>`;
}

function emptyHtml() {
  return `<section class="lead">
    <div class="lead-body">
      <h1 class="lead-name">${EMPTY_TITLE}</h1>
      <p class="lead-said">${EMPTY_TEXT}</p>
      <div class="lead-actions"><button class="lead-go" data-action="open-capture">${NEW_TASK}</button></div>
    </div>
  </section>`;
}

function rowHtml(t, n) {
  return `<div class="row" data-task-id="${t.id}">
    <span class="row-n">${n}</span>
    <div class="row-body">
      <button class="row-name" data-action="open-task" data-id="${t.id}"><span>${esc(t.name)}</span></button>
      <span class="row-words">${DESK_MQ.matches ? '' : scoreHtml(t, 'row-score') + ' '}${wordsHtml(t)}</span>${slipBadgeHtml(t)}
    </div>
    ${DESK_MQ.matches ? scoreHtml(t, 'row-score') : ''}
    ${tickHtml(t)}
  </div>`;
}

// Rows, with tied ones grouped under one line (F-017). where: 'home' or 'all'
function rowsHtml(list, where, leadRank) {
  let html = '';
  for (let k = 0; k < list.length;) {
    const { n, size } = list[k];
    let end = k; while (end < list.length && list[end].n === n) end++;
    const part = list.slice(k, end), rows = part.map(x => rowHtml(x.t, x.n)).join('');
    k = end;
    if (size === 1) { html += rows; continue; }
    const lead = where === 'home' && n === leadRank, out = size - part.length - (lead ? 1 : 0);
    const line = TIE_LINE({ lead, above: where === 'all' && out ? n : 0, more: where === 'home' ? out : 0, rows: part.length });
    html += `<section class="tie" style="--rows:${part.length}"><p class="tie-line">${line}</p>${rows}</section>`;
  }
  return html;
}

function renderMain() { keepFocus(_renderMain); }
function _renderMain() {
  const ranked  = withRanks(sortByMode(listTasks(), currentMode), currentMode);
  const leadId = ranked[0]?.t.id, lead = byId(leadId);
  const rest   = ranked.filter(x => x.t.id !== leadId).slice(0, HOME_MAX - 1);
  const seen   = new Set([leadId, ...rest.map(x => x.t.id)]);
  const further = ranked.filter(x => !seen.has(x.t.id));
  const ideas   = tasks.filter(t => isDrifted(t)).sort((a, b) => (b.id === somedayTop) - (a.id === somedayTop) || b.sc - a.sc);

  renderModes();
  renderCantWait(further.map(x => x.t));
  g('heroSlot').innerHTML = ranked.length ? leadHtml(ranked[0].t) : emptyHtml();
  g('homeRows').innerHTML = rowsHtml(rest, 'home', ranked.find(x => x.t.id === leadId)?.n);

  const heavies = [lead, ...rest.map(x => x.t)].filter(t => t && isHeavy(t)).length;
  const line = [ranked.length ? MODE_UI[currentMode].order : '', heavies >= 3 ? HEAVY_LINE(heavies) : ''].filter(Boolean).join(' ');
  const el = g('homeLine');
  if (el.textContent !== line) el.textContent = line;
  el.classList.toggle('hidden', !line);

  g('btnAll').textContent = ALL_LINK(further.length, ideas.length);
  if (allIsOpen()) renderAll(further, ideas);
  fitLead();
}

// Long names shrink to fit instead of breaking the screen: largest size that fits the block.
function fitLead() {
  const el = document.querySelector('#heroSlot .lead-name');
  if (!el) return;
  const body = el.closest('.lead-body'), desk = DESK_MQ.matches;
  const maxH = desk ? 330 : 200;
  const pad = parseFloat(getComputedStyle(body).paddingBottom);
  const roomLeft = () => body.offsetTop + body.offsetHeight - pad - (body.lastElementChild.offsetTop + body.lastElementChild.offsetHeight);
  const fits = px => {
    el.style.fontSize = px + 'px';
    return el.scrollWidth <= el.clientWidth && el.offsetHeight <= maxH && (!desk || roomLeft() >= 0);
  };
  el.style.overflowWrap = 'normal';
  let lo = desk ? 28 : 20, hi = desk ? 76 : 46;
  if (!fits(hi)) {
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(mid)) lo = mid; else hi = mid; }
    if (!fits(lo)) el.style.overflowWrap = 'anywhere';
  }
}

// Same size on every monitor (F-015): a bigger window only gives more margin.
function fitScreen() { fitLead(); fitTask(); placeName(); renderLand(); }

// ─── TIDY UP ─────────────────────────────────────────────────────────────────
// One door for what waits: New (captured, not rated) and A fresh look. The screens behind it
// are still the old ones until v27 step 4.

function renderTidy() {
  const nNew = inbox.length, nLook = lookQueue().length, n = nNew + nLook;
  g('tidyCount').textContent = n;
  g('tidyCount').classList.toggle('hidden', !n);
  g('btnTidy').setAttribute('aria-label', TIDY_ARIA(n));
  g('btnTidyNew').textContent  = TIDY_NEW(nNew);
  g('btnTidyLook').textContent = TIDY_LOOK(nLook);
  if (!nNew || !nLook) closeTidy();
}
function openTidy() {
  const nLook = lookQueue().length;
  if (inbox.length && nLook) {
    const open = g('tidyPop').classList.toggle('hidden') === false;
    g('btnTidy').setAttribute('aria-expanded', open);
    if (open) g('btnTidyNew').focus();
  } else if (inbox.length) openTriage();
  else openDriftBox();
}
function closeTidy() { g('tidyPop').classList.add('hidden'); g('btnTidy').setAttribute('aria-expanded', 'false'); }

// ─── EVERYTHING ELSE ─────────────────────────────────────────────────────────

const allIsOpen = () => !g('allScreen').classList.contains('hidden');
let somedayTop = null;   // a task just rated Someday shows on top of the section, until the page is closed
function openAll(newId = null) {
  if (newId) somedayTop = newId;
  if (!allIsOpen()) showPage('allScreen');
  renderMain();
  g('btnAllBack').focus({ preventScroll: true });
  if (newId) document.querySelector('.all-ideas').scrollIntoView({ block: 'start' });
}
function closeAll() {
  if (!allIsOpen()) return;
  somedayTop = null;
  hidePage('allScreen');
  renderMain();
  g('btnAll').focus({ preventScroll: true });
}

function renderAll(further, ideas) {
  const nDone = tasks.filter(t => t.done).length;
  g('allOrder').textContent = MODE_UI[currentMode].order;
  g('allTasks').innerHTML = further.length ? rowsHtml(further, 'all') : `<p class="all-none">${ALL_NO_TASKS}</p>`;
  g('allIdeasTitle').textContent = ALL_IDEAS(ideas.length);
  g('allIdeas').innerHTML = ideas.length ? ideas.map(t =>
    `<button class="idea${t.id === somedayTop ? ' is-new' : ''}" data-action="open-task" data-id="${t.id}" data-task-id="${t.id}">${esc(t.name)}</button>`).join('') : `<p class="all-none">${ALL_NO_IDEAS}</p>`;
  g('btnAllDone').textContent = ALL_DONE(nDone);
  g('btnAllDone').classList.toggle('hidden', !nDone);
}

// ─── MENU ────────────────────────────────────────────────────────────────────

const menuEl = document.querySelector('.hdr-more');
function openMenu() { closeAll(); menuEl.open = true; }

// ─── FINISHING A TASK (F-019, spec §6.4) ─────────────────────────────────────
// Review: the Blueprint, to confirm or correct. Every correction is saved at once, so "Not yet" loses nothing.
// Finished: "That's off your mind." on a wall of bricks.

let reviewId = null, reviewAfter = null;
let finishId = null, finishAfter = null;
const fullScreenOpen = () => LAYERS.slice(2).some(isOpen);

function openReview(id, after = null) {
  reviewId = id; reviewAfter = after; wall = { edit: null, open: null };
  closeCapture(); hideUndoToast();
  showPage('reviewScreen');
  renderReview();
  placeReview();
  g('reviewScreen').scrollTop = 0;
  g('btnReviewYes').focus({ preventScroll: true });
}
// Desktop: just above the middle of the screen. Set on opening only, so nothing jumps while the wall is edited.
function placeReview() {
  const box = document.querySelector('.review-in');
  box.style.paddingTop = '';
  if (!DESK_MQ.matches) return;
  const used = document.querySelector('.review-cols').getBoundingClientRect().bottom - g('btnReviewBack').getBoundingClientRect().top;
  box.style.paddingTop = Math.max(24, Math.round((innerHeight - used) * .42)) + 'px';
}
function closeReview() {
  if (reviewId === null) return;
  reviewId = reviewAfter = null; wall = { edit: null, open: null };
  hidePage('reviewScreen');
  render();
}

function renderReview() {
  const t = byId(reviewId);
  if (!t || t.done) return closeReview();          // finished or removed on another device
  if (typingIn('stepInput')) return;   // don't redraw under the user's fingers
  g('reviewName').textContent = t.name;
  g('reviewLine').textContent = REVIEW_LINE(t.planned.length);
  g('reviewWall').innerHTML = (wall.edit === 'add'
      ? `<div class="st st-plan is-editing"><input id="stepInput" type="text" maxlength="200" placeholder="${REVIEW_ADD_PH}" aria-label="${REVIEW_ADD_PH}" enterkeyhint="done">
         <span class="st-acts">${stepBtn('st-save', '', STEP_ADD, 'is-main')}${stepBtn('st-cancel', '', STEP_CANCEL)}</span></div>`
      : `<button class="st-new" data-action="st-add">${REVIEW_ADD}</button>`) + wallRows(t, 'review');
}

function confirmReview() {
  const id = reviewId, after = reviewAfter; if (!byId(id)) return closeReview();
  if (g('stepInput')?.value.trim()) wallAct('st-save');   // a correction still being typed is kept
  markDone(id);
  closeReview();
  openFinish(id, after);
}

// The wall is decoration: the mode's colour, its tint, and a few bricks of the three axes
const WALL_COLORS = ['--m-tint', '--teal', '--m-bg', '--orange', '--m-bg', '--m-bg', '--lime', '--m-tint', '--m-bg', '--m-bg', '--orange', '--teal', '--m-bg'];
const WALL_WIDTHS = [118, 194, 156, 96, 142, 118, 224, 128, 172];
function wallHtml(rows, fromBlock) {
  const unit = DESK_MQ.matches ? 1.25 : .8;
  let c = 0, html = '';
  for (let r = 0; r < rows; r++) {
    let x = -((r * 57) % 90) * unit, cells = '';
    for (let k = 0; x < innerWidth; k++, c++) {
      const w = WALL_WIDTHS[(k + r * 4) % WALL_WIDTHS.length] * unit;
      cells += `<i style="width:${w.toFixed()}px;background:var(${WALL_COLORS[c % WALL_COLORS.length]});animation-delay:${((fromBlock ? rows - 1 - r : 0) * 70 + (k * 47) % 160 + 120)}ms"></i>`;
      x += w + 4;
    }
    html += `<div style="margin-left:${-((r * 57) % 90) * unit}px">${cells}</div>`;
  }
  return html;
}

function openFinish(id, after = null) {
  const t = byId(id); if (!t) return;
  finishId = id; finishAfter = after;
  hideUndoToast();
  g('finishName').textContent  = t.name;
  g('finishFacts').textContent = FINISH_FACTS(Math.floor((t.doneAt - t.createdAt) / DAY_MS), t.bricks.length);
  g('finishWallTop').innerHTML = wallHtml(Math.ceil(innerHeight / (DESK_MQ.matches ? 76 : 52)), true);
  g('finishWallLow').innerHTML = wallHtml(1, false);
  showPage('finishScreen');
  g('btnFinishBack').focus({ preventScroll: true });
}
function closeFinish() {
  if (finishId === null) return;
  const id = finishId, after = finishAfter, t = byId(id);
  finishId = finishAfter = null;
  hidePage('finishScreen');
  render();
  if (after) after();
  else document.querySelector('#home .lead-go')?.focus({ preventScroll: true });
  if (t?.done) showUndoToast(TICKED(t.name), () => undoDone(id));
}

// ─── DELEGATED EVENT DISPATCHER ─────────────────────────────────────────────
// Handles clicks on data-action elements generated inside HTML strings.
// Removes the need for global inline onclick= attributes on cards and modals.

document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const id     = el.dataset.id !== undefined ? el.dataset.id : null;   // ids are uuid strings since v26.2
  switch (action) {
    case 'open-task':        e.stopPropagation(); openTask(id);             break;
    case 'toggle-done':      e.stopPropagation(); finishTask(id);           break;
    case 'st-edit': case 'st-add': case 'st-open': case 'st-save': case 'st-cancel': case 'st-tick': case 'st-untick': case 'st-drop': case 'st-remove':
      e.stopPropagation(); wallAct(action, id); break;
    case 'task-rename':      startRename();                                 break;
    case 'rate-rename':      renameRate();                                  break;
    case 'task-start':       taskAsk = true; renderTask(); g('taskGo').querySelector('.times button').focus(); break;
    case 'task-ask-cancel':  taskAsk = false; renderTask(); g('taskGo').querySelector('button').focus();       break;
    case 'task-time':        taskStart(+el.dataset.mins, id);               break;
    case 'task-finish':      finishTask(activeId, 'panel');                 break;
    case 'select-search':    selectSearchResult(id);                        break;
    case 'open-trophy':      openTrophy(id);                                break;
    case 'reopen-from-done': e.stopPropagation(); reopenFromDone(id);       break;
    case 'set-mode':         setMode(el.dataset.mode);                      break;
    case 'hero-start':       e.stopPropagation(); heroShowPicker(id);       break;
    case 'hero-pick-dur':    e.stopPropagation(); heroPickDuration(parseInt(el.dataset.mins)); break;
    case 'hero-pick-cancel': e.stopPropagation(); heroHidePicker();         break;
    case 'open-rating':      e.stopPropagation(); openRating(id);           break;
    case 'db-rate':          dbRate(id, +el.dataset.u);                     break;
    case 'db-done':          dbDone(id);                                    break;
    case 'db-letgo':         dbLetGo(id);                                   break;
    case 'db-seeall':        dbSeeAll = !dbSeeAll; renderDriftBox();        break;
    case 'db-close':         closeDriftBox();                               break;
    case 'open-capture':     openCapture();                                 break;
    case 'timer-stop':       timerStop(false);                              break;
  }
});

// ─── SEARCH ──────────────────────────────────────────────────────────────────

function openSearch() {
  searchActive=true; searchSelectedIdx=-1;
  g('searchOverlay').classList.add('open');
  const inp=g('searchInput'); inp.value=''; renderSearch(); setTimeout(()=>inp.focus(),30);
}

function closeSearch() { searchActive=false; g('searchOverlay').classList.remove('open'); g('searchInput').value=''; }
function maybeCloseSearch(e) { if (e.target===g('searchOverlay')) closeSearch(); }

function highlight(text, q) {
  if (!q) return text;
  return text.replace(new RegExp('('+q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+')', 'gi'), '<mark>$1</mark>');
}

function searchKeydown(e) {
  const items=document.querySelectorAll('.search-result');
  if      (e.key==='ArrowDown') { e.preventDefault(); searchSelectedIdx=Math.min(searchSelectedIdx+1,items.length-1); }
  else if (e.key==='ArrowUp')   { e.preventDefault(); searchSelectedIdx=Math.max(searchSelectedIdx-1,0); }
  else if (e.key==='Enter')  { e.preventDefault(); const t=searchSelectedIdx>=0?searchResults[searchSelectedIdx]:searchResults.length===1?searchResults[0]:null; if (t) selectSearchResult(t.id); return; }
  items.forEach((el,i)=>el.classList.toggle('active',i===searchSelectedIdx));
  if (items[searchSelectedIdx]) items[searchSelectedIdx].scrollIntoView({block:'nearest'});
}

function selectSearchResult(id) { closeSearch(); const t = byId(id); if (t?.done) openTrophy(id); else openTask(id); }

const ratingWords = t => [IMP_WORDS[t.i], URG_WORDS[t.u].toLowerCase(), SIM_WORDS[t.s].toLowerCase()].join(', ');

let _searchTimer = null;
function renderSearch() {
  clearTimeout(_searchTimer);
  _searchTimer = setTimeout(_doSearch, 120);
}

function _doSearch() {
  const q=g('searchInput').value.trim().toLowerCase(), el=g('searchResults');
  searchSelectedIdx=-1;
  if (!q) { searchResults=[]; el.innerHTML=`<div class="search-empty">${SEARCH_HINT}</div>`; return; }
  const scored=tasks.map(t => {
    const nm=t.name.toLowerCase().includes(q);
    const no=(t.note||'').toLowerCase().includes(q);
    const bk=[...(t.bricks||[]),...(t.planned||[])].some(b=>(b.text||'').toLowerCase().includes(q));
    if (!nm&&!no&&!bk) return null;
    return { t, rank:nm?0:no?1:2, nm, no, bk };
  }).filter(Boolean).sort((a,b)=>a.rank-b.rank||b.t.sc-a.t.sc);
  searchResults=scored.map(s=>s.t);
  if (!scored.length) {
    el.innerHTML=`<div class="search-empty">${SEARCH_NONE(esc(q))}</div>`;
    return;
  }
  el.innerHTML=scored.map(({t,nm,no,bk})=>{
    let mc='';
    if (!nm&&no&&t.note)     { const i=t.note.toLowerCase().indexOf(q); mc=`${SEARCH_IN.note}: ${t.note.slice(Math.max(0,i-20),i+40).trim()}`; }
    else if (!nm&&bk) { const b=[...(t.bricks||[]),...(t.planned||[])].find(b=>(b.text||'').toLowerCase().includes(q)); if (b?.text) mc=`${SEARCH_IN.step}: ${b.text.slice(0,50)}`; }
    return `<div class="search-result${t.done?' sr-done':''}" data-action="select-search" data-id="${t.id}">
      <div class="sr-body">
        <div class="sr-name">${nm?highlight(esc(t.name),esc(q)):esc(t.name)}</div>
        <div class="sr-meta">${t.done ? SEARCH_DONE : ratingWords(t)}</div>
        ${mc?`<div class="sr-match-context">${highlight(esc(mc),esc(q))}</div>`:''}
      </div>
    </div>`;
  }).join('');
}

// ─── NAVIGATION ──────────────────────────────────────────────────────────────

document.addEventListener('keydown', e => {
  const inInput=['INPUT','TEXTAREA'].includes(document.activeElement.tagName);
  if (e.key==='Enter' && typingIn('stepInput')) { e.preventDefault(); wallAct('st-save'); return; }
  if (e.key==='Enter' && rate && !landing_ && document.activeElement.matches('#rateAxes input')) { e.preventDefault(); rateGo(); return; }
  if (e.key==='Escape') {
    if (finishId !== null) { closeFinish(); return; }
    if (reviewId !== null) { if (wall.edit) wallAct('st-cancel'); else closeReview(); return; }
    if (landing_) { landBack(); return; }
    if (rate) { rateBack(); return; }
    if (captureOpen) { closeCapture(); return; }
    if (activeId) {
      if (wall.edit || wall.open) wallAct('st-cancel');
      else if (tune) { tune = null; renderTask(); g('btnTaskRate').focus({ preventScroll: true }); }
      else if (taskAsk) { taskAsk = false; renderTask(); g('taskGo').querySelector('button').focus(); }
      else closeTask();
      return;
    }
    // Overlay-level Escape is handled by capture-phase listeners on each overlay.
    // This fallback covers non-overlay layers only.
    if (driftBoxIsOpen()) { closeDriftBox(); return; }
    if (!g('tidyPop').classList.contains('hidden')) { closeTidy(); g('btnTidy').focus(); return; }
    if (menuEl.open) { menuEl.open = false; menuEl.querySelector('summary').focus(); return; }
    if (allIsOpen()) closeAll();
    return;
  }
  if (inInput || fullScreenOpen() || !g('welcome').classList.contains('hidden')) return;
  if ((e.key==='n'||e.key==='N')&&!doneModalOpen&&!trophyTaskId) {
    e.preventDefault();
    openCapture();
  }
  if (e.key==='/'&&!doneModalOpen&&!trophyTaskId&&!searchActive) { e.preventDefault(); openSearch(); }
});

// ─── STATIC EVENT LISTENERS ──────────────────────────────────────────────────
try {

// ── Escape capture — each overlay closes only itself, topmost wins ──
onEscapeCapture('timerModalOverlay', () => closeModal('timerModalOverlay'));
onEscapeCapture('confirmOverlay',    () => closeModal('confirmOverlay'));
onEscapeCapture('searchOverlay',     closeSearch);
onEscapeCapture('driftBoxOverlay',   closeDriftBox);
onEscapeCapture('trophyOverlay',     closeTrophy);
onEscapeCapture('doneModalOverlay',  closeDoneModal);

// Header
g('btnSearch').addEventListener('click', openSearch);
g('btnHomeSearch').addEventListener('click', openSearch);
g('btnLogo').addEventListener('click', () => setMode('balanced'));
g('btnRateBack').addEventListener('click', rateBack);
g('btnRateGo').addEventListener('click', rateGo);
g('btnRateSkip').addEventListener('click', rateSkip);
g('btnRateLetGo').addEventListener('click', rateLetGo);
g('btnLandBack').addEventListener('click', landBack);
g('btnLandOk').addEventListener('click', landOk);
g('btnTaskBack').addEventListener('click', closeTask);
g('btnTaskRate').addEventListener('click', toggleTune);
g('btnTaskLetGo').addEventListener('click', () => letGo(activeId));
g('taskNote').addEventListener('blur', () => { commitNote(); renderMain(); });
g('planForm').addEventListener('submit', e => { e.preventDefault(); planStep(); });
buildAxes('rateAxes', ratePick);
buildAxes('taskAxes', saveTune);
g('btnReviewBack').addEventListener('click', closeReview);
g('btnReviewYes').addEventListener('click', confirmReview);
g('btnFinishBack').addEventListener('click', closeFinish);
g('btnExport').addEventListener('click', exportData);
g('btnReset').addEventListener('click', () => { mmConfirm(RESET_CONFIRM, clearSave); });
g('importInput').addEventListener('change', importData);

// Top bar and Everything else
g('btnTidy').addEventListener('click', openTidy);
g('btnTidyNew').addEventListener('click',  () => { closeTidy(); openTriage(); });
g('btnTidyLook').addEventListener('click', () => { closeTidy(); openDriftBox(); });
g('btnAdd').addEventListener('click', () => captureOpen ? closeCapture() : openCapture());
g('btnAll').addEventListener('click', () => openAll());
g('btnAllBack').addEventListener('click', closeAll);
g('btnAllDone').addEventListener('click', openDoneModal);
// A click elsewhere closes what is open in the top bar
document.addEventListener('click', e => {
  if (!e.target.closest('.tidy')) closeTidy();
  if (menuEl.open && !e.target.closest('.hdr-more, .confirm-overlay')) menuEl.open = false;
});
// Drift box panel + undo toast
g('driftBoxOverlay').addEventListener('click', maybeCloseDriftBox);
g('btnDriftBoxClose').addEventListener('click', closeDriftBox);
g('btnUndo').addEventListener('click', runUndo);

// Search overlay
g('searchOverlay').addEventListener('click', maybeCloseSearch);

// Done modal
g('doneModalOverlay').addEventListener('click', maybeDoneClose);
g('btnDoneClose').addEventListener('click', closeDoneModal);

// Trophy panel
g('trophyOverlay').addEventListener('click', maybeTrophyClose);
g('btnTrophyClose').addEventListener('click', closeTrophy);
g('btnTrophyReopen').addEventListener('click', reopenFromTrophy);

// Clock bar
g('btnClockOpen').addEventListener('click', () => { if (timerTaskId) openTask(timerTaskId); });
g('btnClockPause').addEventListener('click', timerPauseToggle);
g('btnClockStop').addEventListener('click', () => timerStop(false));

} catch(err) { console.error('[MM] Listener setup failed:', err); }

// ─── QUICK CAPTURE (spec §4.1) ────────────────────────────────────────────────
// One task at a time: Enter saves it to New and goes back to where you were.

const quickInput = g('quickInput');
const typedName  = () => quickInput.value.replace(/\s+/g, ' ').trim();

function openCapture() {
  captureOpen = true;
  hideUndoToast();
  showPage('captureRow');
  g('btnAdd').setAttribute('aria-expanded', 'true');
  paintCapture();
  quickInput.focus();   // straight away: phones only show the keyboard right after the tap
  quickInput.setSelectionRange(quickInput.value.length, quickInput.value.length);
}
function closeCapture() {
  if (!captureOpen) return;
  captureOpen = false;
  quickInput.blur();
  hidePage('captureRow');
  g('btnAdd').setAttribute('aria-expanded', 'false');
}
// The text shrinks as it gets longer; the buttons wait for a word
function paintCapture() {
  const empty = !typedName();
  g('btnCaptureInbox').disabled = g('btnCaptureRate').disabled = empty;
  const max = DESK_MQ.matches ? 56 : 48;
  let px = max;
  do quickInput.style.fontSize = px + 'px'; while (quickInput.scrollHeight > quickInput.clientHeight + 2 && (px -= 2) >= 22);
}
function quickCapture() {
  const name = typedName(); if (!name) return;
  const item = { id: uid(), name, capturedAt: Date.now() };
  inbox.push(item);
  quickInput.value = ''; save(); renderTidy(); closeCapture();
  g('btnAdd').focus({ preventScroll: true });
  showUndoToast(CAP_SAVED, () => { inbox = inbox.filter(x => x.id !== item.id); save(); renderTidy(); });
}
function captureRateNow() {
  const name = typedName(); if (!name) return quickInput.focus();
  closeCapture();
  openRate({ name });
}
quickInput.addEventListener('input', paintCapture);
quickInput.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  if (e.shiftKey) captureRateNow(); else quickCapture();
});
g('btnCaptureInbox').addEventListener('click', quickCapture);
g('btnCaptureRate').addEventListener('click', captureRateNow);
g('btnCaptureClose').addEventListener('click', closeCapture);
g('captureRow').addEventListener('mousedown', e => { if (e.target === g('captureRow')) closeCapture(); });
// Phone: stay above the keyboard, which covers the page instead of shrinking it
function fitCapture() {
  const vv = window.visualViewport, box = g('captureBox'), phone = !DESK_MQ.matches && vv;
  box.style.height = phone ? vv.height - g('clockBar').offsetHeight + 'px' : ''; box.style.transform = phone ? `translateY(${vv.offsetTop}px)` : '';
  if (captureOpen) paintCapture();
}
window.visualViewport?.addEventListener('resize', fitCapture);
window.visualViewport?.addEventListener('scroll', fitCapture);
fitCapture();

// Phone ↔ desktop: ticks, scores and badges change place
DESK_MQ.addEventListener('change', () => { render(); fitScreen(); fitCapture(); });

// ─── BOOT ────────────────────────────────────────────────────────────────────

// Words that never change
const put = (id, text) => { g(id).textContent = text; };
put('tidyLabel', TIDY_LABEL); put('addLabel', NEW_TASK); put('appVersion', `${APP_NAME} ${APP_VERSION}`);
put('allTitle', ALL_TITLE); put('allBackLabel', ALL_BACK); put('allTasksTitle', ALL_TASKS); put('btnSearch', SEARCH_OPEN);
put('btnClockStop', SESSION_STOP); g('clockBar').setAttribute('aria-label', SESSION_ARIA);
g('btnAdd').setAttribute('aria-label', NEW_TASK);
g('searchInput').placeholder = SEARCH_HINT;
put('capLabel', CAP_LABEL); put('capSaveLabel', CAP_SAVE); put('capRateLabel', CAP_RATE); put('capRateKeys', CAP_RATE_KEYS);
quickInput.placeholder = CAP_PH; g('btnCaptureClose').setAttribute('aria-label', CAP_CLOSE);
put('btnRateSkip', RATE_SKIP); put('btnRateLetGo', LET_GO); put('btnLandOk', LAND_OK); put('btnTaskLetGo', LET_GO);
put('taskRateTitle', TASK_RATING); put('taskNoteLabel', TASK_NOTE); put('btnPlanAdd', STEP_ADD);
g('taskNote').placeholder = TASK_NOTE_PH;
['btnRateBack', 'btnLandBack'].forEach(id => g(id).setAttribute('aria-label', RATE_BACK)); g('btnTaskBack').setAttribute('aria-label', TASK_BACK);
document.querySelectorAll('[data-score-label]').forEach(el => { el.textContent = SCORE_LABEL; });
document.querySelectorAll('[data-blueprint]').forEach(el => { el.textContent = BLUEPRINT; });
put('reviewBackLabel', REVIEW_BACK); put('btnReviewYes', REVIEW_YES); put('finishTitle', FINISH_TITLE); put('btnFinishBack', FINISH_BACK);
g('btnHomeSearch').setAttribute('aria-label', SEARCH_OPEN); g('btnLogo').setAttribute('aria-label', LOGO_ARIA); g('menuBtn').setAttribute('aria-label', MENU_ARIA);
buildModes();
window.addEventListener('resize', () => { fitScreen(); if (reviewId !== null) placeReview(); });
document.fonts.ready.then(fitScreen);
// The account line or Can't wait can appear later and take some of number 1's room
new ResizeObserver(() => { if (DESK_MQ.matches) fitLead(); }).observe(g('heroSlot'));
// "Moved forward today." stops at midnight, and ratings pass their horizon, even if the app stays open
let shownDay = new Date().toDateString();
setInterval(() => { const d = new Date().toDateString(); if (d !== shownDay) { shownDay = d; render(); } }, 30000);

load();
rebuildTaskMap();

// A new device starts empty: sync.js shows the welcome screen (no demo tasks since v26.2)
document.body.dataset.mode = currentMode;   // every launch starts in Balanced
fitScreen();
render();
timerRestore();
if (typeof Sync !== 'undefined') Sync.start();   // v26.2 — no-op when not signed in


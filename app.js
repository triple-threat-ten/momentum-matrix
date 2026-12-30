// app.js — DOM, rendering, events, state. Depends on logic.js + storage.js.


// ─── STATE ───────────────────────────────────────────────────────────────────

let tasks = [], inbox = [];
let activeId = null, addingBrick = false, expandedBrickId = null;
let panelMode = 'view'; // 'view' | 'create' | 'triage'
let panelTriageQueue = [], panelTriageIdx = 0;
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

const SLIDERS_EDIT = { impId:'eImp', urgId:'eUrg', simId:'eSim', impWord:'eImpWord', urgWord:'eUrgWord', simWord:'eSimWord', impDim:'eimp', urgDim:'eurg', simDim:'esim' };

// Score orb rendering geometry
const ORB_RING_R = 44;
const ORB_CIRC   = 2 * Math.PI * ORB_RING_R;
const ORB_MIN_R  = 8;
const ORB_MAX_R  = 38;

// IMP_WORDS, URG_WORDS, SIM_WORDS, TIER_UI, TIER_HEX, tierUI → copy.js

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
// ─── SCORE ORB ───────────────────────────────────────────────────────────────

function renderOrb(ids, sc, tierKey) {
  const frac = sc / 100, col = TIER_HEX[tierKey] || '#6366F1';
  const c = g(ids.circle); if (!c) return;
  c.setAttribute('r',       (ORB_MIN_R + (ORB_MAX_R - ORB_MIN_R) * frac).toFixed(1));
  c.setAttribute('fill',    col);
  c.setAttribute('opacity', (0.12 + 0.18 * frac).toFixed(2));
  const r = g(ids.ring);
  r.setAttribute('stroke-dashoffset', (ORB_CIRC * (1 - frac)).toFixed(1));
  r.setAttribute('stroke', col);
  const n = g(ids.num);
  n.setAttribute('font-size', 20 + Math.round(14 * frac));
  n.setAttribute('fill', sc > 0 ? col : '#8B90A0');
  n.textContent = sc > 0 ? sc : '—';
}

function updatePanelOrb(sc, k)  { renderOrb({ circle:'pOrbCircle',     ring:'pOrbRing',     num:'pOrbNum'     }, sc, k); }

// ─── SLIDERS ─────────────────────────────────────────────────────────────────

function paintTrack(id, v, color) {
  const el = g(id); if (!el) return;
  const pct = ((v-1)/3)*100;
  el.style.background = `linear-gradient(to right,${color} 0%,${color} ${pct}%,var(--border2) ${pct}%,var(--border2) 100%)`;
  el.style.setProperty('--thumb-color', color);
}

function highlightTicks(dim, v, color) {
  document.querySelectorAll(`.cslider-tick[data-dim="${dim}"]`).forEach(t => {
    const on = +t.dataset.val === v;
    t.classList.toggle('active', on); t.style.color = on ? color : '';
  });
}

function paintSliders(cfg, i, u, s) {
  if (cfg === SLIDERS_EDIT) paintSegments(i, u, s);
  [[cfg.impId,i,'var(--fire)',    cfg.impWord,IMP_WORDS,cfg.impDim],
   [cfg.urgId,u,'var(--activate)',cfg.urgWord,URG_WORDS,cfg.urgDim],
   [cfg.simId,s,'var(--latent)',  cfg.simWord,SIM_WORDS,cfg.simDim],
  ].forEach(([id,val,color,wordId,words,dim]) => {
    const el = g(id); if (el) el.value = val;
    paintTrack(id, val, color);
    const w = g(wordId); if (w) w.textContent = words[val];
    highlightTicks(dim, val, color);
  });
}

// ─── TEXTAREAS ───────────────────────────────────────────────────────────────

function autoResize(el) { el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; }

// ─── CREATE / TRIAGE VIA PANEL ───────────────────────────────────────────────

function _panelCreateDefaults() {
  const sc = calcScore(2, 2, 3), tier = getTier(sc);
  updatePanelOrb(sc, tier.key);
  g('pTier').textContent = tierUI(tier.key).label; g('pTier').style.color = tierUI(tier.key).color;
  g('pNudge').textContent = tierUI(tier.key).nudge;
  g('eImp').value = 2; g('eUrg').value = 2; g('eSim').value = 3;
  g('eImpWord').textContent = IMP_WORDS[2]; g('eUrgWord').textContent = URG_WORDS[2]; g('eSimWord').textContent = SIM_WORDS[3];
  paintTrack('eImp', 2, 'var(--fire)'); paintTrack('eUrg', 2, 'var(--activate)'); paintTrack('eSim', 3, 'var(--latent)');
  highlightTicks('eimp', 2, 'var(--fire)'); highlightTicks('eurg', 2, 'var(--activate)'); highlightTicks('esim', 3, 'var(--latent)');
  g('pScoreBar').classList.remove('visible');
  g('pFormulaHint').classList.remove('visible');
  g('pCtxProgress').classList.add('hidden');   // no bricks before the task exists
  g('panelMenuWrap').classList.add('hidden');
}

function _panelCreateResetTabs() {
  if (activePanelTab) {
    const prev = g('pTab' + cap(activePanelTab)); if (prev) prev.classList.add('hidden');
    const btn  = g('pCtx' + cap(activePanelTab)); if (btn)  btn.setAttribute('aria-pressed','false');
    activePanelTab = null;
  }
}

function openPanelCreate(name) {
  panelMode = 'create'; activeId = null; addingBrick = false;
  _panelCreateResetTabs();
  _panelCreateDefaults();
  const noteEl = g('pNote'); noteEl.value = ''; noteEl.style.height = 'auto';
  const nameEl = g('pNameInput'); nameEl.value = name || ''; setTimeout(() => autoResize(nameEl), 0);
  g('panelTriageBar').classList.add('hidden');
  g('btnPanelTriageSkip').classList.remove('hidden');
  g('btnPanelTriageDel').classList.add('hidden');
  g('btnPanelCreateDel').classList.remove('hidden');
  pfShow('create');
  openModal('overlay');
  openPanelTab('score');
  setTimeout(() => { const el = g('pNameInput'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }, 60);
}

function openTriage() {
  if (!inbox.length) return;
  panelTriageQueue = [...inbox]; panelTriageIdx = 0;
  _openPanelTriageCard();
}

function openTriageFor(id) {
  const item = inbox.find(t => t.id === id); if (!item) return;
  panelTriageQueue = [item, ...inbox.filter(t => t.id !== id)]; panelTriageIdx = 0;
  _openPanelTriageCard();
}

function _openPanelTriageCard() {
  const item = panelTriageQueue[panelTriageIdx]; if (!item) { closePanel(); renderInbox(); return; }
  panelMode = 'triage'; activeId = null; addingBrick = false;
  _panelCreateResetTabs();
  _panelCreateDefaults();
  const nameEl = g('pNameInput'); nameEl.value = item.name; setTimeout(() => autoResize(nameEl), 0);
  const noteEl = g('pNote'); noteEl.value = item.note || ''; setTimeout(() => autoResize(noteEl), 0);
  g('panelTriageBar').classList.remove('hidden');
  g('panelTriageProgress').textContent = panelTriageQueue.length > 1 ? `${panelTriageIdx + 1} of ${panelTriageQueue.length}` : '';
  g('panelTriageAge').textContent = TRIAGE_CAPTURED(fmtAgo(item.capturedAt));
  g('btnPanelTriageSkip').classList.remove('hidden');
  g('btnPanelTriageDel').classList.remove('hidden');
  g('btnPanelCreateDel').classList.add('hidden');
  pfShow('create');
  openModal('overlay');
  openPanelTab('score');
  setTimeout(() => { const el = g('pNameInput'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }, 60);
}

// v26.2: after a sync, drop queue entries another device already triaged or deleted.
// If the open card is one of them, move on, so it can't be added a second time.
function triageAfterMerge() {
  if (panelMode !== 'triage') return;
  const current = panelTriageQueue[panelTriageIdx];
  panelTriageQueue = panelTriageQueue.map(q => inbox.find(t => t.id === q.id)).filter(Boolean);
  const idx = current ? panelTriageQueue.findIndex(q => q.id === current.id) : -1;
  if (idx >= 0) {
    panelTriageIdx = idx;
    g('panelTriageProgress').textContent = panelTriageQueue.length > 1 ? `${idx + 1} of ${panelTriageQueue.length}` : '';
    return;
  }
  showStorageToast(TRIAGE_HANDLED_ELSEWHERE);
  if (panelTriageQueue.length) { panelTriageIdx = Math.min(panelTriageIdx, panelTriageQueue.length - 1); _openPanelTriageCard(); }
  else closePanel();
}

function addTaskFromPanel() {
  const name = (g('pNameInput').value || '').trim(); if (!name) { g('pNameInput').focus(); return; }
  const i = +g('eImp').value, u = +g('eUrg').value, s = +g('eSim').value;
  const note = g('pNote').value || '';
  if (panelMode === 'triage') {
    const item = panelTriageQueue[panelTriageIdx]; if (!item) return;
    commitTask(() => {
      tasks.push(makeTask(uid(), name, i, u, s, note, item.capturedAt));   // own id: the inbox row is tombstoned in the cloud (v26.2)
      inbox = inbox.filter(t => t.id !== item.id);
    });
    panelTriageQueue.splice(panelTriageIdx, 1);
    render(); renderInbox();
    if (panelTriageQueue.length) { panelTriageIdx = Math.min(panelTriageIdx, panelTriageQueue.length - 1); _openPanelTriageCard(); }
    else closePanel();
  } else {
    const now = Date.now();
    commitTask(() => tasks.push(makeTask(uid(), name, i, u, s, note, now)));
    g('quickInput').value = '';
    closePanel(); render();
  }
}

function panelTriageSkip() {
  if (panelMode === 'create') {
    const name = (g('pNameInput').value || '').trim();
    if (name) { inbox.push({ id: uid(), name, note: g('pNote').value || '', capturedAt: Date.now() }); save(); }
    closePanel(); renderInbox(); return;
  }
  if (panelTriageQueue.length <= 1) { closePanel(); renderInbox(); return; }
  panelTriageIdx = (panelTriageIdx + 1) % panelTriageQueue.length;
  _openPanelTriageCard();
}

function panelCreateDelete() {
  closePanel();
}

function panelTriageDelete() {
  const item = panelTriageQueue[panelTriageIdx]; if (!item) return;
  inbox = inbox.filter(t => t.id !== item.id); save(); renderInbox();
  panelTriageQueue.splice(panelTriageIdx, 1);
  if (panelTriageQueue.length) { panelTriageIdx = Math.min(panelTriageIdx, panelTriageQueue.length - 1); _openPanelTriageCard(); }
  else closePanel();
}

// ─── TASK CRUD ───────────────────────────────────────────────────────────────

// New tasks start their urgency clock now — also when triaged from an older inbox item (§5.4)
function makeTask(id, name, i, u, s, note, createdAt) {
  const sc = calcScore(i, u, s), now = Date.now();
  return { id, name, i, u, s, sc, tier:getTier(sc), done:false, bricks:[], planned:[], createdAt, urgencySetAt:now,
           urgencyLog:[{ ts:now, from:null, to:u, i, s, bricks:0, via:'new' }], doneAt:null, views:[], edits:[], note };
}

function deleteTask(id) {
  if (timerTaskId === id) timerStopSilent();
  commitTask(() => { tasks = tasks.filter(t => t.id !== id); });
  if (activeId === id) closePanel();
  render();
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

function applyNewScore(id, i, u, s) {
  const t = byId(id); if (!t) return;
  commitTask(() => {
    const now = Date.now();
    t.urgencyLog = nextUrgencyLog(t, { i, u, s }, u === t.u ? 'score' : 'panel', now);   // before the ratings change
    t.i = i; t.u = u; t.s = s; t.sc = calcScore(i, u, s); t.tier = getTier(t.sc);
    t.urgencySetAt = now;
    if (!t.edits) t.edits = []; t.edits.push(Date.now());
  });
  render();
}

// ─── BRICKS ──────────────────────────────────────────────────────────────────

function addBrick(id, text) {
  const t = byId(id); if (!t || !text?.trim()) return;
  commitTask(() => t.bricks.push({ id:Date.now() + Math.random(), text:text.trim(), ts:Date.now() }));
  addingBrick = false;
  renderMain();
  openPanel(id);
}

function deleteBrick(taskId, brickId) {
  const t = byId(taskId); if (!t) return;
  commitTask(() => { t.bricks = t.bricks.filter(b => String(b.id) !== String(brickId)); });
  renderMain();
  openPanel(taskId);
}

function addPlanned(taskId, text) {
  text = text.trim(); if (!text) return;
  const t = byId(taskId); if (!t) return;
  commitTask(() => { t.planned.push({ id: Date.now() + Math.random(), text }); });
  renderPanelContent(taskId);
}

function deletePlanned(taskId, plannedId) {
  const t = byId(taskId); if (!t) return;
  commitTask(() => { t.planned = t.planned.filter(p => String(p.id) !== String(plannedId)); });
  renderPanelContent(taskId);
}

function promotePlanned(taskId, plannedId) {
  const t = byId(taskId); if (!t) return;
  const item = t.planned.find(p => String(p.id) === String(plannedId)); if (!item) return;
  commitTask(() => {
    t.bricks.push({ id: Date.now() + Math.random(), text: item.text, ts: Date.now() });
    t.planned = t.planned.filter(p => String(p.id) !== String(plannedId));
  });
  renderMain();
  renderPanelContent(taskId);
}

// ─── INBOX ───────────────────────────────────────────────────────────────────

function quickCapture() {
  const el = g('quickInput'), name = el.value.trim(); if (!name) return;
  inbox.push({ id:uid(), name, capturedAt:Date.now() });
  el.value = ''; save(); renderInbox();
}

function deleteInboxItem(id) { inbox = inbox.filter(t => t.id !== id); save(); renderInbox(); }

function renderInbox() { renderTidy(); }

// ─── PANEL ACCORDION ─────────────────────────────────────────────────────────

const PANEL_TABS = ['score', 'progress'];
let activePanelTab = null;
const cap = k => k.charAt(0).toUpperCase() + k.slice(1);

function openPanelTab(key) {
  if (activePanelTab === key) {
    g('pTab' + cap(key)).classList.add('hidden');
    g('pCtx' + cap(key)).setAttribute('aria-pressed', 'false');
    activePanelTab = null;
    syncMobilePanel();
    return;
  }
  if (activePanelTab) {
    g('pTab' + cap(activePanelTab)).classList.add('hidden');
    g('pCtx' + cap(activePanelTab)).setAttribute('aria-pressed', 'false');
  }
  activePanelTab = key;
  g('pTab' + cap(key)).classList.remove('hidden');
  g('pCtx' + cap(key)).setAttribute('aria-pressed', 'true');
  syncMobilePanel();
}

function updatePanelCtxBar(t) {
  if (!t) return;
  const sv = g('pCtxScoreVal');    if (sv) sv.textContent = t.sc;
  const bv = g('pCtxProgressVal'); if (bv) bv.textContent = (t.bricks || []).length;
}

// ─── PANEL ───────────────────────────────────────────────────────────────────

function openPanel(id) {
  const keepTab = id === activeId ? activePanelTab : null;   // reopening the same task (e.g. after a brick) keeps its tab
  activeId = id; addingBrick = false; expandedBrickId = null;
  panelMode = 'view';
  g('pCtxProgress').classList.remove('hidden');
  g('panelMenuWrap').classList.remove('hidden');
  g('panelTriageBar').classList.add('hidden');
  // Reset tab state so auto-select always opens fresh
  if (activePanelTab) {
    const prevTab = g('pTab' + cap(activePanelTab)); if (prevTab) prevTab.classList.add('hidden');
    const prevBtn = g('pCtx' + cap(activePanelTab)); if (prevBtn) prevBtn.setAttribute('aria-pressed', 'false');
    activePanelTab = null;
  }
  const t = byId(id); if (t) { if (!t.views) t.views = []; t.views.push(Date.now()); }
  openModal('overlay'); renderPanelContent(id);
  timerSyncFooter(id);  // show running state only if THIS task is timed
  // Auto-open the most informative tab
  // Mobile opens on Rating — the Bricks nudge line leads the way (v26.1)
  const defaultTab = keepTab || (MOBILE_MQ.matches ? 'score' : (t && t.bricks && t.bricks.length > 0 ? 'progress' : 'score'));
  openPanelTab(defaultTab);
}

// Desktop badge "Still “Soon”?": straight to the rating
function openRating(id) { openPanel(id); if (activePanelTab !== 'score') openPanelTab('score'); }

function closePanel() {
  activeId = null; addingBrick = false;
  panelMode = 'view';
  g('pCtxProgress').classList.remove('hidden');
  g('panelMenuWrap').classList.remove('hidden');
  g('panelTriageBar').classList.add('hidden');
  activePanelTab = null;
  PANEL_TABS.forEach(k => {
    const p = g('pTab' + cap(k)); if (p) p.classList.add('hidden');
    const b = g('pCtx' + cap(k)); if (b) b.setAttribute('aria-pressed', 'false');
  });
  pfShow('idle');
  panelMenuClose();
  closeModal('overlay');
}
function maybeClose(e) { if (e.target === g('overlay')) closePanel(); }
function deletePanel() { if (activeId) deleteTask(activeId); }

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
  // Update pause button states in both session card and panel footer
  paintPause();
}
function paintPause() {
  g('pfBtnPause').classList.toggle('pf-btn-pause--paused', timerPaused);
  g('hscBtnPause').textContent = timerPaused ? SESSION_RESUME : SESSION_PAUSE;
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
  const pct = timerDuration > 0
    ? Math.round(((timerDuration - remainingMs) / timerDuration) * 100) : 0;
  // Panel footer ring (circumference 100.5)
  const pfc = g('pfCountdown'); if (pfc) pfc.textContent = label;
  const pfr = g('pfRingFg');
  if (pfr) pfr.style.strokeDashoffset = (100.5 * (1 - pct / 100)).toFixed(1);

  // Session card big countdown
  const hmc = g('hmtCountdown'); if (hmc) hmc.textContent = label;
}

// Sync all surfaces to current timer state
function timerSyncAll() {
  const running = timerTaskId !== null;
  const task = running ? byId(timerTaskId) : null;

  // Session card replaces the #1 card while a block runs (spec §5.6)
  const sessionCard = g('haloSessionCard');
  if (sessionCard) sessionCard.style.display = running ? '' : 'none';
  paintPause();

  if (running && task) {
    const ht = g('hscTask'); if (ht) ht.textContent = task.name;
    if (timerEndsAt) timerRenderCountdown(timerEndsAt - Date.now());
  }

  // Panel footer — only update if panel is open
  if (activeId) timerSyncFooter(activeId);

  // Re-render so the running dot follows the task wherever it appears
  render();
}

// Show correct footer state for currently open task
function timerSyncFooter(taskId) {
  const thisTaskRunning = timerTaskId === taskId;
  pfShow(thisTaskRunning ? 'running' : 'idle');
  if (thisTaskRunning) {
    if (timerEndsAt) timerRenderCountdown(timerEndsAt - Date.now());
  }
  // Highlight last-used duration in idle state
  if (!thisTaskRunning) {
    document.querySelectorAll('.pf-dur').forEach(btn => {
      btn.classList.toggle('pf-dur--last', parseInt(btn.dataset.mins) === timerSelectedMins);
    });
  }
}

function pfShow(state) {
  const ids = { idle:'pfIdle', picking:'pfPicking', running:'pfRunning', create:'pfCreate' };
  Object.entries(ids).forEach(([k, id]) => {
    const el = g(id); if (!el) return;
    el.classList.toggle('pf-state--hidden', k !== state);
  });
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

function renderPanelContent(id) {
  const t = byId(id); if (!t) return;

  updatePanelCtxBar(t);
  updatePanelOrb(t.sc, t.tier.key);
  g('pScoreBar').classList.remove('visible');
  g('pFormulaHint').classList.remove('visible');
  g('pTier').textContent = tierUI(t.tier.key).label; g('pTier').style.color = tierUI(t.tier.key).color;
  g('pNameInput').value  = t.name;
  setTimeout(() => { const el = g('pNameInput'); if (el) autoResize(el); }, 0);
  g('pNudge').textContent = tierUI(t.tier.key).nudge;
  const noteEl = g('pNote'); noteEl.value = t.note || ''; setTimeout(() => autoResize(noteEl), 0);

  paintSliders(SLIDERS_EDIT, t.i, t.u, t.s);
  g('eImp').value = t.i; g('eUrg').value = t.u; g('eSim').value = t.s;

  // Bricks list
  g('pBricksLabel').style.display = '';
  renderBrickList(t);

  // Brick CTA
  const cta = g('pBrickCta');
  if (addingBrick) {
    cta.innerHTML = `<div class="brick-input-row">
      <input class="brick-input" id="brickInp" type="text" placeholder="${BRICK_PLACEHOLDER}" maxlength="120"/>
      <button class="btn-bsave"   id="btnBrickSave">${BRICK_BTN_SAVE}</button>
      <button class="btn-bcancel" id="btnBrickCancel">${BRICK_BTN_CANCEL}</button>
    </div>`;
    const inp = g('brickInp');
    if (inp) {
      inp.addEventListener('keydown', e => {
        if (e.key === 'Enter')  { commitBrick(t.id); }
        if (e.key === 'Escape') { addingBrick = false; renderPanelContent(t.id); }
      });
      setTimeout(() => inp.focus(), 20);
    }
    const btnSave   = g('btnBrickSave');   if (btnSave)   btnSave.addEventListener('click', () => commitBrick(t.id));
    const btnCancel = g('btnBrickCancel'); if (btnCancel) btnCancel.addEventListener('click', () => { addingBrick = false; renderPanelContent(t.id); });
  } else if (t.s >= 3) {
    cta.innerHTML = `<span class="brick-link" id="brickLinkCta">+ ${BRICK_NUDGES_EASY[Math.min(t.bricks.length, BRICK_NUDGES_EASY.length-1)]}</span>`;
    const lnk = g('brickLinkCta'); if (lnk) lnk.addEventListener('click', () => { addingBrick = true; renderPanelContent(t.id); });
  } else {
    const nudge = BRICK_NUDGES_HARD[Math.min(t.bricks.length, BRICK_NUDGES_HARD.length-1)];
    cta.innerHTML = `<div class="brick-cta" id="brickCtaCard">
      <div class="brick-cta-text"><div class="brick-cta-h">${nudge.h}</div><div class="brick-cta-s">${nudge.s}</div></div>
      <button class="btn-drop-brick">${BRICK_BTN_DROP}</button>
    </div>`;
    const card = g('brickCtaCard'); if (card) card.addEventListener('click', () => { addingBrick = true; renderPanelContent(t.id); });
  }

  const sick = !t.done && t.bricks.length >= 5;
  const hEl  = g('pBrickHealth');
  if (sick) hEl.textContent = BRICK_HEALTH_MSG(t.bricks.length);
  hEl.classList.toggle('hidden', !sick);

  // Planned bricks (next steps)
  renderPlanned(t);
  syncMobilePanel();

}

function renderBrickList(t) {
  const el = g('pBrickList'); if (!el) return;
  const bricks = [...t.bricks].reverse(); // newest first
  if (!bricks.length) { el.innerHTML = ''; return; }
  let html = `<ul class="bl-list">`;
  bricks.forEach(b => {
    const isExp = String(b.id) === String(expandedBrickId);
    html += `<li class="bl-row${isExp ? ' bl-expanded' : ''}" data-bid="${b.id}">
      <div class="bl-sq bl-sq-laid"></div>
      <div class="bl-text">${b.text.replace(/</g,'&lt;')}</div>
      <span class="bl-ts">${fmtAgo(b.ts)}</span>
      ${isExp ? `<button class="bl-del" data-bid="${b.id}">Remove</button>` : ''}
    </li>`;
  });
  html += `</ul>`;
  el.innerHTML = html;
  el.querySelectorAll('.bl-row').forEach(row => {
    row.addEventListener('click', e => {
      e.stopPropagation();
      if (e.target.closest('.bl-del')) return;
      const bid = row.dataset.bid;
      expandedBrickId = String(expandedBrickId) === String(bid) ? null : bid;
      renderBrickList(t);
    });
  });
  el.querySelectorAll('.bl-del').forEach(btn => {
    btn.addEventListener('click', e => { e.stopPropagation(); deleteBrick(t.id, btn.dataset.bid); });
  });
}

function renderPlanned(t) {
  const el = g('pPlanned'); if (!el) return;
  const items = t.planned || [];
  let html = '';
  if (items.length) {
    html += `<div class="bl-divider">↓ steps</div><ul class="bl-list bl-steps">`;
    items.forEach(p => {
      html += `<li class="bl-row bl-step-row" data-pid="${p.id}">
        <button class="bl-sq bl-sq-step" data-pid="${p.id}" title="Done — turns into a brick"></button>
        <div class="bl-body">
          <div class="bl-text">${p.text.replace(/</g,'&lt;')}</div>
        </div>
        <button class="bl-step-del" data-pid="${p.id}" title="Remove">×</button>
      </li>`;
    });
    html += `</ul>`;
  }
  html += `<span class="brick-link step-link" id="stepLinkCta">+ What's the next step?</span>
  <div class="step-input-row hidden" id="stepInputRow">
    <input class="brick-input" id="stepInp" type="text" placeholder="What's the next concrete step?" maxlength="120"/>
    <button class="btn-bsave" id="btnStepSave">Add</button>
    <button class="btn-bcancel" id="btnStepCancel">Cancel</button>
  </div>`;
  el.innerHTML = html;

  el.querySelectorAll('.bl-sq-step').forEach(btn => {
    btn.addEventListener('click', e => { e.stopPropagation(); promotePlanned(t.id, btn.dataset.pid); });
  });
  el.querySelectorAll('.bl-step-del').forEach(btn => {
    btn.addEventListener('click', () => deletePlanned(t.id, btn.dataset.pid));
  });

  const cta = g('stepLinkCta'), row = g('stepInputRow'), inp = g('stepInp');
  const btnSave = g('btnStepSave'), btnCancel = g('btnStepCancel');
  if (cta) cta.addEventListener('click', () => { cta.classList.add('hidden'); row.classList.remove('hidden'); setTimeout(() => inp && inp.focus(), 20); });
  const doAdd = () => { if (inp && inp.value.trim()) addPlanned(t.id, inp.value); };
  if (btnSave)   btnSave.addEventListener('click', doAdd);
  if (btnCancel) btnCancel.addEventListener('click', () => { row.classList.add('hidden'); cta.classList.remove('hidden'); });
  if (inp)       inp.addEventListener('keydown', e => { if (e.key === 'Enter') doAdd(); if (e.key === 'Escape') { row.classList.add('hidden'); cta.classList.remove('hidden'); } });
}

function updateEditPreview() {
  const i = +g('eImp').value, u = +g('eUrg').value, s = +g('eSim').value;
  paintSliders(SLIDERS_EDIT, i, u, s);
  if (panelMode === 'create' || panelMode === 'triage') {
    const sc = calcScore(i, u, s), tier = getTier(sc);
    updatePanelOrb(sc, tier.key);
    g('pTier').textContent = tierUI(tier.key).label; g('pTier').style.color = tierUI(tier.key).color;
    g('pNudge').textContent = tierUI(tier.key).nudge;
    syncMobilePanel();
    return;
  }
  const t = byId(activeId); if (!t) return;
  const newSc = calcScore(i, u, s), newTier = getTier(newSc), delta = newSc - t.sc;
  const changed = i !== t.i || u !== t.u || s !== t.s;
  const bar = g('pScoreBar');
  if (changed) {
    g('pScoreFrom').textContent     = t.sc;          g('pScoreFrom').style.color     = tierUI(t.tier.key).color;
    g('pScoreFromTier').textContent = tierUI(t.tier.key).label;   g('pScoreFromTier').style.color = tierUI(t.tier.key).color;
    g('pScoreTo').textContent       = newSc;          g('pScoreTo').style.color       = tierUI(newTier.key).color;
    g('pScoreToTier').textContent   = tierUI(newTier.key).label;  g('pScoreToTier').style.color = tierUI(newTier.key).color;
    const diff = g('pScoreDiff');
    diff.textContent = delta === 0 ? '±0' : delta > 0 ? `+${delta}` : `${delta}`;
    diff.className   = `psb-diff ${delta === 0 ? 'delta-same' : delta > 0 ? 'delta-up' : 'delta-down'}`;
    bar.classList.add('visible');
    const hints = [];
    if (s !== t.s) hints.push(s > t.s ? FORMULA_HINTS.s_up : FORMULA_HINTS.s_down);
    if (i !== t.i) hints.push(i > t.i ? FORMULA_HINTS.i_up : FORMULA_HINTS.i_down);
    if (u !== t.u) hints.push(u > t.u ? FORMULA_HINTS.u_up : FORMULA_HINTS.u_down);
    const hintEl = g('pFormulaHint');
    if (hints.length) { hintEl.textContent = hints[0]; hintEl.classList.add('visible'); } else hintEl.classList.remove('visible');
  } else {
    bar.classList.remove('visible'); g('pFormulaHint').classList.remove('visible');
  }
}

function applyScoreEdit() {
  if (!activeId) return;
  applyNewScore(activeId, +g('eImp').value, +g('eUrg').value, +g('eSim').value);
  renderPanelContent(activeId);
}

function commitNameEdit() {
  const t = byId(activeId); if (!t) return;
  const inp = g('pNameInput'), name = inp?.value.trim();
  if (name && name !== t.name) {
    commitTask(() => { t.name = name; });
    renderMain();
    renderPanelContent(activeId);
  } else if (!name && inp) { inp.value = t.name; autoResize(inp); }
}

function commitNoteEdit() {
  const t = byId(activeId); if (!t) return;
  const el = g('pNote'); if (!el) return;
  if (el.value !== (t.note || '')) {
    commitTask(() => { t.note = el.value; });
    renderMain();
  }
}

function commitBrick(id) {
  const inp = g('brickInp'), text = inp?.value.trim();
  if (!text) {
    if (inp) {
      inp.style.borderColor = 'var(--fire)'; inp.placeholder = BRICK_PLACEHOLDER_ERROR;
      setTimeout(() => { inp.style.borderColor = ''; inp.placeholder = BRICK_PLACEHOLDER; }, 2000);
    }
    return;
  }
  addBrick(id, text);
}

// ─── DONE MODAL ──────────────────────────────────────────────────────────────

function openDoneModal() {
  const done = tasks.filter(t => t.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)); if (!done.length) return;
  doneModalOpen = true;
  const c = CONGRATS[Math.min(Math.floor(done.length / 2), CONGRATS.length - 1)];
  g('doneEmoji').textContent    = c.emoji;
  g('doneCongrats').textContent = c.h;
  g('doneSub').textContent      = `${c.s} · ${done.length} task${done.length > 1 ? 's' : ''} done.`;
  g('doneTaskList').innerHTML   = done.map((t, i) => `
    <div class="done-task-row" style="animation-delay:${i*.04}s">
      <span class="done-task-check">✓</span>
      <span class="done-task-name" data-action="open-trophy" data-id="${t.id}">${esc(t.name)}</span>
      ${t.bricks.length ? `<span class="done-task-bricks">🧱 ${t.bricks.length}</span>` : ''}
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
  g('trSub').textContent = ls > 0 ? TROPHY_SUB_DONE(fmtDuration(ls), t.sc) : TROPHY_SUB_NODONE(t.sc, tierUI(t.tier.key).label);
  g('trKpis').innerHTML = `
    <div class="trophy-kpi"><div class="trophy-kpi-val" style="color:var(--latent)">${ls > 0 ? fmtDuration(ls) : '—'}</div><div class="trophy-kpi-label">${TROPHY_KPI_TIME}</div></div>
    <div class="trophy-kpi"><div class="trophy-kpi-val" style="color:var(--brick)">${t.bricks.length}</div><div class="trophy-kpi-label">${TROPHY_KPI_BRICKS}</div></div>
    <div class="trophy-kpi"><div class="trophy-kpi-val" style="color:${tierUI(t.tier.key).color}">${t.sc}</div><div class="trophy-kpi-label">${TROPHY_KPI_SCORE}</div></div>`;
  const events = [
    { ts:t.createdAt, label:'Created', color:'#8B90A0' },
    ...(t.edits||[]).map(ts => ({ ts, label:'Scored',  color:'#F59E0B' })),
    ...t.bricks.map(b => ({ ts:b.ts, label:b.text.length > 18 ? b.text.slice(0,16)+'…' : b.text, color:'#7C6FF7' })),
    ...(t.doneAt ? [{ ts:t.doneAt, label:'Done ✓', color:'#2DD4BF' }] : []),
  ].sort((a,b) => a.ts - b.ts);
  renderTimeline(events, t.createdAt, t.doneAt || Date.now());
  g('trBricks').innerHTML = !t.bricks.length
    ? `<div class="trophy-no-bricks">${TROPHY_NO_BRICKS}</div>`
    : t.bricks.map(b => `<div class="trophy-brick-row"><span class="trophy-brick-icon">🧱</span><span class="trophy-brick-text">${esc(b.text)}</span><span class="trophy-brick-age">${fmtAgo(b.ts)}</span></div>`).join('');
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
    svg += `<text x="${ev.x}" y="${lY}" text-anchor="middle" font-size="8" font-family="JetBrains Mono,monospace" fill="#8B90A0" letter-spacing="0.04em">${ev.label}</text>`;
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

// "Let it go" deletes straight away, with a 5-second Undo (§9)
function dbLetGo(id) {
  const idx = tasks.findIndex(t => t.id === id); if (idx < 0) return;
  const snapshot = JSON.parse(JSON.stringify(tasks[idx]));
  if (timerTaskId === id) timerStopSilent();
  commitTask(() => { tasks.splice(idx, 1); });
  if (activeId === id) closePanel();
  dbAfterAnswer(id);
  showUndoToast(UNDO_LET_GO(snapshot.name), () => {
    const restored = migrateTask(snapshot);
    commitTask(() => { tasks.splice(Math.min(idx, tasks.length), 0, restored); });
    dbHandled.delete(id); dbReviewed.delete(id);
    if (id === dbIdeaId) dbIdeaSeen = false;
    render();
    if (driftBoxIsOpen()) { renderDriftBox(); dbFocusCard(); }
  });
}

// ─── MOBILE TASK PANEL (v26.1, ≤768px) ───────────────────────────────────────
// Drift box language: segmented buttons instead of sliders, tap saves (with Undo),
// Rating / Bricks tabs, slipping line, and one nudge line toward Bricks. Desktop is unchanged.

const SEG_AXES = { i:['eImp', IMP_WORDS], u:['eUrg', URG_WORDS], s:['eSim', SIM_WORDS] };
// Optional pulsing dot on the Bricks tab. Off by default — test whether the nudge line alone is enough.
const MOBILE_BRICKS_DOT = false;

function buildSegments() {
  Object.entries(SEG_AXES).forEach(([k, [, words]]) => {
    const K = k.toUpperCase();
    g('pSegLbl' + K).textContent = AXIS_NAME[k];
    g('pSeg' + K).innerHTML = [1, 2, 3, 4].map(v =>
      `<button type="button" class="pm-seg-btn" data-axis="${k}" data-v="${v}" role="radio" aria-checked="false">${words[v]}</button>`).join('');
  });
  g('pMTabRating').textContent = PANEL_TAB_RATING;
}

function paintSegments(i, u, s) {
  const vals = { i, u, s };
  document.querySelectorAll('.pm-seg-btn').forEach(b => {
    const on = +b.dataset.v === vals[b.dataset.axis];
    b.classList.toggle('is-current', on);
    b.setAttribute('aria-checked', String(on));
  });
}

// Create / triage: a tap only previews (saved by Add). View: a tap saves, the ring updates, Undo for 5 s.
function segRate(axis, v) {
  if (panelMode !== 'view') { g(SEG_AXES[axis][0]).value = v; updateEditPreview(); return; }
  const t = byId(activeId); if (!t) return;
  const same = t[axis] === v;
  if (same && axis !== 'u') return;           // re-tapping Urgency = "still accurate" → restarts its clock
  const before = { i:t.i, u:t.u, s:t.s, sc:t.sc, tier:t.tier, urgencySetAt:t.urgencySetAt, urgencyLog:t.urgencyLog, edits:[...(t.edits || [])] };
  commitTask(() => {
    if (axis === 'u') {
      const now = Date.now();
      t.urgencyLog = nextUrgencyLog(t, { i:t.i, u:v, s:t.s }, 'panel', now);   // before the rating changes; Undo restores it
      t.urgencySetAt = now;
    }
    t[axis] = v; t.sc = calcScore(t.i, t.u, t.s); t.tier = getTier(t.sc);
    if (!t.edits) t.edits = []; t.edits.push(Date.now());
  });
  render();
  const id = t.id;
  showUndoToast(same ? RATING_CONFIRMED(URG_WORDS[v]) : RATING_SAVED(AXIS_NAME[axis], SEG_AXES[axis][1][v]), () => {
    const x = byId(id); if (!x) return;
    commitTask(() => Object.assign(x, before));
    render();
  });
}

function mobileTab(key) { if (activePanelTab !== key) openPanelTab(key); else syncMobilePanel(); }

// Keeps tabs, slipping line, rating age and the Bricks nudge in step with the panel state.
function syncMobilePanel() {
  const panel = g('panel'); if (!panel) return;
  panel.dataset.mode = panelMode;
  const t = panelMode === 'view' ? byId(activeId) : null;

  g('pMTabBricksLbl').textContent = PANEL_TAB_BRICKS(t ? (t.bricks || []).length : 0);
  [['score', 'pMTabRating'], ['progress', 'pMTabBricks']].forEach(([k, id]) => {
    const on = activePanelTab === k, b = g(id);
    b.classList.toggle('is-on', on); b.setAttribute('aria-selected', String(on));
  });

  const slipping = !!(t && slipLevel(t));
  const age = t && !isDrifted(t) ? RATED_AGO(URG_WORDS[t.u], ratedAgoPhrase(t)) : '';
  const sl = g('pSlipLine');
  sl.textContent = slipping ? age : '';
  sl.classList.toggle('hidden', !slipping);
  // Not slipping: the age stays quiet, under the Urgency control
  const ua = g('pUrgAge');
  ua.textContent = !slipping && age ? age : '';
  ua.classList.toggle('hidden', slipping || !age);

  const kind = !t ? '' : slipping ? 'slip' : t.s <= 2 ? 'hard' : '';
  const nudge = g('pBrickNudge');
  nudge.textContent = kind === 'slip' ? NUDGE_BRICKS_SLIP : kind === 'hard' ? NUDGE_BRICKS_HARD : '';
  nudge.className = 'pm-nudge' + (kind ? ' pm-nudge-' + kind : ' hidden');
  const dot = g('pMTabDot');
  dot.className = 'pm-dot' + (MOBILE_BRICKS_DOT && kind && activePanelTab !== 'progress' ? ' pm-dot-' + kind : ' hidden');
}

buildSegments();
g('pSegWrap').addEventListener('click', e => {
  const b = e.target.closest('.pm-seg-btn'); if (b) segRate(b.dataset.axis, +b.dataset.v);
});
g('pMTabRating').addEventListener('click', () => mobileTab('score'));
g('pMTabBricks').addEventListener('click', () => mobileTab('progress'));
g('pBrickNudge').addEventListener('click', () => mobileTab('progress'));
g('panelHandle').addEventListener('click', closePanel);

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

function render() {
  renderTidy();
  renderMain();
  if (activeId && byId(activeId)) renderPanelContent(activeId);
  if (reviewId) renderReview();
}

// ─── HOME (v27 spec §3) ──────────────────────────────────────────────────────
// Five tasks at most. The mode re-ranks them; everything from number 6 down is one step away.

const MOBILE_MQ = window.matchMedia('(max-width: 768px)');    // old task panel and sheets, until steps 2–4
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
  const box = act && a.closest('#home, #allScreen');
  fn();
  if (!box || document.contains(a)) return;
  [...box.querySelectorAll(`[data-action="${act}"]`)].find(b => b.dataset.id === id)?.focus();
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
    ? `<button class="cant-wait" data-action="open-panel" data-id="${t.id}"><b>${CANT_WAIT}</b><span>${esc(t.name)}</span></button>` : '';
}

const scoreHtml = (t, cls) => `<span class="${cls}" aria-label="${SCORE_ARIA(t.sc)}">${t.sc}</span>`;

// Desktop: the Blueprint sits at the foot of number 1, steps above, bricks below. Pressing it opens the task.
const WALL_MAX = 3;
function blueprintHtml(t) {
  const planned = t.planned || [], bricks = t.bricks || [];
  if (!planned.length && !bricks.length) return '';
  const cell = (text, cls) => `<span class="${cls}">${esc(text || BRICK_BLANK)}</span>`;
  const plus = n => n > 0 ? [`<span class="bp-more">+${n}</span>`] : [];
  const top = [...planned.slice(0, WALL_MAX).map(p => cell(p.text, 'bp-plan')), ...plus(planned.length - WALL_MAX)];
  const low = [...plus(bricks.length - WALL_MAX), ...bricks.slice(-WALL_MAX).map(b => cell(b.text, 'bp-laid'))];
  return `<button class="lead-plan" data-action="open-panel" data-id="${t.id}">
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
         <button class="lead-go" data-action="hero-start" data-id="${t.id}">${HERO_CTA}</button>
         ${DESK_MQ.matches ? `<button class="lead-alt" data-action="toggle-done" data-id="${t.id}" aria-label="${MARK_DONE}: ${esc(t.name)}">${TICK_SVG}${HERO_DONE}</button>` : ''}
       </div>`;
  return `<section class="lead" data-task-id="${t.id}">
    <div class="lead-body">
      <div class="lead-head"><h1 class="lead-name"><button data-action="open-panel" data-id="${t.id}">${esc(t.name)}</button></h1>${scoreHtml(t, 'lead-score')}</div>
      ${movedToday(t) ? `<p class="lead-moved">${MOVED_TODAY}</p>` : ''}
      <p class="lead-said">${saidHtml(t)}${slipBadgeHtml(t)}</p>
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
      <button class="row-name" data-action="open-panel" data-id="${t.id}"><span>${esc(t.name)}</span></button>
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
  const running = timerTaskId !== null;
  // While a session runs, its task takes number 1's place; the others keep their own number
  const leadId = running ? timerTaskId : ranked[0]?.t.id;
  const lead   = byId(leadId);
  const rest   = ranked.filter(x => x.t.id !== leadId).slice(0, HOME_MAX - 1);
  const seen   = new Set([leadId, ...rest.map(x => x.t.id)]);
  const further = ranked.filter(x => !seen.has(x.t.id));
  const ideas   = tasks.filter(t => isDrifted(t)).sort((a, b) => b.sc - a.sc);

  renderModes();
  renderCantWait(further.map(x => x.t));
  g('heroSlot').innerHTML = running ? '' : ranked.length ? leadHtml(ranked[0].t) : emptyHtml();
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
  const el = document.querySelector(timerTaskId !== null ? '#haloSessionCard .lead-name' : '#heroSlot .lead-name');
  if (!el) return;
  const body = el.closest('.lead-body'), desk = DESK_MQ.matches, session = timerTaskId !== null;
  const maxH = desk ? (session ? 200 : 330) : (session ? 110 : 200);
  const pad = parseFloat(getComputedStyle(body).paddingBottom);
  const roomLeft = () => body.offsetTop + body.offsetHeight - pad - (body.lastElementChild.offsetTop + body.lastElementChild.offsetHeight);
  const fits = px => {
    el.style.fontSize = px + 'px';
    return el.scrollWidth <= el.clientWidth && el.offsetHeight <= maxH && (!desk || roomLeft() >= 0);
  };
  el.style.overflowWrap = 'normal';
  let lo = desk ? 28 : 20, hi = session ? (desk ? 60 : 36) : (desk ? 76 : 46);
  if (!fits(hi)) {
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(mid)) lo = mid; else hi = mid; }
    if (!fits(lo)) el.style.overflowWrap = 'anywhere';
  }
}

// Same size on every monitor (F-015): a bigger window only gives more margin.
function fitScreen() { fitLead(); }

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
function openAll() {
  if (allIsOpen()) return;
  g('allScreen').classList.remove('hidden');
  g('home').inert = true;
  renderMain();
  g('allScreen').scrollTop = 0;
  g('btnAllBack').focus({ preventScroll: true });
}
function closeAll() {
  if (!allIsOpen()) return;
  g('allScreen').classList.add('hidden');
  g('home').inert = !g('welcome').classList.contains('hidden');
  fitLead();
  g('btnAll').focus({ preventScroll: true });
}

function renderAll(further, ideas) {
  const nDone = tasks.filter(t => t.done).length;
  g('allOrder').textContent = MODE_UI[currentMode].order;
  g('allTasks').innerHTML = further.length ? rowsHtml(further, 'all') : `<p class="all-none">${ALL_NO_TASKS}</p>`;
  g('allIdeasTitle').textContent = ALL_IDEAS(ideas.length);
  g('allIdeas').innerHTML = ideas.length ? ideas.map(t =>
    `<button class="idea" data-action="open-panel" data-id="${t.id}" data-task-id="${t.id}">${esc(t.name)}</button>`).join('') : `<p class="all-none">${ALL_NO_IDEAS}</p>`;
  g('btnAllDone').textContent = ALL_DONE(nDone);
  g('btnAllDone').classList.toggle('hidden', !nDone);
}

// ─── MENU ────────────────────────────────────────────────────────────────────

const menuEl = document.querySelector('.hdr-more');
function openMenu() { closeAll(); menuEl.open = true; }

// ─── FINISHING A TASK (F-019, spec §6.4) ─────────────────────────────────────
// Review: the Blueprint, to confirm or correct. Every correction is saved at once, so "Not yet" loses nothing.
// Finished: "That's off your mind." on a wall of bricks.

let reviewId = null, reviewAfter = null, reviewEdit = null;   // reviewEdit: id of the item being edited, or 'add'
let finishId = null, finishAfter = null;
const fullScreenOpen = () => reviewId !== null || finishId !== null;

function setBehind(off) {
  g('home').inert = off || allIsOpen() || !g('welcome').classList.contains('hidden');
  g('allScreen').inert = off; g('driftBoxOverlay').inert = off;
}

function openReview(id, after = null) {
  reviewId = id; reviewAfter = after; reviewEdit = null;
  closeCapture(); hideUndoToast();
  g('reviewScreen').classList.remove('hidden');
  setBehind(true);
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
  reviewId = reviewAfter = reviewEdit = null;
  g('reviewScreen').classList.add('hidden');
  setBehind(false);
  renderMain();
}

function reviewItemHtml(x, kind) {
  const act = (a, label, cls = '') => `<button class="rv-btn ${cls}" data-action="${a}" data-id="${esc(x.id)}">${label}</button>`;
  if (reviewEdit === String(x.id)) {
    return `<div class="rv rv-${kind} is-editing">
      <input class="rv-input" id="rvInput" type="text" maxlength="200" value="${esc(x.text || '')}" aria-label="${REVIEW_EDIT}">
      <span class="rv-acts">${act('rv-save', REVIEW_SAVE, 'is-main')}${kind === 'laid' ? act('rv-unlay', REVIEW_UNLAY) + act('rv-remove', REVIEW_REMOVE) : ''}${act('rv-cancel', REVIEW_CANCEL)}</span>
    </div>`;
  }
  return `<div class="rv rv-${kind}"><span class="rv-text">${esc(x.text || BRICK_BLANK)}</span>
    <span class="rv-acts">${kind === 'plan'
      ? act('rv-drop', REVIEW_DROP) + act('rv-edit', REVIEW_EDIT) + act('rv-lay', REVIEW_LAY, 'is-main')
      : act('rv-edit', REVIEW_EDIT)}</span></div>`;
}

function renderReview() {
  const t = byId(reviewId);
  if (!t || t.done) return closeReview();          // finished or removed on another device
  if (document.activeElement?.id === 'rvInput') return;   // don't redraw under the user's fingers
  g('reviewName').textContent = t.name;
  g('reviewLine').textContent = REVIEW_LINE(t.planned.length);
  // One wall: next step just above the last brick laid, oldest brick at the bottom
  g('reviewWall').innerHTML = (reviewEdit === 'add'
      ? `<div class="rv rv-plan is-editing"><input class="rv-input" id="rvInput" type="text" maxlength="200" placeholder="${REVIEW_ADD_PH}" aria-label="${REVIEW_ADD_PH}">
         <span class="rv-acts"><button class="rv-btn is-main" data-action="rv-save">${REVIEW_ADD_BTN}</button><button class="rv-btn" data-action="rv-cancel">${REVIEW_CANCEL}</button></span></div>`
      : `<button class="rv-add" data-action="rv-add">${REVIEW_ADD}</button>`)
    + [...t.planned].reverse().map(p => reviewItemHtml(p, 'plan')).join('')
    + [...t.bricks].reverse().map(b => reviewItemHtml(b, 'laid')).join('');
}
function redrawReview(focusInput) {
  document.activeElement?.blur?.();
  renderReview();
  const el = focusInput ? g('rvInput') : null;
  if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  else if (reviewId !== null) g('btnReviewYes').focus({ preventScroll: true });
}

function reviewAct(action, id) {
  const t = byId(reviewId); if (!t) return;
  const taskId = t.id, same = x => String(x.id) === String(id);
  const newBrick = text => ({ id: Date.now() + Math.random(), text, ts: Date.now() });
  const input = g('rvInput'), typed = input ? input.value.trim() : '';
  const keep = { bricks: [...t.bricks], planned: [...t.planned] };
  const undoable = msg => showUndoToast(msg, () => {
    const x = byId(taskId); if (!x) return;
    commitTask(() => Object.assign(x, keep)); render();
  });
  if (action === 'rv-edit') { reviewEdit = String(id); return redrawReview(true); }
  if (action === 'rv-add')  { reviewEdit = 'add';      return redrawReview(true); }
  if (action === 'rv-save') {
    if (reviewEdit === 'add') { if (typed) commitTask(() => t.bricks.push(newBrick(typed))); }
    else if (typed) commitTask(() => {   // an edited brick keeps its date; empty text keeps the old one
      const change = x => String(x.id) === reviewEdit ? { ...x, text: typed } : x;
      t.bricks = t.bricks.map(change); t.planned = t.planned.map(change);
    });
  }
  if (action === 'rv-lay') commitTask(() => {
    const p = t.planned.find(same); if (!p) return;
    t.planned = t.planned.filter(x => !same(x)); t.bricks.push(newBrick(p.text));
  });
  if (action === 'rv-unlay') commitTask(() => {   // becomes the next step again
    const b = t.bricks.find(same); if (!b) return;
    t.bricks = t.bricks.filter(x => !same(x)); t.planned = [{ id: b.id, text: typed || b.text || BRICK_BLANK }, ...t.planned];
  });
  if (action === 'rv-drop')   { commitTask(() => { t.planned = t.planned.filter(x => !same(x)); }); undoable(REVIEW_DROPPED); }
  if (action === 'rv-remove') { commitTask(() => { t.bricks  = t.bricks.filter(x => !same(x)); });  undoable(REVIEW_REMOVED); }
  reviewEdit = null;
  redrawReview();
}

function confirmReview() {
  const id = reviewId, after = reviewAfter; if (!byId(id)) return closeReview();
  if (g('rvInput')?.value.trim()) reviewAct('rv-save');   // a correction still being typed is kept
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
  g('finishScreen').classList.remove('hidden');
  setBehind(true);
  g('btnFinishBack').focus({ preventScroll: true });
}
function closeFinish() {
  if (finishId === null) return;
  const id = finishId, after = finishAfter, t = byId(id);
  finishId = finishAfter = null;
  g('finishScreen').classList.add('hidden');
  setBehind(false);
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
    case 'open-panel':       e.stopPropagation(); openPanel(id);            break;
    case 'toggle-done':      e.stopPropagation(); finishTask(id);           break;
    case 'rv-edit': case 'rv-add': case 'rv-save': case 'rv-cancel': case 'rv-lay': case 'rv-unlay': case 'rv-drop': case 'rv-remove':
      e.stopPropagation(); reviewAct(action, id); break;
    case 'open-triage-for':      openTriageFor(id);                             break;
    case 'triage-panel-skip':    panelTriageSkip();                             break;
    case 'triage-panel-delete':  panelTriageDelete();                           break;
    case 'create-panel-delete':  panelCreateDelete();                           break;
    case 'delete-inbox':     e.stopPropagation(); deleteInboxItem(id);      break;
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
  else if (e.key==='Enter')  { const t=searchSelectedIdx>=0?searchResults[searchSelectedIdx]:searchResults.length===1?searchResults[0]:null; if (t) selectSearchResult(t.id); return; }
  items.forEach((el,i)=>el.classList.toggle('active',i===searchSelectedIdx));
  if (items[searchSelectedIdx]) items[searchSelectedIdx].scrollIntoView({block:'nearest'});
}

function selectSearchResult(id) { closeSearch(); const t = byId(id); if (t?.done) openTrophy(id); else openPanel(id); }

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
    const bk=(t.bricks||[]).some(b=>(b.text||'').toLowerCase().includes(q));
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
    if (!nm&&no&&t.note)     { const i=t.note.toLowerCase().indexOf(q); mc=`Note: ${t.note.slice(Math.max(0,i-20),i+40).trim()}`; }
    else if (!nm&&bk) { const b=t.bricks.find(b=>(b.text||'').toLowerCase().includes(q)); if (b?.text) mc=`Progress: ${b.text.slice(0,50)}`; }
    return `<div class="search-result${t.done?' sr-done':''}" data-action="select-search" data-id="${t.id}">
      <div class="sr-body">
        <div class="sr-name">${nm?highlight(esc(t.name),esc(q)):esc(t.name)}</div>
        <div class="sr-meta">${t.done ? HERO_DONE : ratingWords(t)}</div>
        ${mc?`<div class="sr-match-context">${highlight(esc(mc),esc(q))}</div>`:''}
      </div>
    </div>`;
  }).join('');
}

// ─── NAVIGATION ──────────────────────────────────────────────────────────────

document.addEventListener('keydown', e => {
  const inInput=['INPUT','TEXTAREA'].includes(document.activeElement.tagName);
  if (e.key==='Enter' && document.activeElement.id === 'rvInput') { e.preventDefault(); reviewAct('rv-save'); return; }
  if (e.key==='Escape') {
    if (finishId !== null) { closeFinish(); return; }
    if (reviewId !== null) { if (reviewEdit) reviewAct('rv-cancel'); else closeReview(); return; }
    // Overlay-level Escape is handled by capture-phase listeners on each overlay.
    // This fallback covers non-overlay layers only.
    if (driftBoxIsOpen()) { closeDriftBox(); return; }
    if (captureOpen) { closeCapture(); return; }
    if (!g('tidyPop').classList.contains('hidden')) { closeTidy(); g('btnTidy').focus(); return; }
    if (menuEl.open) { menuEl.open = false; menuEl.querySelector('summary').focus(); return; }
    if (allIsOpen()) { closeAll(); return; }
    quickInput.blur(); return;
  }
  if (inInput || fullScreenOpen() || !g('welcome').classList.contains('hidden')) return;
  if ((e.key==='n'||e.key==='N')&&!activeId&&!doneModalOpen&&!trophyTaskId) {
    e.preventDefault();
    openCapture();
  }
  if (e.key==='/'&&!activeId&&!doneModalOpen&&!trophyTaskId&&!searchActive) { e.preventDefault(); openSearch(); }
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
onEscapeCapture('overlay',           closePanel);

// Header
g('btnSearch').addEventListener('click', openSearch);
g('btnHomeSearch').addEventListener('click', openSearch);
g('btnLogo').addEventListener('click', () => setMode('balanced'));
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
g('btnAll').addEventListener('click', openAll);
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

// Create panel
g('btnPanelCreate').addEventListener('click', addTaskFromPanel);

// Search overlay
g('searchOverlay').addEventListener('click', maybeCloseSearch);

// Done modal
g('doneModalOverlay').addEventListener('click', maybeDoneClose);
g('btnDoneClose').addEventListener('click', closeDoneModal);

// Trophy panel
g('trophyOverlay').addEventListener('click', maybeTrophyClose);
g('btnTrophyClose').addEventListener('click', closeTrophy);
g('btnTrophyReopen').addEventListener('click', reopenFromTrophy);

// Detail panel
g('overlay').addEventListener('click', maybeClose);
g('btnPanelClose').addEventListener('click', closePanel);

// Panel chevron menu
function panelMenuOpen() {
  g('panelMenuDropdown').classList.remove('hidden');
  g('btnPanelMenu').classList.add('active');
}
function panelMenuClose() {
  g('panelMenuDropdown').classList.add('hidden');
  g('btnPanelMenu').classList.remove('active');
}
function panelMenuToggle() {
  g('panelMenuDropdown').classList.contains('hidden') ? panelMenuOpen() : panelMenuClose();
}
g('btnPanelMenu').addEventListener('click', e => { e.stopPropagation(); panelMenuToggle(); });
g('pmClose').addEventListener('click',  () => { panelMenuClose(); closePanel(); });
g('pmDone').addEventListener('click',   () => { panelMenuClose(); if (activeId) { const id = activeId; closePanel(); finishTask(id, 'panel'); } });
g('pmDelete').addEventListener('click', () => {
  panelMenuClose();
  if (activeId) mmConfirm(CONFIRM_DELETE_TASK, deletePanel);
});
// Close menu when clicking outside
document.addEventListener('click', e => {
  if (!g('panelMenuWrap').contains(e.target)) panelMenuClose();
  // Collapse expanded brick if clicking outside the brick list
  if (expandedBrickId !== null && !e.target.closest('#pBrickList')) {
    expandedBrickId = null;
    const t = activeId ? byId(activeId) : null;
    if (t) renderBrickList(t);
  }
});
g('btnPanelDone').addEventListener('click', () => { if (activeId) { const id = activeId; closePanel(); finishTask(id, 'panel'); } });

// Timer footer events
// Start session → show duration picker
g('btnPanelStart').addEventListener('click', () => {
  pfShow('picking');
  // Highlight last-used duration
  document.querySelectorAll('.pf-dur').forEach(btn => {
    btn.classList.toggle('pf-dur--last', parseInt(btn.dataset.mins) === timerSelectedMins);
  });
});
// Cancel picking
g('btnStartCancel').addEventListener('click', () => pfShow('idle'));
// Tap a duration = start immediately
g('pfPresets').addEventListener('click', e => {
  const btn = e.target.closest('.pf-dur');
  if (btn && activeId) timerStart(activeId, parseInt(btn.dataset.mins));
});
g('pfBtnPause').addEventListener('click', timerPauseToggle);
g('pfBtnStop').addEventListener('click', () => timerStop(false));
// Mini indicator
g('hmtOpen').addEventListener('click', () => { if (timerTaskId) openPanel(timerTaskId); });
g('hmtStop').addEventListener('click', () => timerStop(false));
g('hscBtnPause').addEventListener('click', timerPauseToggle);
g('btnApplyScore').addEventListener('click', applyScoreEdit);

} catch(err) { console.error('[MM] Listener setup failed:', err); }

// ─── CAPTURE BAR ─────────────────────────────────────────────────────────────

// (taskInput removed — quick capture now uses openPanelCreate via shift+enter)

const quickInput  = g('quickInput');
const captureWrap = g('captureWrap');

quickInput.addEventListener('focus', ()=>captureWrap.classList.add('focused'));
quickInput.addEventListener('blur',  ()=>captureWrap.classList.remove('focused'));
quickInput.addEventListener('keydown', e => {
  if (e.key!=='Enter') return; e.preventDefault();
  if (e.shiftKey) captureRateNow(); else quickCapture();
});

// Capture popover (spec §5.4): ↵ → Inbox, ⇧↵ / "Rate now" → task panel in create mode.
// It stays open after ↵ so several things can be captured in a row.
function openCapture() {
  captureOpen = true;
  g('captureRow').classList.remove('hidden');
  g('btnAdd').setAttribute('aria-expanded', 'true');
  setTimeout(() => quickInput.focus(), 30);
}
function closeCapture() {
  captureOpen = false;
  quickInput.blur();
  g('captureRow').classList.add('hidden');
  g('btnAdd').setAttribute('aria-expanded', 'false');
}
function captureRateNow() {
  const n = quickInput.value.trim(); if (!n) { quickInput.focus(); return; }
  quickInput.value = ''; closeCapture(); openPanelCreate(n);
}
g('btnCaptureInbox').addEventListener('click', () => { quickCapture(); quickInput.focus(); });
g('btnCaptureRate').addEventListener('click', captureRateNow);
// Phone ↔ desktop: ticks, scores and badges change place
DESK_MQ.addEventListener('change', () => { render(); fitScreen(); });
// Click outside the popover closes it
document.addEventListener('mousedown', e => {
  if (captureOpen && !e.target.closest('#captureRow, #btnAdd')) closeCapture();
});

// ─── BOOT ────────────────────────────────────────────────────────────────────

// Words that never change
const put = (id, text) => { g(id).textContent = text; };
put('tidyLabel', TIDY_LABEL); put('addLabel', NEW_TASK); put('appVersion', `${APP_NAME} ${APP_VERSION}`);
put('allTitle', ALL_TITLE); put('allBackLabel', ALL_BACK); put('allTasksTitle', ALL_TASKS); put('btnSearch', SEARCH_OPEN);
put('hscKicker', SESSION_KICKER); put('hmtStop', SESSION_STOP); put('hmtOpen', SESSION_OPEN);
g('btnAdd').setAttribute('aria-label', NEW_TASK);
g('searchInput').placeholder = SEARCH_HINT;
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


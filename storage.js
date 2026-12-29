// storage.js — localStorage (the cloud copy lives in sync.js). Depends on logic.js (getTier). Uses globals from app.js.

const STORAGE_KEY = 'mm_tasks_v1';
const INBOX_KEY   = 'mm_inbox_v1';
const IDS_MIGRATED_KEY = 'mm_ids_uuid';          // v26.2: set once every id is a uuid
const PRE_UUID_BACKUP  = 'mm_backup_pre_v26_2';  // raw copy kept before the id migration

// v26: fields dropped from the data model (spec §8). Ignored on load, never written back.
const DROPPED_FIELDS = ['agency', 'context', 'links', 'urgencyAckedAt'];

// ─── STORAGE TOAST ───────────────────────────────────────────────────────────

let _toastTimer = null;
function showStorageToast(msg) {
  const el = document.getElementById('storageToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('visible');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove('visible'), 5000);
}

// ─── IDS (v26.2) ─────────────────────────────────────────────────────────────
// Every task and inbox item has a uuid generated on the device, so the same item
// keeps one id on every device and offline retries can never duplicate it.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = id => typeof id === 'string' && UUID_RE.test(id);
function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  // Fallback for old browsers / non-secure contexts
  const b = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b);
  else for (let k = 0; k < 16; k++) b[k] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}

// One-time: give every task and inbox item a uuid, and remap every stored
// reference to a task id (today only the running-timer state; panel, Drift box
// and search state are in memory and start empty on load).
// Bricks and planned steps keep their own ids — they live inside their task.
function migrateIdsOnce(rawTasks, rawInbox) {
  if (localStorage.getItem(IDS_MIGRATED_KEY)) return false;
  const map = new Map();
  const remap = item => {
    if (item && !isUuid(item.id)) { const n = uid(); map.set(String(item.id), n); item.id = n; }
  };
  if ([...rawTasks, ...rawInbox].some(x => x && !isUuid(x.id))) {
    // Safety copy before anything changes: kept in storage and downloaded once.
    const backup = JSON.stringify({ version:1, exportedAt:new Date().toISOString(), note:'Backup taken before the v26.2 id upgrade', tasks:rawTasks, inbox:rawInbox });
    try { localStorage.setItem(PRE_UUID_BACKUP, backup); } catch(e) { /* too large — the download still runs */ }
    try {
      const url = URL.createObjectURL(new Blob([backup], { type:'application/json' }));
      Object.assign(document.createElement('a'), { href:url, download:'halo-backup-before-v26.2.json' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch(e) { console.warn('[HALO] pre-migration download failed:', e); }
  }
  rawTasks.forEach(remap);
  rawInbox.forEach(remap);
  try {
    const raw = localStorage.getItem('mm_timer');
    if (raw) {
      const d = JSON.parse(raw);
      if (d && map.has(String(d.taskId))) { d.taskId = map.get(String(d.taskId)); localStorage.setItem('mm_timer', JSON.stringify(d)); }
    }
  } catch(e) { /* a broken timer state is dropped by timerRestore anyway */ }
  localStorage.setItem(IDS_MIGRATED_KEY, '1');
  return true;
}

// ─── MIGRATION ───────────────────────────────────────────────────────────────

// Fills any fields missing from tasks saved before they were introduced.
// Safe to run on every load — only patches what is absent.
function migrateTask(t) {
  if (!isUuid(t.id)) t.id       = uid();   // v26.2 (e.g. importing a pre-v26.2 export)
  if (!t.name)      t.name      = 'Untitled';
  if (t.i == null)  t.i         = 5;
  if (t.u == null)  t.u         = 5;
  if (t.s == null)  t.s         = 3;
  if (t.sc == null) t.sc        = calcScore(t.i, t.u, t.s);
  t.tier    = getTier(t.sc);
  if (t.done     == null)  t.done      = false;
  if (!t.bricks)           t.bricks    = [];
  if (!t.createdAt)        t.createdAt = Date.now();
  if (t.doneAt   == null)  t.doneAt    = null;
  if (!t.views)            t.views     = [];
  if (!t.edits)            t.edits     = [];
  if (t.note     == null)  t.note      = '';
  if (!t.planned)          t.planned   = [];
  // v26: urgency clock. We can't tell which past edits changed Urgency,
  // so the most recent of createdAt and any edit is used (spec §8).
  if (!t.urgencySetAt) {
    const edits = t.edits.filter(Number.isFinite);
    t.urgencySetAt = Math.max(t.createdAt, ...edits);
  }
  DROPPED_FIELDS.forEach(k => { delete t[k]; });
  return t;
}

// Copy of a task as it should be persisted — never carries dropped fields,
// even if app.js still sets them in memory during the v26 transition.
function serializeTask(t) {
  const out = { ...t };
  DROPPED_FIELDS.forEach(k => { delete out[k]; });
  return out;
}

// ─── PERSISTENCE ─────────────────────────────────────────────────────────────

function save() {
  // v26.2 sync hook: every write (commitTask, inbox, import, seed) passes here, so
  // sync stamps modifiedAt on what changed and queues it before it is written.
  if (typeof Sync !== 'undefined') Sync.onSave();
  try {
    const payload = JSON.stringify(tasks.map(serializeTask));
    // Warn if approaching the typical 5MB localStorage limit (~4.5MB threshold)
    if ((payload.length + JSON.stringify(inbox).length) > 4_500_000) {
      showStorageToast('⚠ Your data is getting very large — consider exporting a backup.');
    }
    localStorage.setItem(STORAGE_KEY, payload);
    localStorage.setItem(INBOX_KEY, JSON.stringify(inbox));
  } catch(e) {
    console.error('[MM] save failed:', e);
    showStorageToast('⚠ Could not save — storage may be full or blocked. Export your data now.');
  }
}

function load() {
  try {
    const t = localStorage.getItem(STORAGE_KEY), i = localStorage.getItem(INBOX_KEY);
    const rawTasks = t ? JSON.parse(t) : [], rawInbox = i ? JSON.parse(i) : [];
    const migrated = migrateIdsOnce(rawTasks, rawInbox);
    tasks = rawTasks.map(migrateTask);
    inbox = rawInbox;
    inbox.forEach(item => { if (!isUuid(item.id)) item.id = uid(); });
    rebuildTaskMap();
    if (migrated && (tasks.length || inbox.length)) save();
  } catch(e) {
    console.error('[MM] load failed:', e);
    showStorageToast('⚠ Could not read saved data — your browser may be blocking storage.');
  }
}

function clearSave() {
  // Reset clears this device only — never the account (sync detaches first).
  if (typeof Sync !== 'undefined') Sync.detach();
  localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(INBOX_KEY);
  tasks = []; inbox = []; activeId = null;
  rebuildTaskMap();
  render(); renderInbox();
  if (typeof Sync !== 'undefined') Sync.cleared();   // empty again → welcome screen
}

function exportData() {
  const url = URL.createObjectURL(new Blob(
    [JSON.stringify({ version:1, exportedAt:new Date().toISOString(), tasks:tasks.map(serializeTask), inbox }, null, 2)],
    { type:'application/json' }
  ));
  Object.assign(document.createElement('a'), { href:url, download:`to-be-frank-${new Date().toISOString().slice(0,10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);   // Safari on iPhone asks first: the file must still exist when you accept
}

function importData(event) {
  const file = event.target.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const payload = JSON.parse(e.target.result);
      if (payload.version && payload.version > 1) { alert('This export was created by a newer version of To Be Frank. Please update the app before importing.'); return; }
      const importedTasks = Array.isArray(payload) ? payload : (payload.tasks || []);
      const importedInbox = Array.isArray(payload) ? []      : (payload.inbox  || []);
      if (!importedTasks.length && !importedInbox.length) { alert('Nothing to import — file appears empty or unrecognised.'); return; }
      const msg = `Import ${importedTasks.length} task(s) and ${importedInbox.length} inbox item(s)? This will replace your current tasks.${typeof Sync !== 'undefined' && Sync.linked() ? IMPORT_SYNC_NOTE : ''}`;
      mmConfirm(msg, () => {
        tasks = importedTasks.map(migrateTask);
        inbox = importedInbox; activeId = null;
        inbox.forEach(item => { if (!isUuid(item.id)) item.id = uid(); });
        rebuildTaskMap();
        save(); render(); renderInbox();
      });
    } catch(err) { alert('Could not read file. Make sure it is a valid To Be Frank export.'); }
    event.target.value = '';
  };
  reader.readAsText(file);
}

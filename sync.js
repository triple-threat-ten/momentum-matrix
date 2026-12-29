// sync.js — HALO° Sync v2 (v26.2). The only file that knows a backend exists.
// Spec: claude/halo-inbox-sync-v1-spec.md (v2).
//
// Tasks and inbox items are both rows of `records` (kind = 'task' | 'inbox').
// Triage = the inbox row becomes a tombstone + a new task row, in the same push.
//   • sign-in by email code or link, status line, sign-out and "delete my cloud data" in the ··· menu
//   • change tracking: storage.js save() calls Sync.onSave() before every write,
//     so every path (commitTask, triage, import, seed, direct save) is covered
//   • outbox persisted in localStorage → pushed after each change, on focus, online
//   • pull of rows changed since the last sync → merged → visible parts re-rendered
//   • "newer edit wins, whole" — enforced by the database trigger, mirrored here
//   • first sign-in on a device that already has its own tasks: the user chooses (spec §3)
// Database setup: supabase/schema.sql.
// Device moods (timer, theme, focus mode, Drift session list) never pass through here.
//
// Depends on: supabase-js (CDN, pinned in index.html), storage.js, app.js globals
// (tasks, inbox, byId, rebuildTaskMap, render, renderMain, closePanel, activeId,
//  timerTaskId, timerSave, timerStopSilent, mmConfirm, exportData, clearSave,
//  renderInbox, triageAfterMerge, openCapture), copy.js strings.

const Sync = (() => {
  // Public values — safe in the front end (Row Level Security protects the rows).
  // The secret key never goes here.
  const SUPABASE_URL = 'https://zhunsrophmoghmhehqhm.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_mUkKx7T88hnrlsOjuQ1efg_cVCB3hLu';

  const K = {
    user:    'mm_sync_user',        // id of the account this device syncs with
    email:   'mm_sync_email',
    outbox:  'mm_sync_outbox',      // { [id]: { kind, v, deletedAt } } — changes waiting to be pushed
    hashes:  'mm_sync_hashes',      // { v, task: { [id]: fingerprint }, inbox: {…} } — last known state, to spot changes
    cursor:  { task: 'mm_sync_cursor_task', inbox: 'mm_sync_cursor_inbox' },  // server updated_at of the last pulled row
    lastOk:  'mm_sync_last_ok',
    auth:    'mm_sync_auth',        // supabase session storage key
    demoIds: 'mm_demo_ids',         // no longer used, removed at start
    local:   'mm_local_choice',     // the user chose to go on without an account
    pending: 'mm_sync_pending',     // { email, at } — a code was sent, waiting to be typed
    premerge:'mm_backup_pre_merge', // second copy of the merge backup, in case the download is blocked
  };
  const KINDS      = ['task', 'inbox'];
  const PUSH_DELAY = 1500;  // ms after the last change before pushing
  const PAGE       = 500;   // rows per pull request
  const BATCH      = 200;   // rows per push request
  const OVERLAP_MS = 30000; // pull window overlap

  let client = null, user = null;
  let pushing = false, pulling = false, pushTimer = null, stamp = 0;
  let lastError = null, errorToastShown = false, libMissing = false;
  let pendingEmail = '', expiredToastShown = false, sessionSeen = false;

  // ─── small helpers ─────────────────────────────────────────────────────────
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full — save() already warns */ } },
    del(k)    { localStorage.removeItem(k); },
  };
  let outbox = ls.get(K.outbox, {});
  const NO_HASHES = () => ({ v: 2, task: {}, inbox: {} });
  let hashes = ls.get(K.hashes, NO_HASHES());
  const persist = () => { ls.set(K.outbox, outbox); ls.set(K.hashes, hashes); };

  // Tracking is on whenever this device is linked to an account — even offline,
  // or if the supabase library could not load, so no change is ever missed.
  const linkedUserId = () => ls.get(K.user, null);
  const pendingCount = () => Object.keys(outbox).length;
  // Signed in AND linked: during the first sign-in choice, nothing may move yet.
  const ready = () => !!(client && user && linkedUserId() === user.id);
  // Linked, but the session is really gone (not just offline): sign in again.
  const expired = () => !!(client && !user && linkedUserId() && !localStorage.getItem(K.auth));

  const listOf = kind => kind === 'task' ? tasks : inbox;
  const find   = (kind, id) => kind === 'task' ? byId(id) : inbox.find(x => x.id === id);

  // cyrb53 — fast, non-cryptographic string hash (change detection only)
  function hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }
  // `views` is left out: only looking at a task is not an edit. Otherwise opening it on
  // an out-of-date device would count as the newest change, and could bring back a
  // deleted task. Views still travel with the task's next real change.
  function fingerprint(t) { const o = serializeTask(t); delete o.modifiedAt; delete o.views; return hash(JSON.stringify(o)); }

  // Hashes written by earlier v26.2 builds included `views` and had no inbox. Convert
  // them in place, so updating the app never makes unchanged tasks look edited.
  function upgradeHashes() {
    if (hashes.v === 2) return;
    for (const t of tasks) {
      const o = serializeTask(t); delete o.modifiedAt;
      if (hashes.task[t.id] === hash(JSON.stringify(o))) hashes.task[t.id] = fingerprint(t);
    }
    hashes.v = 2; hashes.inbox = hashes.inbox || {};
  }

  // Time of the last known version of each item (local or cloud), deletions included.
  const lastAt = new Map();
  // A new change is always later than the version it was made on, even if this
  // device's clock runs behind the one that made it.
  const nextStamp = (id, now, item) => { const at = Math.max(now, (lastAt.get(id) || 0) + 1, (item?.modifiedAt || 0) + 1); lastAt.set(id, at); return at; };

  function queue(id, kind, deletedAt = null) { outbox[id] = { kind, v: `${Date.now()}-${++stamp}`, deletedAt }; }

  function fail(err, where) {
    lastError = err; console.warn(`[HALO sync] ${where} failed:`, err);
    if (!errorToastShown) { errorToastShown = true; showStorageToast(SYNC_ERROR_TOAST); }
    renderStatus();
  }

  // ─── change tracking (called by storage.js save(), before it writes) ──────
  function onSave() {
    if (!linkedUserId()) return;
    upgradeHashes();
    const now = Date.now();
    let changed = false;
    for (const kind of KINDS) {
      const seen = new Set(), known = hashes[kind];
      for (const x of listOf(kind)) {
        seen.add(x.id);
        const fp = fingerprint(x);
        if (known[x.id] !== fp) { x.modifiedAt = nextStamp(x.id, now, x); known[x.id] = fp; queue(x.id, kind); changed = true; }
        else if (x.modifiedAt) lastAt.set(x.id, Math.max(x.modifiedAt, lastAt.get(x.id) || 0));
      }
      for (const id of Object.keys(known)) {
        if (!seen.has(id)) { delete known[id]; queue(id, kind, nextStamp(id, now)); changed = true; }   // deleted → tombstone
      }
    }
    if (changed) { persist(); schedulePush(); renderStatus(); }
  }

  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => push(), PUSH_DELAY);
  }

  // ─── push ──────────────────────────────────────────────────────────────────
  function rowFor(id, entry) {
    const x = entry.deletedAt ? null : find(entry.kind, id);
    if (x) return { id, user_id: user.id, kind: entry.kind, data: serializeTask(x),
                    modified_at: new Date(x.modifiedAt || Date.now()).toISOString(), deleted: false };
    return { id, user_id: user.id, kind: entry.kind, data: {},
             modified_at: new Date(entry.deletedAt || Date.now()).toISOString(), deleted: true };
  }

  async function sendRows(rows) {
    const { error } = await client.from('records').upsert(rows, { onConflict: 'id' });
    return error;
  }

  async function push() {
    clearTimeout(pushTimer);
    if (!ready() || pushing || !navigator.onLine) { renderStatus(); return; }
    const ids = Object.keys(outbox);
    if (!ids.length) return pull();
    pushing = true; renderStatus();
    let ok = true, rowError = null;
    try {
      for (let i = 0; i < ids.length; i += BATCH) {
        const chunk = ids.slice(i, i + BATCH).filter(id => outbox[id]);
        const versions = chunk.map(id => [id, outbox[id].v]);
        const rows = chunk.map(id => rowFor(id, outbox[id]));
        const keep = new Set();
        const error = await sendRows(rows);
        if (error && isNetworkError(error)) throw error;
        if (error && error.code === '23503' && await accountGone()) return;   // no such user any more
        if (error) {
          // A row was refused. Retry one by one so a single refusal never blocks the rest.
          for (const row of rows) {
            const e = rows.length > 1 ? await sendRows([row]) : error;
            if (!e) continue;
            if (isNetworkError(e)) throw e;
            if (e.code === '42501' && /USING expression/.test(e.message || '')) { reId(row.kind, row.id); continue; }   // this id belongs to another account
            if (await serverIsNewer(row)) refused(row.kind, row.id);   // the cloud holds a newer edit: it wins
            else { keep.add(row.id); rowError = e; }         // unexpected: keep it queued, never drop it
          }
        }
        // Only clear entries that were not changed again while this push was in flight
        if (!ready()) return;   // signed out meanwhile
        versions.forEach(([id, v]) => { if (!keep.has(id) && outbox[id] && outbox[id].v === v) delete outbox[id]; });
        persist();
      }
      lastError = null;
    } catch (e) { ok = false; fail(e, 'push'); }
    finally { pushing = false; renderStatus(); }
    if (ok) await pull();
    if (rowError) fail(rowError, 'push (row kept in outbox)');
  }

  async function serverIsNewer(row) {
    const { data, error } = await client.from('records').select('modified_at').eq('id', row.id).maybeSingle();
    if (error || !data) return false;
    return Date.parse(data.modified_at) >= Date.parse(row.modified_at);
  }

  // The server holds something newer: drop our change and make the next pull
  // fetch that row again (its hash is kept, so it isn't re-queued meanwhile).
  function refused(kind, id) {
    delete outbox[id];
    const x = find(kind, id); if (x) x.modifiedAt = 0;
    ls.del(K.cursor[kind]);
    persist();
  }

  // E.g. someone imported another person's export: same ids, different owner. The
  // database refuses them, so this account's copy gets an id of its own.
  function reId(kind, id) {
    delete outbox[id]; delete hashes[kind][id]; lastAt.delete(id);
    const x = find(kind, id);
    if (x) {
      x.id = uid();
      if (timerTaskId === id) { timerTaskId = x.id; timerSave(); }
      if (activeId === id) activeId = x.id;
      rebuildTaskMap(); save();   // queued again under its new id
      render();
    }
  }

  const isNetworkError = e => !navigator.onLine || /fetch|network|timeout/i.test(String(e?.message || e)) || e?.status === 0;

  // ─── pull ──────────────────────────────────────────────────────────────────
  // Rows of one kind, changed since `cursor` (all of them without a cursor).
  async function fetchRows(kind, cursor) {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
      let q = client.from('records')
        .select('id,kind,data,modified_at,deleted,updated_at')
        .eq('user_id', user.id).eq('kind', kind)
        .order('updated_at', { ascending: true }).order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      // Re-read a short overlap: a row committed a moment late is never skipped,
      // and applying a row twice changes nothing.
      if (cursor) q = q.gte('updated_at', new Date(Date.parse(cursor) - OVERLAP_MS).toISOString());
      const { data, error } = await q;
      if (error) throw error;
      rows.push(...data);
      if (data.length < PAGE) return rows;
      if (!user) throw new Error('signed out during fetch');
    }
  }

  async function pull() {
    if (!ready() || pulling || !navigator.onLine) { renderStatus(); return; }
    pulling = true; renderStatus();
    try {
      // Fetch both kinds first, then merge them together: a triaged item leaves the
      // inbox and appears as a task in the same redraw.
      const fetched = {};
      for (const kind of KINDS) fetched[kind] = await fetchRows(kind, ls.get(K.cursor[kind], null));
      if (!ready()) return;   // signed out while the request was in flight
      // The overlap always re-reads the last known row. If nothing at all comes back,
      // the cloud was emptied: check whether the account still exists.
      const hadRows = KINDS.some(kind => ls.get(K.cursor[kind], null));
      if (hadRows && KINDS.every(kind => !fetched[kind].length) && await accountGone()) return;
      if (!ready()) return;
      if (applyRows(fetched)) afterMerge();
      persist();
      lastError = null; ls.set(K.lastOk, Date.now());
    } catch (e) { if (user) fail(e, 'pull'); }
    finally { pulling = false; renderStatus(); }
  }

  // "Delete my cloud data" was used on another device. The server is asked explicitly, so
  // an outage or an empty answer is never mistaken for a deletion. Tasks stay here.
  async function accountGone() {
    const { error } = await client.auth.getUser();
    if (!error || error.code !== 'user_not_found' || !ready()) return false;
    detach(); ls.del(K.email); renderStatus();
    showStorageToast(SYNC_ACCOUNT_GONE);
    return true;
  }

  // Merge fetched rows and move the cursors. Returns true if local state changed.
  function applyRows(fetched) {
    let changed = false;
    for (const kind of KINDS) {
      const rows = fetched[kind];
      for (const r of rows) if (applyRow(r)) changed = true;
      if (rows.length) ls.set(K.cursor[kind], rows[rows.length - 1].updated_at);
    }
    if (changed) inbox.sort((a, b) => (a.capturedAt || 0) - (b.capturedAt || 0));
    return changed;
  }

  function itemFromRow(r) {
    if (r.kind === 'task') return migrateTask({ ...r.data, id: r.id });
    return { ...r.data, id: r.id, name: r.data.name || 'Untitled', capturedAt: r.data.capturedAt || Date.parse(r.modified_at) };
  }

  // Merge one cloud row into local state. Returns true if local state changed.
  function applyRow(r) {
    const known = hashes[r.kind], list = listOf(r.kind);
    const remoteAt = Date.parse(r.modified_at) || 0;
    const local = find(r.kind, r.id);
    const pending = outbox[r.id];
    lastAt.set(r.id, Math.max(remoteAt, lastAt.get(r.id) || 0));
    if (pending) {
      const localAt = pending.deletedAt || local?.modifiedAt || 0;
      if (localAt >= remoteAt) return false;   // ours is newer — it will be pushed
      delete outbox[r.id];                      // cloud is newer — our pending change loses
    }
    if (r.deleted) {
      delete known[r.id];
      if (!local) return false;
      list.splice(list.indexOf(local), 1);
      if (r.kind === 'task') taskMap.delete(r.id);
      return true;
    }
    if (local && (local.modifiedAt || 0) >= remoteAt) { known[r.id] = fingerprint(local); return false; }
    const x = itemFromRow(r);
    x.modifiedAt = remoteAt;
    if (local) list[list.indexOf(local)] = x; else list.push(x);
    if (r.kind === 'task') taskMap.set(r.id, x);
    known[r.id] = fingerprint(x);
    return true;
  }

  function afterMerge() {
    rebuildTaskMap();
    save();   // hashes are already up to date, so onSave() finds nothing new to queue
    refreshViews();
  }

  function refreshViews() {
    if (timerTaskId && !byId(timerTaskId)) timerStopSilent();
    if (activeId && !byId(activeId)) closePanel();
    renderInbox();
    triageAfterMerge();   // the item being triaged may have been handled on another device
    // Don't redraw the open panel while the user is typing in it
    const typing = document.activeElement && document.activeElement.closest &&
                   document.activeElement.closest('#overlay') &&
                   /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (typing) { updateDriftBoxBadge(); renderMain(); } else render();
  }

  async function sync() { if (pendingCount()) await push(); else await pull(); }

  // ─── when to check for news ───────────────────────────────────────────────
  // No polling: only when the user comes back to the app, or starts using it again.
  const IDLE_MS = 15000, LATE_MS = 4000;
  let lastCheck = 0, lateTimer = null;

  // Coming back: check now, and once more a moment later, because a change made
  // seconds ago on the other device may still be on its way.
  function onReturn() {
    if (!ready()) return;
    lastCheck = Date.now(); sync();
    clearTimeout(lateTimer);
    lateTimer = setTimeout(() => { if (ready() && document.visibilityState === 'visible') sync(); }, LATE_MS);
  }
  // Already in front (e.g. desktop open while using the phone): first move, tap or key
  // after a pause.
  function onActivity() {
    if (Date.now() - lastCheck < IDLE_MS || !ready()) return;
    lastCheck = Date.now(); sync();
  }

  // Another tab of this browser saved something: take it over, so two open tabs never
  // overwrite each other. Works signed in or not.
  let tabTimer = null;
  function onOtherTab(e) {
    if (e.key && ![STORAGE_KEY, INBOX_KEY, K.local, K.user, K.outbox, K.hashes].includes(e.key)) return;
    clearTimeout(tabTimer);
    tabTimer = setTimeout(() => {
      outbox = ls.get(K.outbox, {}); hashes = ls.get(K.hashes, NO_HASHES());
      load(); refreshViews(); renderStatus();
    }, 30);
  }

  // ─── sign-in / first sign-in / sign-out ──────────────────────────────────
  // The same two steps (email, then code) live in the ··· menu and on the welcome screen.
  const FORMS = {
    menu:    { form: 'syncForm',    email: 'syncEmail',    send: 'btnSyncSend',    codeForm: 'syncCodeForm',    code: 'syncCode',    hint: 'syncCodeHint',    verify: 'btnSyncVerify' },
    welcome: { form: 'welcomeForm', email: 'welcomeEmail', send: 'btnWelcomeSend', codeForm: 'welcomeCodeForm', code: 'welcomeCode', hint: 'welcomeCodeHint', verify: 'btnWelcomeVerify' },
  };
  const CODE_LIFE_MS = 3600000;   // the emailed code is valid for an hour

  async function sendLink(email, ui) {
    if (!client) { showStorageToast(SYNC_UNAVAILABLE); return; }
    const btn = g(ui.send); btn.disabled = true;
    const { error } = await client.auth.signInWithOtp({
      email, options: { emailRedirectTo: location.origin + location.pathname, shouldCreateUser: true },
    });
    btn.disabled = false;
    if (error) {
      console.warn('[HALO sync] sign-in email failed:', error);
      const limited = error.status === 429 || /rate limit/i.test(error.message || '');
      showStorageToast(limited ? SYNC_RATE_LIMITED : SYNC_LINK_FAILED);
      return;
    }
    ls.set(K.pending, { email, at: Date.now() });   // phones may reload the page while you read the email
    showCodeForm(email, ui); g(ui.code).focus();
  }

  function showCodeForm(email, ui) {
    pendingEmail = email;   // only becomes this device's account once signed in
    g(ui.form).classList.add('hidden');
    g(ui.hint).textContent = SYNC_CODE_HINT(email);
    g(ui.code).value = '';
    g(ui.codeForm).classList.remove('hidden');
  }

  function showEmailForm(ui) {
    ls.del(K.pending); pendingEmail = '';
    g(ui.codeForm).classList.add('hidden'); g(ui.form).classList.remove('hidden');
    const inp = g(ui.email); if (!inp.value) inp.value = ls.get(K.email, ''); inp.focus();
  }

  // The same email carries a code and a link. The code signs in *this* browser,
  // whichever app opened the email.
  async function verifyCode(code, ui) {
    const email = pendingEmail;
    if (!client || !email) return;
    const btn = g(ui.verify); btn.disabled = true;
    const { error } = await client.auth.verifyOtp({ email, token: code, type: 'email' });
    btn.disabled = false;
    if (error) { console.warn('[HALO sync] code refused:', error); showStorageToast(isNetworkError(error) ? SYNC_LINK_FAILED_VERIFY : SYNC_CODE_INVALID); return; }
    ls.del(K.pending);
    g(ui.codeForm).classList.add('hidden'); if (ui === FORMS.welcome) g(ui.form).classList.remove('hidden');
    // onAuthStateChange(SIGNED_IN) takes over from here (first sign-in / sync)
  }

  // ─── first opening ────────────────────────────────────────────────────────
  // The homepage for anyone not signed in, unless they chose to go on without an account.
  // Tasks already on the device are untouched behind it.
  const welcomeNeeded = () => !linkedUserId() && !ls.get(K.local, false);

  function renderWelcome() {
    const show = welcomeNeeded(), w = g('welcome');
    // Coming from the email link, or fetching the account's tasks
    const busy = !!user || (!!client && !sessionSeen && /access_token=/.test(location.hash));
    w.classList.toggle('hidden', !show);
    w.classList.toggle('is-busy', busy);
    ['header', 'main', '#modeBar'].forEach(q => { const el = document.querySelector(q); if (el) el.inert = show; });
    if (!show) return;
    closePanel();
    g('welcomeBusy').classList.toggle('hidden', !busy);
    const n = tasks.length, m = inbox.length;
    g('btnWelcomeLocal').textContent  = n || m ? WELCOME_CONTINUE : WELCOME_LOCAL;
    g('welcomeLocalHint').textContent = n || m ? WELCOME_CONTINUE_HINT(_syncCount({ tasks: n, inbox: m }), n + m) : WELCOME_LOCAL_HINT;
  }

  // One line above the list: where the tasks live, and the way back to sign-in.
  function renderAccountBar() {
    const again = expired(), show = again || (!linkedUserId() && !welcomeNeeded());
    g('accountBar').classList.toggle('hidden', !show);
    if (!show) return;
    const [text, button] = again ? ACCOUNT_BAR_EXPIRED : ACCOUNT_BAR_LOCAL;
    g('accountBarText').textContent = text; g('btnAccountBar').textContent = button;
  }

  // Never signed in here → the sign-in screen. Signed out by an expired session → the
  // form in the menu, because this device is still tied to its account.
  function openSignIn() {
    const menu = document.querySelector('.hdr-more');
    if (expired()) { menu.open = true; if (g('syncCodeForm').classList.contains('hidden')) showEmailForm(FORMS.menu); return; }
    menu.open = false;
    ls.del(K.local); renderStatus();
    if (g('welcomeCodeForm').classList.contains('hidden')) g('welcomeEmail').focus();
  }

  function useLocally() { ls.set(K.local, true); ls.del(K.pending); renderStatus(); if (!tasks.length && !inbox.length) openCapture(); }

  // The device was emptied (sign out, reset): back to the first screen.
  function cleared() { ls.del(K.local); renderStatus(); }

  // Earlier builds filled a new device with demo tasks. Remove the ones nobody touched.
  // (On a signed-in device they're left alone: that would delete them everywhere.)
  function dropDemoTasks() {
    ls.del(K.demoIds);
    if (linkedUserId() || !tasks.some(isDemo)) return;
    if (timerTaskId && isDemo(byId(timerTaskId))) timerStopSilent();
    tasks = tasks.filter(t => !isDemo(t)); rebuildTaskMap(); save(); render();
  }

  // Recognised by content: exact name and ratings, and never changed since. Ids aren't
  // enough, because demo tasks may have been through an account and come back.
  const DEMO = { 'Fix critical prod bug': '4,4,3', 'Investor deck final pass': '4,3,4', 'Architecture review doc': '3,3,2', 'Research competitor pricing': '3,2,3', 'Write Q2 OKR update': '3,3,3' };
  const isDemo = t => !!t && DEMO[t.name] === `${t.i},${t.u},${t.s}` && !t.done && !t.note &&
                      !t.edits.length && !t.bricks.length && !t.planned.length && (t.urgencyLog || []).length <= 1;

  const sameEmail = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();

  async function onSession(session) {
    sessionSeen = true;
    if (!session) {
      user = null; renderStatus();
      if (expired() && !expiredToastShown) { expiredToastShown = true; showStorageToast(SYNC_EXPIRED); }
      return;
    }
    if (user && user.id === session.user.id) return;
    const linked = linkedUserId();
    if (linked && linked !== session.user.id) {
      const mine = ls.get(K.email, '');
      if (!sameEmail(mine, session.user.email)) {
        // Another person's account: never mix two accounts' tasks on one device.
        expiredToastShown = true;
        showStorageToast(SYNC_OTHER_ACCOUNT(mine));
        await client.auth.signOut({ scope: 'local' });
        user = null; renderStatus();
        return;
      }
      unlink();   // same address, new account (its cloud data had been deleted): start over
    }
    user = session.user;
    ls.set(K.email, user.email || ls.get(K.email, ''));
    if (linkedUserId() === user.id) { await sync(); return; }
    await firstSignIn();
  }

  // What this device holds of its own.
  function ownItems() { return { task: tasks.filter(t => !isDemo(t)), inbox: [...inbox] }; }

  // Spec §3. Empty account → upload. Nothing of its own here → download.
  // Both sides have items → the user chooses.
  async function firstSignIn() {
    const me = user.id, cloud = {};
    renderStatus();
    try { for (const kind of KINDS) cloud[kind] = await fetchRows(kind, null); }
    catch (e) { fail(e, 'first sign-in'); user = null; renderStatus(); return; }
    if (!user || user.id !== me) return;

    const alive = kind => cloud[kind].filter(r => !r.deleted).length;
    const own = ownItems();

    if (!alive('task') && !alive('inbox')) {
      linkTo(user);
      save();          // everything is "new" to the empty hash map → stamped and queued
      renderStatus();
      if (!tasks.length && !inbox.length) openCapture();   // brand new: straight to "What's on your mind?"
      await push();
    } else if (!own.task.length && !own.inbox.length) {
      useAccount(cloud);
      await pull();
    } else {
      const choice = await askMerge(
        { tasks: own.task.length, inbox: own.inbox.length },
        { tasks: alive('task'),   inbox: alive('inbox') });
      if (!user || user.id !== me) { showStorageToast(SYNC_EXPIRED); return; }
      if (choice === 'later') {
        await client.auth.signOut({ scope: 'local' });
        user = null; renderStatus();
        showStorageToast(SYNC_MERGE_SKIPPED);
        return;
      }
      // Backup first: a download, plus a copy kept here in case the browser blocked it
      ls.set(K.premerge, { exportedAt: new Date().toISOString(), tasks: tasks.map(serializeTask), inbox });
      exportData();
      if (choice === 'use') { useAccount(cloud); await pull(); }
      else                  { addToAccount(cloud, own); await push(); }
    }
    renderStatus();
  }

  // Replace what's on this device with the account's copy.
  function useAccount(cloud) {
    linkTo(user);
    closePanel();
    tasks = []; inbox = []; rebuildTaskMap();
    applyRows(cloud);
    afterMerge();
    ls.set(K.lastOk, Date.now());
  }

  // Keep both. An item that exists on both sides with the same content stays single.
  // If the two copies differ (or the account deleted it), this device's copy gets a new
  // id and is added next to the account's: nothing is overwritten or lost.
  function addToAccount(cloud, own) {
    linkTo(user);
    closePanel();
    tasks = own.task; inbox = own.inbox;
    const rows = new Map([...cloud.task, ...cloud.inbox].map(r => [r.id, r]));
    for (const x of [...tasks, ...inbox]) {
      const r = rows.get(x.id); if (!r) continue;
      if (!r.deleted && canonical(x) === canonical(itemFromRow(r))) { x.modifiedAt = 0; continue; }   // the cloud copy takes over
      const id = uid();
      if (timerTaskId === x.id) { timerTaskId = id; timerSave(); }
      x.id = id;
    }
    rebuildTaskMap();
    applyRows(cloud);
    afterMerge();    // → save() → this device's own items are "new", so they are queued
  }

  // Same content, whatever the order of the fields (the database reorders them)
  function canonical(x) {
    const sort = v => Array.isArray(v) ? v.map(sort)
      : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
    const o = serializeTask(x); delete o.modifiedAt; delete o.views;
    return JSON.stringify(sort(o));
  }

  function askMerge(here, account) {
    return new Promise(resolve => {
      const o = g('syncMergeOverlay'), menu = document.querySelector('.hdr-more');
      if (menu) menu.open = false;
      g('syncMergeTitle').textContent = SYNC_MERGE_TITLE;
      g('syncMergeText').textContent  = SYNC_MERGE_TEXT(here, account);
      const buttons = { btnSyncMergeUse: ['use', SYNC_MERGE_USE], btnSyncMergeAdd: ['add', SYNC_MERGE_ADD], btnSyncMergeLater: ['later', SYNC_MERGE_LATER] };
      const done = choice => { o.classList.add('hidden'); o.onkeydown = null; resolve(choice); };
      for (const [id, [choice, [label, hint]]] of Object.entries(buttons)) {
        const b = g(id); b.textContent = '';
        b.append(Object.assign(document.createElement('strong'), { textContent: label }));
        if (hint) b.append(Object.assign(document.createElement('span'), { textContent: hint }));
        b.onclick = () => done(choice);
      }
      o.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); done('later'); } };
      o.classList.remove('hidden');
      g('btnSyncMergeUse').focus();
    });
  }

  function linkTo(u) {
    unlink();
    ls.set(K.user, u.id); [K.local, K.pending].forEach(k => ls.del(k));
    persist();
  }

  function unlink() {
    clearTimeout(pushTimer);
    [K.user, K.outbox, K.hashes, K.cursor.task, K.cursor.inbox, K.lastOk].forEach(k => ls.del(k));
    outbox = {}; hashes = NO_HASHES(); lastAt.clear(); lastError = null;
  }

  // Forget the link on this device (no tombstones, cloud untouched).
  function detach() {
    unlink(); ls.del(K.premerge);
    user = null;
    // The library keeps its session if the sign-out request fails (offline): drop it anyway.
    if (client && navigator.onLine) client.auth.signOut({ scope: 'local' }).catch(() => {}).finally(() => { if (!user) ls.del(K.auth); });
    else ls.del(K.auth);
    renderStatus();
  }

  async function signOut() {
    if (navigator.onLine && ready()) await push();
    const waiting = pendingCount();
    mmConfirm(SYNC_SIGNOUT_CONFIRM(waiting), () => {
      exportData();     // backup before synced data leaves this device
      clearSave();      // calls detach() first, then wipes local tasks and inbox
    });
  }

  // Erases the account and its rows. The tasks stay on this device, local-only.
  async function deleteCloudData() {
    if (!ready() || !navigator.onLine) { showStorageToast(SYNC_DELETE_OFFLINE); return; }
    await sync();   // bring the latest here first, so the export and this device hold everything
    if (!ready() || lastError) { showStorageToast(SYNC_DELETE_OFFLINE); return; }
    mmConfirm(SYNC_DELETE_CONFIRM(ls.get(K.email, '')), async () => {
      if (!ready()) return;
      exportData();
      clearTimeout(pushTimer);
      const { error } = await client.rpc('delete_my_account');
      if (error) { console.warn('[HALO sync] delete account failed:', error); showStorageToast(SYNC_DELETE_FAILED); return; }
      detach(); ls.del(K.email);
      renderStatus();
      showStorageToast(SYNC_DELETED);
    }, SYNC_DELETE_OK);
  }

  // ─── status line + menu ──────────────────────────────────────────────────
  function statusText() {
    if (!linkedUserId() && !user) return SYNC_STATUS.off;
    const n = pendingCount();
    if (expired()) return SYNC_STATUS.expired(n);
    if (user && !linkedUserId()) return SYNC_STATUS.syncing;   // first sign-in under way
    if (libMissing || !navigator.onLine) return n ? SYNC_STATUS.offline(n) : SYNC_STATUS.offlineIdle;
    if (pushing || pulling) return SYNC_STATUS.syncing;
    if (lastError) return SYNC_STATUS.paused(n);
    if (!user) return SYNC_STATUS.signedOutWaiting(n);
    if (n) return SYNC_STATUS.waiting(n);
    const last = ls.get(K.lastOk, null);
    return last ? SYNC_STATUS.ok(fmtAgo(last)) : SYNC_STATUS.syncing;
  }
  function setStatusText(txt) { const el = g('syncStatus'); if (el) el.textContent = txt; }

  function renderStatus() {
    setStatusText(statusText());
    const signedIn = !!(user || linkedUserId()), again = expired();
    const inBtn = g('btnSyncSignIn');
    if (inBtn) { inBtn.classList.toggle('hidden', signedIn && !again); inBtn.textContent = again ? SYNC_SIGNIN_AGAIN : SYNC_SIGNIN_BTN; }
    g('btnSyncSignOut')?.classList.toggle('hidden', !signedIn);
    g('btnSyncDelete')?.classList.toggle('hidden', !ready());
    const who = g('syncWho');
    if (who) { const email = ls.get(K.email, ''); who.textContent = signedIn && email ? email : ''; who.classList.toggle('hidden', !(signedIn && email)); }
    if (signedIn && !again) { g('syncForm')?.classList.add('hidden'); g('syncCodeForm')?.classList.add('hidden'); }
    renderWelcome(); renderAccountBar();
  }

  function wireMenu() {
    const set = (id, txt) => { const el = g(id); if (el) el.textContent = txt; };
    set('btnSyncSignIn', SYNC_SIGNIN_BTN); set('btnSyncSend', SYNC_SEND_BTN); set('btnSyncSignOut', SYNC_SIGNOUT_BTN); set('btnSyncDelete', SYNC_DELETE_BTN);
    const em = g('syncEmail'); if (em) em.placeholder = SYNC_EMAIL_PH;
    set('btnSyncVerify', SYNC_VERIFY_BTN);
    const cd = g('syncCode'); if (cd) cd.placeholder = SYNC_CODE_PH;
    g('btnSyncSignIn')?.addEventListener('click', () => {
      if (!g('syncForm').classList.contains('hidden')) g('syncForm').classList.add('hidden'); else openSignIn();
    });
    for (const ui of Object.values(FORMS)) {
      g(ui.form).addEventListener('submit', e => {
        e.preventDefault();
        const email = g(ui.email).value.trim(); if (email) sendLink(email, ui);
      });
      g(ui.codeForm).addEventListener('submit', e => {
        e.preventDefault();
        const code = g(ui.code).value.replace(/\D/g, ''); if (code.length >= 6) verifyCode(code, ui);
      });
    }
    set('welcomeTitle', WELCOME_TITLE); set('welcomeText', WELCOME_TEXT); set('welcomeBusy', WELCOME_BUSY);
    set('welcomeEmailLabel', WELCOME_EMAIL); set('btnWelcomeSend', WELCOME_SEND); set('welcomeSendHint', WELCOME_SEND_HINT);
    set('btnWelcomeVerify', WELCOME_VERIFY); set('btnWelcomeBack', WELCOME_BACK);
    g('welcomeCode').placeholder = SYNC_CODE_PH;
    g('btnWelcomeBack').addEventListener('click', () => showEmailForm(FORMS.welcome));
    g('btnWelcomeLocal').addEventListener('click', useLocally);
    g('btnAccountBar').addEventListener('click', openSignIn);
    g('btnSyncSignOut')?.addEventListener('click', signOut);
    g('btnSyncDelete')?.addEventListener('click', deleteCloudData);
    // Opening the menu refreshes the status line, and checks for news at the same time
    document.querySelector('.hdr-more')?.addEventListener('toggle', e => {
      if (!e.target.open) return;
      renderStatus();
      if (ready() && Date.now() - ls.get(K.lastOk, 0) > 5000) sync();
    });
  }

  // ─── start ───────────────────────────────────────────────────────────────
  function start() {
    wireMenu();
    window.addEventListener('storage', onOtherTab);
    dropDemoTasks();
    g('welcomeEmail').value = ls.get(K.email, '');
    // The page was reloaded between the email and the code: go back to the code step
    const sent = ls.get(K.pending, null);
    if (sent && Date.now() - sent.at < CODE_LIFE_MS) showCodeForm(sent.email, linkedUserId() ? FORMS.menu : FORMS.welcome);
    // First launch after an earlier v26.2 build: the inbox starts syncing now
    if (linkedUserId() && hashes.v !== 2) save();
    if (!window.supabase || !window.supabase.createClient) {
      libMissing = true; renderStatus();   // offline first load: changes are still tracked
      return;
    }
    client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { flowType: 'implicit', detectSessionInUrl: true, persistSession: true,
              autoRefreshToken: true, storageKey: K.auth },
    });
    // Supabase advises not to await its own calls inside this callback → defer.
    client.auth.onAuthStateChange((event, session) => { setTimeout(() => onSession(session), 0); });
    document.addEventListener('visibilitychange', () => {
      if (!ready()) return;
      if (document.visibilityState === 'visible') onReturn(); else if (pendingCount()) push();
    });
    window.addEventListener('focus', onReturn);   // two windows side by side: the tab was never hidden
    ['pointermove', 'pointerdown', 'keydown'].forEach(ev => window.addEventListener(ev, onActivity, { passive: true }));
    window.addEventListener('online',  () => { if (ready()) sync(); else renderStatus(); });
    window.addEventListener('offline', renderStatus);
    renderStatus();
  }

  return { start, onSave, detach, cleared, sync, status: statusText, linked: () => !!linkedUserId() };
})();

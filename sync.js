// sync.js — HALO° Sync v2 (v26.2). The only file that knows a backend exists.
// Spec: claude/halo-inbox-sync-v1-spec.md (v2).
//
// Build session ② scope: TASKS only (inbox rows arrive in session ③), desktop.
//   • sign-in by magic link, status line and sign-out in the ··· menu
//   • change tracking: storage.js save() calls Sync.onSave() before every write,
//     so every path (commitTask, triage, import, seed, direct save) is covered
//   • outbox persisted in localStorage → pushed after each change, on focus, online
//   • pull of rows changed since the last sync → merged → visible parts re-rendered
//   • "newer edit wins, whole" — enforced by the database trigger, mirrored here
// Device moods (timer, theme, focus mode, Drift session list) never pass through here.
//
// Depends on: supabase-js (CDN, pinned in index.html), storage.js, app.js globals
// (tasks, inbox, byId, rebuildTaskMap, render, renderMain, closePanel, activeId,
//  timerTaskId, timerStopSilent, mmConfirm, exportData, clearSave), copy.js strings.

const Sync = (() => {
  // Public values — safe in the front end (Row Level Security protects the rows).
  // The secret key never goes here.
  const SUPABASE_URL = 'https://zhunsrophmoghmhehqhm.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_mUkKx7T88hnrlsOjuQ1efg_cVCB3hLu';

  const K = {
    user:    'mm_sync_user',        // id of the account this device syncs with
    email:   'mm_sync_email',
    outbox:  'mm_sync_outbox',      // { [id]: { kind, v, deletedAt } } — changes waiting to be pushed
    hashes:  'mm_sync_hashes',      // { task: { [id]: fingerprint } } — last known state, to spot changes
    cursor:  'mm_sync_cursor_task', // server updated_at of the last pulled task row
    lastOk:  'mm_sync_last_ok',
    auth:    'mm_sync_auth',        // supabase session storage key
    demoIds: 'mm_demo_ids',         // written by app.js when it seeds demo tasks
  };
  const PUSH_DELAY = 1500;  // ms after the last change before pushing
  const PAGE       = 500;   // rows per pull request
  const BATCH      = 200;   // rows per push request
  const OVERLAP_MS = 30000; // pull window overlap

  let client = null, user = null;
  let pushing = false, pulling = false, pushTimer = null, stamp = 0;
  let lastError = null, errorToastShown = false, libMissing = false;

  // ─── small helpers ─────────────────────────────────────────────────────────
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full — save() already warns */ } },
    del(k)    { localStorage.removeItem(k); },
  };
  let outbox = ls.get(K.outbox, {});
  let hashes = ls.get(K.hashes, { task: {} });
  const persist = () => { ls.set(K.outbox, outbox); ls.set(K.hashes, hashes); };

  // Tracking is on whenever this device is linked to an account — even offline,
  // or if the supabase library could not load, so no change is ever missed.
  const linkedUserId = () => ls.get(K.user, null);
  const pendingCount = () => Object.keys(outbox).length;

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
  function fingerprint(t) { const o = serializeTask(t); delete o.modifiedAt; return hash(JSON.stringify(o)); }

  function queue(id, kind, deletedAt = null) { outbox[id] = { kind, v: `${Date.now()}-${++stamp}`, deletedAt }; }

  function fail(err, where) {
    lastError = err; console.warn(`[HALO sync] ${where} failed:`, err);
    if (!errorToastShown) { errorToastShown = true; showStorageToast(SYNC_ERROR_TOAST); }
    renderStatus();
  }

  // ─── change tracking (called by storage.js save(), before it writes) ──────
  function onSave() {
    if (!linkedUserId()) return;
    const now = Date.now(), seen = new Set(), known = hashes.task;
    let changed = false;
    for (const t of tasks) {
      seen.add(t.id);
      const fp = fingerprint(t);
      if (known[t.id] !== fp) { t.modifiedAt = now; known[t.id] = fp; queue(t.id, 'task'); changed = true; }
    }
    for (const id of Object.keys(known)) {
      if (!seen.has(id)) { delete known[id]; queue(id, 'task', now); changed = true; }   // deleted → tombstone
    }
    if (changed) { persist(); schedulePush(); renderStatus(); }
  }

  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => push(), PUSH_DELAY);
  }

  // ─── push ──────────────────────────────────────────────────────────────────
  function rowFor(id, entry) {
    const t = entry.kind === 'task' ? byId(id) : null;
    if (t) return { id, user_id: user.id, kind: 'task', data: serializeTask(t),
                    modified_at: new Date(t.modifiedAt || Date.now()).toISOString(), deleted: false };
    return { id, user_id: user.id, kind: entry.kind, data: {},
             modified_at: new Date(entry.deletedAt || Date.now()).toISOString(), deleted: true };
  }

  async function sendRows(rows) {
    const { error } = await client.from('records').upsert(rows, { onConflict: 'id' });
    return error;
  }

  async function push() {
    clearTimeout(pushTimer);
    if (!client || !user || pushing || !navigator.onLine) { renderStatus(); return; }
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
        if (error) {
          // A row was refused. Retry one by one so a single refusal never blocks the rest.
          for (const row of rows) {
            const e = rows.length > 1 ? await sendRows([row]) : error;
            if (!e) continue;
            if (isNetworkError(e)) throw e;
            if (await serverIsNewer(row)) refused(row.id);   // the cloud holds a newer edit: it wins
            else { keep.add(row.id); rowError = e; }         // unexpected: keep it queued, never drop it
          }
        }
        // Only clear entries that were not changed again while this push was in flight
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
  function refused(id) {
    delete outbox[id];
    const t = byId(id); if (t) t.modifiedAt = 0;
    ls.del(K.cursor);
    persist();
  }

  const isNetworkError = e => !navigator.onLine || /fetch|network|timeout/i.test(String(e?.message || e)) || e?.status === 0;

  // ─── pull ──────────────────────────────────────────────────────────────────
  async function pull() {
    if (!client || !user || pulling || !navigator.onLine) { renderStatus(); return; }
    pulling = true; renderStatus();
    try {
      const cursor = ls.get(K.cursor, null);
      let from = 0, newCursor = cursor;
      const changed = [];
      for (;;) {
        let q = client.from('records')
          .select('id,kind,data,modified_at,deleted,updated_at')
          .eq('user_id', user.id).eq('kind', 'task')
          .order('updated_at', { ascending: true }).order('id', { ascending: true })
          .range(from, from + PAGE - 1);
        // Re-read a short overlap: a row committed a moment late is never skipped,
        // and applying a row twice changes nothing.
        if (cursor) q = q.gte('updated_at', new Date(Date.parse(cursor) - OVERLAP_MS).toISOString());
        const { data, error } = await q;
        if (error) throw error;
        for (const r of data) if (applyTaskRow(r)) changed.push(r.id);
        if (data.length) newCursor = data[data.length - 1].updated_at;
        if (data.length < PAGE) break;
        from += PAGE;
      }
      if (newCursor) ls.set(K.cursor, newCursor);
      if (changed.length) afterMerge(changed);
      persist();
      lastError = null; ls.set(K.lastOk, Date.now());
    } catch (e) { fail(e, 'pull'); }
    finally { pulling = false; renderStatus(); }
  }

  // Merge one cloud row into local state. Returns true if local state changed.
  function applyTaskRow(r) {
    const remoteAt = Date.parse(r.modified_at) || 0;
    const local = byId(r.id);
    const pending = outbox[r.id];
    if (pending) {
      const localAt = pending.deletedAt || local?.modifiedAt || 0;
      if (localAt >= remoteAt) return false;   // ours is newer — it will be pushed
      delete outbox[r.id];                      // cloud is newer — our pending change loses
    }
    if (r.deleted) {
      delete hashes.task[r.id];
      if (!local) return false;
      tasks = tasks.filter(t => t.id !== r.id);
      return true;
    }
    if (local && (local.modifiedAt || 0) >= remoteAt) { hashes.task[r.id] = fingerprint(local); return false; }
    const t = migrateTask({ ...r.data, id: r.id });
    t.modifiedAt = remoteAt;
    if (local) tasks[tasks.indexOf(local)] = t; else tasks.push(t);
    hashes.task[r.id] = fingerprint(t);
    return true;
  }

  function afterMerge(changedIds) {
    rebuildTaskMap();
    save();   // hashes are already up to date, so onSave() finds nothing new to queue
    if (timerTaskId && !byId(timerTaskId)) timerStopSilent();
    if (activeId && !byId(activeId)) closePanel();
    // Don't redraw the open panel while the user is typing in it
    const typing = document.activeElement && document.activeElement.closest &&
                   document.activeElement.closest('#overlay') &&
                   /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (typing) { updateDriftBoxBadge(); renderMain(); } else render();
  }

  async function sync() { if (pendingCount()) await push(); else await pull(); }

  // ─── sign-in / first sign-in / sign-out ──────────────────────────────────
  async function sendLink(email) {
    if (!client) { showStorageToast(SYNC_UNAVAILABLE); return; }
    const btn = g('btnSyncSend'); if (btn) btn.disabled = true;
    const { error } = await client.auth.signInWithOtp({
      email, options: { emailRedirectTo: location.origin + location.pathname, shouldCreateUser: true },
    });
    if (btn) btn.disabled = false;
    if (error) {
      console.warn('[HALO sync] sign-in email failed:', error);
      const limited = error.status === 429 || /rate limit/i.test(error.message || '');
      showStorageToast(limited ? SYNC_RATE_LIMITED : SYNC_LINK_FAILED);
      return;
    }
    ls.set(K.email, email);
    g('syncForm')?.classList.add('hidden');
    showCodeForm(email);
  }

  function showCodeForm(email) {
    const f = g('syncCodeForm'); if (!f) return;
    g('syncCodeHint').textContent = SYNC_CODE_HINT(email);
    f.classList.remove('hidden');
    const inp = g('syncCode'); inp.value = ''; inp.focus();
  }

  // The same email carries a code and a link. The code signs in *this* browser,
  // whichever app opened the email.
  async function verifyCode(code) {
    const email = ls.get(K.email, '');
    if (!client || !email) return;
    const btn = g('btnSyncVerify'); if (btn) btn.disabled = true;
    const { error } = await client.auth.verifyOtp({ email, token: code, type: 'email' });
    if (btn) btn.disabled = false;
    if (error) { console.warn('[HALO sync] code refused:', error); showStorageToast(SYNC_CODE_INVALID); return; }
    g('syncCodeForm')?.classList.add('hidden');
    // onAuthStateChange(SIGNED_IN) takes over from here (first sign-in / sync)
  }

  async function onSession(session) {
    if (!session) { user = null; renderStatus(); return; }
    if (user && user.id === session.user.id) return;
    user = session.user;
    ls.set(K.email, user.email || ls.get(K.email, ''));
    if (linkedUserId() === user.id) { await sync(); return; }
    await firstSignIn();
  }

  // Spec §3. Session ② handles: first device ever (upload) and a device with no
  // real tasks (download). A device holding its own tasks while the account
  // already has some needs the merge choice, which ships in session ③ — until
  // then nothing is changed and this device stays signed out.
  async function firstSignIn() {
    const { count, error } = await client.from('records')
      .select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('kind', 'task');
    if (error) { fail(error, 'first sign-in'); user = null; return; }

    const demo = new Set(ls.get(K.demoIds, []));
    const realLocal = tasks.filter(t => !demo.has(t.id));

    if (count === 0) {
      // First device ever: upload everything. No question asked.
      linkTo(user);
      save();          // every task is "new" to the empty hash map → stamped and queued
      await push();
    } else if (!realLocal.length) {
      // Nothing of this device's own: just download.
      linkTo(user);
      tasks = []; rebuildTaskMap(); save();
      await pull();
      if (timerTaskId && !byId(timerTaskId)) timerStopSilent();
      closePanel(); render();
    } else {
      exportData();   // backup first, as the full merge flow will
      showStorageToast(SYNC_MERGE_LATER);
      await client.auth.signOut({ scope: 'local' });
      user = null;
    }
    renderStatus();
  }

  function linkTo(u) {
    outbox = {}; hashes = { task: {} };
    ls.set(K.user, u.id); ls.del(K.cursor); ls.del(K.demoIds);
    persist();
  }

  // Forget the link on this device (no tombstones, cloud untouched).
  function detach() {
    clearTimeout(pushTimer);
    [K.user, K.outbox, K.hashes, K.cursor, K.lastOk].forEach(k => ls.del(k));
    outbox = {}; hashes = { task: {} };
    if (client && user) client.auth.signOut({ scope: 'local' }).catch(() => {});
    user = null;
    renderStatus();
  }

  async function signOut() {
    if (navigator.onLine && client && user) await push();
    const waiting = pendingCount();
    mmConfirm(SYNC_SIGNOUT_CONFIRM(waiting), () => {
      exportData();     // backup before synced data leaves this device
      clearSave();      // calls detach() first, then wipes local tasks and inbox
    });
  }

  // ─── status line + menu ──────────────────────────────────────────────────
  function statusText() {
    if (!linkedUserId() && !user) return SYNC_STATUS.off;
    const n = pendingCount();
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
    const signedIn = !!(user || linkedUserId());
    g('btnSyncSignIn')?.classList.toggle('hidden', signedIn);
    g('btnSyncSignOut')?.classList.toggle('hidden', !signedIn);
    const who = g('syncWho');
    if (who) { const email = ls.get(K.email, ''); who.textContent = signedIn && email ? email : ''; who.classList.toggle('hidden', !(signedIn && email)); }
    if (signedIn) { g('syncForm')?.classList.add('hidden'); g('syncCodeForm')?.classList.add('hidden'); }
  }

  function wireMenu() {
    const set = (id, txt) => { const el = g(id); if (el) el.textContent = txt; };
    set('btnSyncSignIn', SYNC_SIGNIN_BTN); set('btnSyncSend', SYNC_SEND_BTN); set('btnSyncSignOut', SYNC_SIGNOUT_BTN);
    const em = g('syncEmail'); if (em) em.placeholder = SYNC_EMAIL_PH;
    set('btnSyncVerify', SYNC_VERIFY_BTN);
    const cd = g('syncCode'); if (cd) cd.placeholder = SYNC_CODE_PH;
    g('btnSyncSignIn')?.addEventListener('click', () => {
      const f = g('syncForm'); f.classList.toggle('hidden'); g('syncCodeForm')?.classList.add('hidden');
      const inp = g('syncEmail'); if (!inp.value) inp.value = ls.get(K.email, ''); inp.focus();
    });
    g('syncForm')?.addEventListener('submit', e => {
      e.preventDefault();
      const email = g('syncEmail').value.trim(); if (email) sendLink(email);
    });
    g('syncCodeForm')?.addEventListener('submit', e => {
      e.preventDefault();
      const code = g('syncCode').value.replace(/\D/g, ''); if (code.length >= 6) verifyCode(code);
    });
    g('btnSyncSignOut')?.addEventListener('click', signOut);
    document.querySelector('.hdr-more')?.addEventListener('toggle', e => { if (e.target.open) renderStatus(); });
  }

  // ─── start ───────────────────────────────────────────────────────────────
  function start() {
    wireMenu();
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
      if (!user) return;
      if (document.visibilityState === 'visible') sync(); else if (pendingCount()) push();
    });
    window.addEventListener('online',  () => { if (user) sync(); else renderStatus(); });
    window.addEventListener('offline', renderStatus);
    renderStatus();
  }

  return { start, onSave, detach, sync, status: statusText };
})();

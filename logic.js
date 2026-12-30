// logic.js — pure functions, no DOM, no localStorage

const TIERS = [
  { key:'fire',     min:78 },
  { key:'activate', min:55 },
  { key:'queue',    min:35 },
  { key:'latent',   min:15 },
  { key:'someday',  min:0  },
];

const URG_HORIZON         = [0, 0, 14, 4, 1]; // days an urgency rating stays valid: Later 14 · Soon 4 · Now 1 (Someday none)
const DAY_MS              = 86400000;

// Focus modes (spec §4.3). 'balanced' is the default and is never persisted.
const MODES = ['balanced', 'quick', 'zone', 'focus'];

// Matter score: (I×U) + (S×√(I×U)) normalised to 0–100. Max raw = 32.
function calcScore(i, u, s) { return Math.round(((i*u) + (s*Math.sqrt(i*u))) / 32 * 100); }
function getTier(sc)        { return TIERS.find(t => sc >= t.min); }

// ─── v26 CONTEXTS MODEL ──────────────────────────────────────────────────────

// Heavy = Simplicity at its lowest. Only counted for the line above the list; Tricky doesn't count (v27 §2.4).
function isHeavy(t) { return t.s === 1; }

// "Can't wait" = rated Critical and Now, whatever the Simplicity (F-016). It looks at the two ratings,
// not at the score: a heavy task can never score more than 63.
function isCantWait(t) { return !t.done && t.i === 4 && t.u === 4; }

// Rated Someday. Lives in Everything else, never in the ranked list (v27 §8).
function isDrifted(t) { return !t.done && t.u === 1; }

// How far past its horizon an urgency rating is: (now − urgencySetAt) / horizon.
// > 1 = slipping (amber), ≥ 2 = red. null when no horizon applies (done, Someday, invalid u).
// Falls back to createdAt for tasks that have not been migrated yet.
function slipRatio(t, now = Date.now()) {
  if (!t || t.done) return null;
  const horizon = URG_HORIZON[t.u];
  if (!horizon) return null;
  const since = t.urgencySetAt ?? t.createdAt;
  if (since == null) return null;
  return Math.max(0, (now - since) / DAY_MS / horizon);
}

// Returns a NEW array ranked for the given mode (§4.3). Does not filter — callers
// decide which tasks belong in the list (not done, not drifted). Unknown mode → Balanced.
//   balanced: Matter ↓
//   quick:    Simplicity ↓ · Matter ↓
//   zone:     Urgency ↓ · Overdue ↓ (most overdue first; tasks within their horizon are equal) · Matter ↓
//   focus:    Importance ↓ · Matter ↓
// Full ties keep input order (Array.prototype.sort is stable).
function sortByMode(tasks, mode, now = Date.now()) {
  const matter = t => t.sc;
  const keys = {
    quick: [t => t.s, matter],
    zone:  [t => t.u, t => { const r = slipRatio(t, now) ?? 0; return r > 1 ? r : 0; }, matter],
    focus: [t => t.i, matter],
  }[mode] || [matter];
  return [...tasks].sort((a, b) => {
    for (const k of keys) {
      const va = k(a) ?? -Infinity, vb = k(b) ?? -Infinity;
      if (va !== vb) return vb - va;
    }
    return 0;
  });
}

// Ties (F-017): neighbours the app has no reason to separate share one number, like in sports: 2, 2, 2, 5.
// Same score and, in a mode, same level on the axis that sorts the list; in Stay ahead, an overdue task is
// ahead for a reason, so it is never tied. Takes a ranked list, returns [{ t, n, size }].
function withRanks(ranked, mode, now = Date.now()) {
  const axis = { quick:'s', zone:'u', focus:'i' }[mode];
  const tied = (a, b) => a.sc === b.sc && (!axis || a[axis] === b[axis]) &&
    (mode !== 'zone' || ((slipRatio(a, now) ?? 0) <= 1 && (slipRatio(b, now) ?? 0) <= 1));
  const out = ranked.map((t, k) => ({ t, n: k + 1, size: 1 }));
  for (let k = 1; k < out.length; k++) if (tied(out[k - 1].t, out[k].t)) out[k].n = out[k - 1].n;
  const count = {};
  out.forEach(x => { count[x.n] = (count[x.n] || 0) + 1; });
  out.forEach(x => { x.size = count[x.n]; });
  return out;
}

// Rank among active tasks, by score (spec §2.3): "#4 of 23". Someday and finished tasks don't count.
// Tied tasks share a number, as on Home. `t` can be a task from the list or one that isn't saved yet.
function rankOf(t, tasks) {
  const others = tasks.filter(x => x.id !== t.id && !x.done && !isDrifted(x));
  return { n: others.filter(x => x.sc > t.sc).length + 1, total: others.length + 1 };
}

// Where a new task lands: its place in the Balanced list, and the `size` rows around it.
function landing(t, tasks, size) {
  const ranked = withRanks(sortByMode([...tasks.filter(x => x.id !== t.id && !x.done && !isDrifted(x)), t], 'balanced'), 'balanced');
  const index  = ranked.findIndex(x => x.t === t);
  const from   = Math.max(0, Math.min(index - Math.floor((size - 1) / 2), ranked.length - size));
  return { index, n: ranked[index].n, total: ranked.length, rows: ranked.slice(from, from + size).map(x => ({ t: x.t, n: x.n, me: x.t === t })) };
}

// Finishing a task that has a Blueprint (bricks laid or steps planned) goes through a review first (F-019).
function hasBlueprint(t) { return (t.bricks || []).length + (t.planned || []).length > 0; }

// Fields to apply when the Urgency rating is saved — in the panel, triage or the Drift box (§4.5).
// Any save restarts the urgency clock, even with the same value ("still accurate").
function rerateUrgency(t, u, now = Date.now(), via = 'drift') {
  const sc = calcScore(t.i, u, t.s);
  return { u, sc, tier: getTier(sc), urgencySetAt: now, urgencyLog: nextUrgencyLog(t, { i:t.i, u, s:t.s }, via, now) };
}

// Urgency history (v26.2, F-010): one entry each time the urgency clock restarts. Recorded only —
// it never changes the score or the ranking. Call it BEFORE changing the task; returns a NEW array.
//   ts · from → to (same value = confirmed) · i, s at that moment · bricks laid since the previous rating
//   via: 'new'      rating given when the task was created or triaged
//        'drift'    answered in the Drift box
//        'panel'    Urgency saved in the task panel
//        'score'    desktop Apply that changed only Importance/Simplicity (restarts the clock, but
//                   isn't an urgency decision — leave it out when counting snoozes)
//        'baseline' the rating a task already had when its history started (no i, s, bricks: unknown)
// Older tasks get their baseline here, on their first re-rate, NOT in migrateTask: adding a field to every
// task on load would mark them all as edited, and a stale device could then overwrite newer cloud edits.
function nextUrgencyLog(t, next, via, now = Date.now()) {
  const since = t.urgencySetAt ?? t.createdAt ?? now;
  const log = t.urgencyLog?.length ? t.urgencyLog : [{ ts: since, from: null, to: t.u, via: 'baseline' }];
  const bricks = (t.bricks || []).filter(b => b.ts > since).length;
  return [...log, { ts: now, from: t.u, to: next.u, i: next.i, s: next.s, bricks, via }];
}

// The Someday task that comes back for a fresh look (v27 spec §7): the one left alone the
// longest, after at least 28 days of rest; in a tie, the higher score. null when none has rested enough.
const IDEA_REST_DAYS = 28;   // twice the Later horizon
function freshIdea(tasks, now = Date.now()) {
  const since = t => t.urgencySetAt ?? t.createdAt;
  return tasks
    .filter(t => isDrifted(t) && since(t) != null && now - since(t) >= IDEA_REST_DAYS * DAY_MS)
    .sort((a, b) => since(a) - since(b) || b.sc - a.sc)[0] || null;
}

// "A fresh look" order: tasks past their horizon (most overdue first), then one Someday task
// at most. `exclude` = ids already reviewed this session; `ideaSeen` = this session's idea was answered.
function driftQueue(tasks, now = Date.now(), exclude, ideaSeen = false) {
  const skip = new Set(exclude || []);
  const slipping = tasks
    .filter(t => !t.done && !isDrifted(t) && !skip.has(t.id) && (slipRatio(t, now) ?? 0) > 1)
    .sort((a, b) => slipRatio(b, now) - slipRatio(a, now));
  const idea = ideaSeen ? null : freshIdea(tasks, now);
  return idea && !skip.has(idea.id) ? [...slipping, idea] : slipping;
}

// Was a brick laid on this task today? (local time: stops at midnight)
function movedToday(t, now = Date.now()) {
  const today = new Date(now).toDateString();
  return (t.bricks || []).some(b => new Date(b.ts).toDateString() === today);
}

// ─── SHARED HELPERS ──────────────────────────────────────────────────────────

// Last meaningful interaction — brick, edit, creation, or done; not panel views.
function lastTouchedTs(t) {
  const pts = [t.createdAt];
  if (t.doneAt)         pts.push(t.doneAt);
  if (t.edits?.length)  pts.push(Math.max(...t.edits));
  if (t.bricks?.length) pts.push(Math.max(...t.bricks.map(b => b.ts)));
  return Math.max(...pts);
}

function fmtDuration(ms) {
  if (ms < 60000) return 'just now';
  const m = Math.round(ms/60000), h = Math.round(ms/3600000), d = Math.round(ms/DAY_MS);
  if (m < 60) return `${m}m`; if (h < 24) return `${h}h`;
  if (d <  7) return `${d}d`; if (d < 30) return `${Math.round(d/7)}w`;
  return `${Math.round(d/30)}mo`;
}
function fmtAgo(ts) {
  const ms = Date.now() - ts;
  return ms < 60000 ? 'just now' : fmtDuration(ms) + ' ago';
}

// Slipping badge text (spec §4.5): a question citing the user's own rating — "Still “Soon”?".
// No duration; severity is carried by colour. null when the rating is still within its horizon.
function urgencyAgeLabel(t, now = Date.now()) {
  const r = slipRatio(t, now); if (r === null || r <= 1) return null;
  return SLIP_BADGE(URG_WORDS[t.u]);
}

// How long ago the urgency was rated, in natural language — shown only on demand
// (task page, A fresh look): "today", "yesterday", "3 days ago", "last week", "3 weeks ago", "over a month ago".
function ratedAgoPhrase(t, now = Date.now()) {
  if (!t) return null;
  const since = t.urgencySetAt ?? t.createdAt; if (since == null) return null;
  const d = Math.max(0, (now - since) / DAY_MS);
  if (d < 1)  return 'today';
  if (d < 2)  return 'yesterday';
  if (d < 7)  return `${Math.floor(d)} days ago`;
  if (d < 14) return 'last week';
  if (d < 30) return `${Math.floor(d / 7)} weeks ago`;
  return 'over a month ago';
}

function esc(s)         { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

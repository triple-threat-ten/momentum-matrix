// copy.js — all user-facing strings. No logic, no DOM. Edit here for copy reviews.
// v27 — To Be Frank. Strings follow claude/podium-v27-spec.md.
const APP_NAME    = 'To Be Frank';
const APP_VERSION = 'v27 preview · step 2b';

// ─── AXIS LABELS ─────────────────────────────────────────────────────────────
const IMP_WORDS  = ['', 'Trivial', 'Useful', 'Important', 'Critical'];
const URG_WORDS  = ['', 'Someday', 'Later', 'Soon', 'Now'];
const SIM_WORDS  = ['', 'Heavy', 'Tricky', 'Manageable', 'Effortless'];
// ─── TIERS (only the finished-task window still uses them, until v27 step 4) ─
const TIER_UI = {
  fire:     { color:'var(--fire)' },
  activate: { color:'var(--activate)' },
  queue:    { color:'#3a5c05' },
  latent:   { color:'#0e9a8e' },
  someday:  { color:'var(--someday)' },
};
function tierUI(key) { return TIER_UI[key] || TIER_UI.someday; }

// ═══ MAIN SCREEN ═════════════════════════════════════════════════════════════

// ─── Top bar ─────────────────────────────────────────────────────────────────
const TIDY_LABEL    = 'Tidy up';
const TIDY_ARIA     = (n) => n ? `Tidy up, ${n} thing${n === 1 ? '' : 's'} waiting` : 'Tidy up, nothing waiting';
const TIDY_NEW      = (n) => `New, ${n}`;            // captured, not rated yet
const TIDY_LOOK     = (n) => `A fresh look, ${n}`;   // ratings past their horizon, plus one Someday task at most
const NEW_TASK      = 'New task';

// ─── Modes ───────────────────────────────────────────────────────────────────
// order: the line above the list. Number 1 has no line of its own above the name (F-014)
const MODE_UI = {
  balanced: { order:'' },
  quick:    { name:'Quick wins', order:'Easiest first.' },
  zone:     { name:'Stay ahead', order:'Most pressing first.' },
  focus:    { name:'Focus time', order:'Most important first.' },
};
const MOVED_TODAY  = 'Moved forward today.';
const HEAVY_LINE   = (n) => `${n} of your top 5 are heavy.`;

// ─── Number 1 ────────────────────────────────────────────────────────────────
// Balanced: the three ratings as one sentence.
const URG_SAID     = ['', 'it’s for someday', 'it can wait its turn', 'it’s coming up soon', 'it’s for today'];
const LEAD_SAID    = (imp, sim, u) => `You said it’s ${imp} and ${sim}, and ${URG_SAID[u]}.`;
// In a mode: the exact label of the axis that sorts the list, then what that level means (F-014).
const LEAD_MEANS   = (labelHtml, meaning) => `You said ${labelHtml}. ${meaning}`;
// One sentence per level (spec §4.2), on number 1 and while rating.
const LEVEL_MEANS  = {
  i: ['', 'Skip it and nobody notices.', 'Good to have, cheap to skip.', 'Skipping it would set you back.', 'Skipping it would do real damage.'],
  u: ['', 'No rush at all. It can rest.', 'It can wait its turn.', 'Not right away, but coming up.', 'It can’t wait.'],
  s: ['', 'Needs a clear head and time.', 'Something to figure out first.', 'You know the first step.', 'You could start now, even tired.'],
};
const CANT_WAIT    = 'Can’t wait';
const SCORE_ARIA   = (sc) => `Score ${sc}`;
// Ties (F-017). lead: tied with number 1 · above: tied with a task on the first screen · more: tied tasks out of sight
const TIE_LINE     = ({ lead, above, more, rows }) =>
  lead  ? 'Same score as number 1. Your pick.' :
  above ? `Same score as number ${above} on your first screen. Your pick.` :
  more  ? (rows > 1 ? `Same score, and ${more} more in Everything else. Your pick.` : `Same score as ${more} more in Everything else. Your pick.`) :
  'Same score. Your pick.';
const NEXT_STEP    = (text) => `Next: ${text}`;
const HERO_CTA     = 'I’m on it';
const HERO_DONE    = 'Task finished';
const PICKER_LABEL  = 'How long?';
const PICKER_CANCEL = 'Not now';
const MARK_DONE    = 'Task finished';
const BRICKS_ARIA  = (n) => `${n} step${n === 1 ? '' : 's'} ticked so far`;
const BLUEPRINT    = 'Blueprint';
const TICKED       = (name) => `Off your mind: ${name.length > 40 ? name.slice(0, 38) + '…' : name}`;
const LOGO_ARIA    = 'To Be Frank, back to Balanced';
const MENU_ARIA    = 'Menu: sync, export, import, reset';

// ─── Finishing a task that has a Blueprint (F-019) ───────────────────────────
const _few         = (n) => ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][n] || String(n);
const REVIEW_BACK  = 'Not yet';
const _Few         = (n) => { const w = _few(n); return w[0].toUpperCase() + w.slice(1); };
const REVIEW_LINE  = (planned) => planned
  ? `${_Few(planned)} step${planned === 1 ? ' isn’t' : 's aren’t'} ticked. Is the task finished anyway?`
  : 'Every step is ticked. Is the task finished?';
const REVIEW_YES   = 'Yes, it’s finished';
const REVIEW_ADD   = 'Add something you did', REVIEW_ADD_PH = 'What else did you do?';

// ─── Steps (task page and review) ────────────────────────────────────────────
const STEP_EDIT = 'Edit', STEP_SAVE = 'Save', STEP_CANCEL = 'Cancel', STEP_ADD = 'Add', STEP_DROP = 'Not needed', STEP_REMOVE = 'Remove';
const STEP_BLANK   = 'A step';          // a ticked step with no text
const STEP_NEXT    = 'Next';
const STEP_TICK    = (text) => `Tick: ${text}`, STEP_UNTICK = (text) => `Untick: ${text}`;
const STEP_REMOVED = 'Step removed', STEP_UNTICKED = 'Back in your plan';

// ─── Finished ────────────────────────────────────────────────────────────────
const FINISH_TITLE = 'That’s off your mind.';
const FINISH_FACTS = (days, bricks) =>
  (days < 1 ? 'On and off your list the same day. ' : `It was on your list for ${days === 1 ? 'one day' : `${days} days`}. `) +
  (bricks ? `You got there in ${_few(bricks)} step${bricks === 1 ? '' : 's'}.` : 'Finished in one go.');
const FINISH_BACK  = 'Back to your list';

// Grey badge = a question that cites the user's own rating. No duration.
const SLIP_BADGE       = (word) => `Still “${word}”?`;
const SLIP_BADGE_TITLE = 'Rated a while ago. Open the rating';
// Rating age — shown only on demand (task panel, A fresh look). Natural language, no "7d".
const RATED_AGO        = (word, ago) => `You rated this “${word}” ${ago}`;
const RATED_AGO_SHORT  = (word, ago) => `Rated “${word}” ${ago}`;
// Running session
const SESSION_KICKER = 'You’re on it';
const SESSION_PAUSED = 'Paused';
const SESSION_PAUSE  = 'Pause', SESSION_RESUME = 'Resume', SESSION_STOP = 'Stop';
const SESSION_STOP_CLOCK = 'Stop the clock';          // on number 1 and on the task page
const SESSION_CHIP   = 'On it';                       // on a row
const SESSION_ARIA   = 'Clock';
const SESSION_OPEN   = (name) => `Open ${name}`;

// ─── Empty list ──────────────────────────────────────────────────────────────
const EMPTY_TITLE = 'Nothing left to carry.';
const EMPTY_TEXT  = 'Your list is clear.';

// ─── Everything else ─────────────────────────────────────────────────────────
const ALL_TITLE    = 'Everything else';
const ALL_LINK     = (tasks, ideas) =>
  tasks ? `Everything else, ${tasks} task${tasks === 1 ? '' : 's'}` : ideas ? `Everything else, ${ideas} for someday` : 'Everything else';
const ALL_BACK     = 'Back to your list';
const ALL_TASKS    = 'Further down';
const ALL_NO_TASKS = 'Nothing further down. What you see on the first screen is all there is.';
const ALL_IDEAS    = (n) => n ? `Someday, ${n}` : 'Someday';
const ALL_NO_IDEAS = 'Nothing set aside for someday.';
const ALL_DONE     = (n) => `Finished, ${n}`;
const SEARCH_OPEN  = 'Search';
const SEARCH_HINT  = 'Search your tasks';
const SEARCH_DONE  = 'Finished';
const SEARCH_IN    = { note:'Note', step:'Step' };
const SEARCH_NONE  = (q) => `Nothing matches “${q}”.`;

// ═══ A FRESH LOOK (old Drift box) ═══════════════════════════════════════════════════════════════
const DB_QUESTION    = 'How urgent is it now?';
const DB_DONE        = 'Already finished';
const DB_LET_GO      = 'Let it go (delete)';
const DB_COMING_UP   = 'Coming up';
const DB_SEE_ALL     = (n) => `See all ${n}`;
const DB_SEE_LESS    = 'Hide list';
const DB_PROGRESS    = (pos, total) => `${pos} of ${total}`;
const DB_END_TITLE   = 'Your list is yours again.';
const DB_END_SUB     = 'Every rating is up to date.';
const DB_CLOSE       = 'Close';
const REASON_DRIFTED = 'You set this aside for someday';
const UNDO_LET_GO    = (name) => `Deleted: ${name.length > 40 ? name.slice(0, 38) + '…' : name}`;

// ═══ QUICK CAPTURE ═══════════════════════════════════════════════════════════
const CAP_LABEL    = 'What’s on your mind?';
const CAP_PH       = 'Type it, let it go';
const CAP_SAVE     = 'Save for later';
const CAP_RATE     = 'Rate now', CAP_RATE_KEYS = 'Shift + Enter';
const CAP_CLOSE    = 'Close';
const CAP_SAVED    = 'Saved to New';

// ═══ RATING A NEW TASK (spec §4.2, §4.3) ═════════════════════════════════════
const RATE_Q       = { i:'How important?', u:'How pressing?', s:'How easy?' };
const RATE_WORDS   = { i:IMP_WORDS, u:URG_WORDS, s:SIM_WORDS };
const RATE_TO_GO   = ['', 'One answer to go', 'Two answers to go', 'Three answers to go'];
const RATE_ADD     = 'Add task';
const RATE_SOMEDAY = 'Keep it for someday';
const RATE_PICK    = 'Pick one', RATE_NEXT = 'Next';      // first rating ever: one question per screen
const RATE_POS     = (pos, total) => `${pos} of ${total}`;
const RATE_SKIP    = 'Skip for now';
const RATE_BACK    = 'Back';
const SCORE_LABEL  = 'Score';
const RANK_N       = (n) => `#${n}`;
const RANK_OF      = (total) => `of ${total}`;
const LET_GO       = 'Let it go (delete)';
// Where it lands
const LAND_TITLE   = (n, total) => `#${n} of ${total}.`;
const LAND_LINE    = (index) =>
  index === 0 ? 'You made the call. This one goes first.' :
  index < 5   ? 'You made the call. It’s on your first screen.' :
  'You made the call. It waits its turn, out of sight.';
const LAND_OK      = 'Good, that’s my call';

// ═══ TASK PAGE (spec §5) ═════════════════════════════════════════════════════
const TASK_BACK    = 'Back';
const TASK_RENAME  = 'Rename';
const TASK_NAME    = 'Task name';
const TASK_SOMEDAY = 'Someday';
const TASK_RATING  = 'Your rating', TASK_CHANGE = 'Change', TASK_MY_CALL = 'That’s my call';
const TASK_NOTE    = 'Note', TASK_NOTE_PH = 'Anything worth remembering';
const PLAN_HINT    = 'Tap a step to start it. Tick it if it’s behind you.';
const PLAN_FIRST   = 'Plan a first step', PLAN_MORE = 'Plan another step';
const PLAN_COUNT   = (planned, ticked) => [planned ? `${planned} to go` : '', ticked ? `${ticked} ticked` : ''].filter(Boolean).join(', ');
const DAY_TODAY    = 'Today', DAY_YESTERDAY = 'Yesterday';

// ─── Timer ("I'm on it" → session) ───────────────────────────────────────────
const TIMER_BRICK_TITLE = 'Time’s up. What did you just do?';
const TIMER_BRICK_SUB   = 'One sentence is enough.';
const TIMER_BRICK_PH    = 'e.g. Finished the export, need to test it next…';
const TIMER_PARK_TITLE  = 'Where did you leave off?';
const TIMER_PARK_SUB    = 'A quick note, so it’s easy to pick up again.';
const TIMER_PARK_PH     = 'e.g. Got through the first half, the summary is next…';
const TIMER_BRICK_BTN   = 'Add it';
const TIMER_PARK_BTN    = 'Save it';
const TIMER_SKIP_BTN    = 'Skip';
const TIMER_RESUME_BTN  = 'Keep going';
const STEP_ADDED        = 'Added to the Blueprint';

// ═══ COMPLETION ══════════════════════════════════════════════════════════════

// Finished tasks window — picked by number of finished tasks (goes in v27 step 4)
const CONGRATS = [
  { emoji:'🏆', h:'Look at that.',         s:'Real work, done. Every item here was a small act of will.' },
  { emoji:'🎯', h:'Solid progress.',       s:"These weren't going to do themselves. You made them happen." },
  { emoji:'✨', h:'Finished is beautiful.', s:'Each one made the next one lighter.' },
  { emoji:'🌿', h:'You moved the needle.', s:"The list got shorter. That's all progress ever is." },
  { emoji:'🎉', h:'Not bad at all.',       s:'This list is proof you showed up and did the thing.' },
];
const DONE_REOPEN_BTN = 'Reopen';

// One finished task (goes in v27 step 4)
const TROPHY_MSGS = [
  { emoji:'🏆', h:'Nailed it.' },
  { emoji:'✅', h:'Off the list.' },
  { emoji:'🎯', h:'Delivered.' },
  { emoji:'🌿', h:'One less thing.' },
  { emoji:'⚡', h:'You made it happen.' },
  { emoji:'🎉', h:"That one's off the list." },
];
const TROPHY_KPI_TIME   = 'Time on the list';
const TROPHY_KPI_BRICKS = 'Steps ticked';
const TROPHY_KPI_SCORE  = 'Score';
const TROPHY_NO_BRICKS  = 'Finished in one go.';
const TROPHY_SUB_DONE   = (duration, sc) => `Finished in ${duration} · score ${sc}`;
const TROPHY_SUB_NODONE = (sc) => `Score ${sc}`;
const TROPHY_EVENTS   = { created:'Added', rated:'Rated', done:'Finished' };
const CONGRATS_COUNT  = (n) => `${n} task${n === 1 ? '' : 's'} finished.`;

// ═══ CONFIRMATIONS & DATA ════════════════════════════════════════════════════
const CONFIRM_SWITCH_TIMER = (from, to) => `Stop "${from}" and start "${to}"?`;
const RESET_CONFIRM        = 'Erase every task on this device, new ones included? This can’t be undone.';

// ═══ SYNC (v26.2 — spec claude/halo-inbox-sync-v1-spec.md §3) ═══════════════
// First-pass strings; the full copy pass happens in build session ④.
const SYNC_SIGNIN_BTN   = '⇅ sign in or create an account';
const SYNC_EMAIL_PH     = 'your email';
const SYNC_SEND_BTN     = 'email me a code';
const SYNC_SIGNOUT_BTN  = 'sign out';
const SYNC_CODE_HINT    = (email) => `Code sent to ${email}. Type it here, in this browser.`;
const SYNC_CODE_PH      = '6-digit code';
const SYNC_VERIFY_BTN   = 'sign in';
const SYNC_CODE_INVALID = '⚠ That code didn’t work. It may have expired: send a new one.';
const SYNC_LINK_FAILED_VERIFY = '⚠ Could not check the code. Check your connection and try again.';
const SYNC_RATE_LIMITED = '⚠ Too many sign-in emails. Wait a minute, then try again.';
const SYNC_STATUS = {
  off:              'Not signed in',
  syncing:          'Syncing…',
  ok:               (ago) => `Synced · ${ago}`,
  waiting:          (n) => `${n} change${n === 1 ? '' : 's'} waiting`,
  offline:          (n) => `Offline · ${n} change${n === 1 ? '' : 's'} waiting`,
  offlineIdle:      'Offline',
  paused:           (n) => n ? `Sync paused · ${n} change${n === 1 ? '' : 's'} waiting` : 'Sync paused',
  expired:          (n) => n ? `Signed out · ${n} change${n === 1 ? '' : 's'} waiting` : 'Signed out',
  signedOutWaiting: (n) => n ? `Signing in… · ${n} change${n === 1 ? '' : 's'} waiting` : 'Signing in…',
};
const SYNC_ERROR_TOAST  = '⚠ Sync is paused. Your changes are safe on this device and will sync later.';
const SYNC_LINK_FAILED  = '⚠ Could not send the sign-in email. Check your connection and try again.';
const SYNC_UNAVAILABLE  = '⚠ Sync could not load. Check your connection, then reopen To Be Frank.';
const SYNC_EXPIRED      = '⚠ You’re signed out of sync. Your changes are safe here: sign in again from the menu to send them.';
const SYNC_SIGNIN_AGAIN = '⇅ sign in again';
const SYNC_OTHER_ACCOUNT = (email) => `⚠ This device syncs with ${email}. Sign out first to use another account.`;
// First opening
const WELCOME_TITLE      = 'To Be Frank';
const WELCOME_TEXT       = 'Rate your tasks honestly.\nKnow where to start.';
const WELCOME_EMAIL      = 'Your email';
const WELCOME_SEND       = 'Email me a code';
const WELCOME_SEND_HINT  = 'No password, just a 6-digit code.';
const JUNK_HINT          = 'Nothing yet? Check your junk folder.';
const WELCOME_VERIFY     = 'Sign in';
const WELCOME_BACK       = 'Use another email or get a new code';
const WELCOME_BUSY       = 'Signing you in…';
const WELCOME_LOCAL      = 'Try it without an account';
const WELCOME_LOCAL_HINT = 'Your tasks stay on this device only, and some browsers erase them if you don’t come back for a while.';
// Line above the list while not signed in
const ACCOUNT_BAR_LOCAL   = ['Your tasks are on this device only.', 'Sign in or create an account'];
const ACCOUNT_BAR_EXPIRED = ['You’re signed out. New changes stay on this device.', 'Sign in again'];
const WELCOME_CONTINUE   = 'Continue without an account';
const WELCOME_CONTINUE_HINT = (what, n) => `You have ${what} on this device. ${n === 1 ? 'It stays' : 'They stay'} here only, and some browsers erase ${n === 1 ? 'it' : 'them'} if you don’t come back for a while.`;
// First sign-in on a device that already has its own tasks. Buttons: [label, explanation]
const _syncCount = ({ tasks, inbox }) => {
  const t = `${tasks} task${tasks === 1 ? '' : 's'}`, i = `${inbox} new task${inbox === 1 ? '' : 's'}`;
  return !inbox ? t : !tasks ? i : `${t} and ${i}`;
};
const SYNC_MERGE_TITLE   = 'Which tasks should this device keep?';
const SYNC_MERGE_TEXT    = (here, account) => `This device has ${_syncCount(here)}. Your account has ${_syncCount(account)}. Finished tasks are counted too. A backup of this device downloads first.`;
const SYNC_MERGE_USE     = ['Use my account’s tasks', 'Recommended. Replaces what’s on this device.'];
const SYNC_MERGE_ADD     = ['Add this device’s tasks to my account', 'Keeps both. You may need to remove a few duplicates.'];
const SYNC_MERGE_LATER   = ['Not now', ''];
const SYNC_MERGE_SKIPPED = 'Nothing was changed. This device isn’t syncing.';
const SYNC_DELETE_BTN     = 'delete my cloud data';
const SYNC_DELETE_OK      = 'Delete';
const SYNC_DELETE_CONFIRM = (email) => `Delete the account ${email} and everything it stores online? This can’t be undone. A backup file downloads first. Your tasks stay on this device, but your devices stop syncing.`;
const SYNC_DELETED        = 'Your cloud data is deleted. Your tasks are still on this device.';
const SYNC_ACCOUNT_GONE   = 'Your cloud data was deleted from another device. Your tasks are still here, but this device no longer syncs.';
const SYNC_DELETE_FAILED  = '⚠ Could not delete your cloud data. Nothing was changed. Try again in a moment.';
const SYNC_DELETE_OFFLINE = '⚠ Sync needs to be up to date first. Check your connection, then try again.';
const IMPORT_CONFIRM      = (t, n) => `Import ${_syncCount({ tasks: t, inbox: n })}? ${t + n === 1 ? 'It replaces' : 'They replace'} your current tasks.`;
const IMPORT_SYNC_NOTE    = ' You’re signed in, so they’ll be replaced on all your devices.';
const TRIAGE_HANDLED_ELSEWHERE = 'That one was already handled on another device.';
const SYNC_SIGNOUT_CONFIRM = (waiting) =>
  (waiting ? `${waiting} change${waiting === 1 ? ' hasn’t' : 's haven’t'} synced yet and will be lost. ` : '') +
  'Sign out and remove synced tasks from this device? A backup file downloads first. Your account keeps everything.';

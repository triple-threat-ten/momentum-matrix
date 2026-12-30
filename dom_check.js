#!/usr/bin/env node
// ─── Momentum Matrix — DOM Integrity Check ───────────────────────────────────
// Verifies that every element ID referenced in app.js exists in index.html,
// and that every data-action used in HTML is handled in app.js.
//
// Usage:  node dom_check.js
// Requires: Node.js (no external dependencies)

const fs   = require('fs');
const path = require('path');

const ROOT     = __dirname;
const HTML     = path.join(ROOT, 'index.html');
const APP_JS   = path.join(ROOT, 'app.js');

// ─── Helpers ─────────────────────────────────────────────────────────────────

function readFile(p) {
  if (!fs.existsSync(p)) { console.error(`✗ File not found: ${p}`); process.exit(1); }
  return fs.readFileSync(p, 'utf8');
}

function extractMatches(str, pattern) {
  const results = new Set();
  let m;
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
  while ((m = re.exec(str)) !== null) results.add(m[1]);
  return results;
}

// ─── Load files ──────────────────────────────────────────────────────────────

const html  = readFile(HTML);
const appJs = readFile(APP_JS);

// ─── 1. IDs declared in HTML ─────────────────────────────────────────────────

const htmlIds = extractMatches(html, /\bid="([^"]+)"/);

// ─── 2. IDs referenced via g() in app.js ─────────────────────────────────────
// g() is the shorthand for getElementById used throughout app.js

const gCalls = extractMatches(appJs, /\bg\('([^']+)'\)/);

// ─── 3. IDs referenced via getElementById in app.js ──────────────────────────

const getByIdCalls = extractMatches(appJs, /getElementById\('([^']+)'\)/);

// ─── 4. data-action values used in HTML ──────────────────────────────────────

// (in index.html and in the HTML built by app.js)
const actionsUsed = new Set([...extractMatches(html, /data-action="([\w-]+)"/), ...extractMatches(appJs, /data-action="([\w-]+)"/)]);

// ─── 5. data-action values handled in app.js switch ─────────────────────────

const actionsHandled = extractMatches(appJs, /case '([^']+)':/);

// ─── 6. querySelector('#id') calls ───────────────────────────────────────────

const queriedIds = new Set();
const qsRe = /querySelector\(['"`]#([a-zA-Z][\w-]*)['"`]\)/g;
let qm;
while ((qm = qsRe.exec(appJs)) !== null) queriedIds.add(qm[1]);

// ─── Combine all referenced IDs ───────────────────────────────────────────────

const allReferencedIds = new Set([...gCalls, ...getByIdCalls, ...queriedIds]);

// ─── Known dynamic IDs (built at runtime, not static in HTML) ────────────────
// Skipped by check 1.

const DYNAMIC_PREFIXES = [];
const KNOWN_FALSE_POSITIVES = new Set([
  // Edit fields built while they are used: a step's text, a task's name (v27 step 2)
  'stepInput', 'nameInput',
]);

// ─── Run checks ──────────────────────────────────────────────────────────────

let pass = 0, fail = 0, warn = 0;
const errors = [], warnings = [];

console.log('\n╔══════════════════════════════════════════════════════╗');
console.log('║     To Be Frank — DOM Integrity Check                ║');
console.log('╚══════════════════════════════════════════════════════╝\n');

// CHECK 1: All g() / getElementById / querySelector('#id') calls resolve
console.log('── Check 1: Element IDs referenced in app.js ───────────');
const missing = [];
for (const id of [...allReferencedIds].sort()) {
  if (KNOWN_FALSE_POSITIVES.has(id)) { warn++; warnings.push(`  SKIP (dynamic) : ${id}`); continue; }
  if (DYNAMIC_PREFIXES.some(p => id.startsWith(p))) { warn++; continue; }
  if (htmlIds.has(id)) { pass++; }
  else { fail++; missing.push(id); }
}
if (missing.length) {
  missing.forEach(id => errors.push(`  MISSING in HTML : ${id}`));
  console.log(`  ✗ ${missing.length} missing ID(s):`);
  missing.forEach(id => console.log(`      ✗ ${id}`));
} else {
  console.log(`  ✓ All ${pass} referenced IDs found in HTML`);
}

// CHECK 2: All data-action values in HTML are handled in app.js
console.log('\n── Check 2: data-action coverage ───────────────────────');
const unhandledActions = [...actionsUsed].filter(a => !actionsHandled.has(a)).sort();
if (unhandledActions.length) {
  fail += unhandledActions.length;
  console.log(`  ✗ ${unhandledActions.length} unhandled action(s):`);
  unhandledActions.forEach(a => {
    console.log(`      ✗ ${a}`);
    errors.push(`  UNHANDLED action : ${a}`);
  });
} else {
  pass += actionsUsed.size;
  console.log(`  ✓ All ${actionsUsed.size} data-action values are handled`);
}

// CHECK 3: No references to known removed elements
console.log('\n── Check 3: Removed element guard ──────────────────────');
const REMOVED_IDS = [
  'addOverlay', 'addModal', 'btnAddClose', 'btnAddTask', 'taskInput',
  'addNote', 'addContextInput', 'addContextRow', 'scoreOrbTier', 'scoreOrbNudge',
  'impRange', 'urgRange', 'simRange', 'impWord', 'urgWord', 'simWord',
  'triageOverlay', 'triageTaskName', 'triageNote', 'triageProgress', 'triageTaskAge',
  'triageContextInput', 'triageContextRow', 'btnTriSend', 'btnTriSkip', 'btnTriDel',
  'btnTriageClose', 'tOrbCircle', 'tOrbRing', 'tOrbNum', 'tOrbTier',
  'tImp', 'tUrg', 'tSim',
  // v26 Contexts — Halo block, peek drawer, Board panel, treemap, Drift drawer, old modals
  'haloPanel', 'haloStreak', 'haloStreakDot', 'haloStreakText', 'haloBlock', 'haloViewDeep',
  'haloViewPicker', 'haloCard', 'haloPickerTask', 'haloTimerLabel', 'btnHaloAnother',
  'peekTrigger', 'peekTriggerText', 'peekCount', 'peekChevron', 'peekDrawer', 'peekDrawerInner',
  'actPage', 'boardPanel', 'boardPanelSub', 'btnBoard', 'btnBoardClose', 'boardCount',
  'bzFireBadge', 'bzActivationBadge', 'inboxStrip', 'inboxCards', 'btnTriage',
  'moodView', 'mvColFlow', 'mvColDeep', 'mvFlowList', 'mvDeepTreemap', 'mvFlowDone', 'mvDeepDone',
  'mvDriftWrap', 'mvDriftDrawer', 'mvDriftInner', 'mvDriftDone', 'mvParkedBadge', 'btnDriftShow',
  'mvFlowConfirm', 'mvDeepConfirm', 'mvDriftConfirm', 'btnDragApply', 'btnDragCancel',
  'fireOverlay', 'fireModalList', 'btnFireClose', 'stuckOverlay', 'stuckModalList', 'btnStuckClose',
  'parkedOverlay', 'parkedList', 'btnParkedClose',
  // v26 session ③ — old Drift box list modal
  'driftBoxModal', 'driftBoxList', 'driftBoxEmpty',
  // v26 session ④ — agency, context, dependencies/links, merge, panel drift prompt
  'panelDriftPrompt', 'panelDriftText', 'btnDriftKeep', 'btnDriftAction', 'pAvoidancePrompt', 'pAvoidanceText',
  'pCtxLinks', 'pCtxLinksVal', 'pCtxAgency', 'pCtxAgencyVal', 'pTabLinks', 'pTabAgency', 'pLinkedTasks',
  'panelContextRow', 'panelContextInput', 'linkSearchOverlay', 'linkSearchInput', 'linkSearchResults',
  'btnLinkSearchClose', 'linkTypeChooser', 'btnLinkBefore', 'btnLinkAfter', 'btnLinkMerge', 'btnLtcCancel',
  'mergeModalOverlay', 'btnMergeClose', 'btnMergeConfirm', 'mergeResultName', 'mergeResultNote', 'mImp', 'mUrg', 'mSim',
  // v27 step 1 — old main screen, old header
  'hdrDate', 'hdrActive', 'btnDriftBox', 'driftBoxCount', 'driftBoxTotal', 'btnInbox', 'inboxCount', 'viewTitle', 'ctxStatus',
  'menuSlotTop', 'menuSlotAll',
  // v27 step 2 — old task panel, sliders, score ring, triage bar, capture popover
  'overlay', 'panel', 'panelHandle', 'panelTriageBar', 'panelMenuWrap', 'btnPanelClose', 'btnPanelStart', 'btnPanelDone', 'btnPanelCreate',
  'pNameInput', 'pNote', 'pTier', 'pNudge', 'pOrbNum', 'pBrickList', 'pBrickCta', 'pPlanned', 'pScoreBar', 'pFormulaHint', 'pSegWrap',
  'eImp', 'eUrg', 'eSim', 'btnApplyScore', 'pfIdle', 'pfPicking', 'pfRunning', 'pfCreate', 'pfCountdown', 'captureWrap', 'rvInput',
  // v27 step 2b — the session card on Home (the clock bar replaces it)
  'haloSessionCard', 'hscKicker', 'hscTask', 'hmtCountdown', 'hscBtnPause', 'hmtStop', 'hmtOpen', 'taskNameInput',
  'modeCards', 'modeBar', 'fireBanner', 'nextCards', 'listSection', 'ctxFoot', 'btnSheetSearch',
];
const zombies = REMOVED_IDS.filter(id => {
  const re = new RegExp(`g\\('${id}'\\)|getElementById\\('${id}'\\)`);
  return re.test(appJs);
});
if (zombies.length) {
  fail += zombies.length;
  console.log(`  ✗ ${zombies.length} reference(s) to removed elements:`);
  zombies.forEach(id => {
    console.log(`      ✗ ${id}`);
    errors.push(`  ZOMBIE reference : ${id}`);
  });
} else {
  pass += REMOVED_IDS.length;
  console.log(`  ✓ No references to removed elements`);
}

// CHECK 4: Warn about stale IDs in HTML with no JS reference
console.log('\n── Check 4: Unreferenced IDs in HTML (advisory) ────────');
const IGNORE_UNREFERENCED = new Set([
  // IDs used only by CSS, aria, or label[for]
  'importInput', 'ctxMain', 'btnImport',
]);
const unreferenced = [...htmlIds].filter(id =>
  !allReferencedIds.has(id) &&
  !IGNORE_UNREFERENCED.has(id) &&
  !DYNAMIC_PREFIXES.some(p => id.startsWith(p))
).sort();
if (unreferenced.length) {
  console.log(`  ⚠  ${unreferenced.length} HTML ID(s) with no JS reference (may be CSS/aria only):`);
  unreferenced.slice(0, 10).forEach(id => console.log(`      ?  ${id}`));
  if (unreferenced.length > 10) console.log(`      … and ${unreferenced.length - 10} more`);
} else {
  console.log(`  ✓ No unreferenced IDs`);
}

// CHECK 5: only the agreed words reach the screen (v27 spec §2.6)
console.log('\n── Check 5: Words ──────────────────────────────────────');
const copy = readFile(path.join(ROOT, 'copy.js'));
const shown = [];
copy.split('\n').forEach((line, n) => {
  const code = line.replace(/(^|\s)\/\/.*$/, '');
  for (const m of code.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) shown.push([n + 1, (m[1] ?? m[2] ?? m[3]).replace(/\$\{[^}]*\}/g, ' ')]);
});
const visible = html.replace(/<!--[\s\S]*?-->|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]*>/g, ' ');
shown.push(['index.html', visible]);
const BANNED = /\b(bricks?|ideas?|inbox|triage|drift\w*|matter score|halo|podium|momentum|axis|dimension|completed?|rank)\b|how big|biggest|^done\b|mark (as )?done|🧱/i;
const bad = shown.filter(([, text]) => BANNED.test(text));
if (bad.length) { fail += bad.length; bad.forEach(([where, text]) => { console.log(`      ✗ ${where}: ${text.trim().slice(0, 90)}`); errors.push(`  WORD not agreed : ${where}`); }); }
else { pass += shown.length; console.log(`  ✓ ${shown.length} texts use the agreed words`); }

// ─── Summary ─────────────────────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════════════');
if (fail === 0) {
  console.log(`  ✓ ALL CHECKS PASSED  (${pass} checks, ${warn} skipped as dynamic)\n`);
} else {
  console.log(`  ✗ FAILED  —  ${fail} issue(s), ${pass} passed, ${warn} skipped\n`);
  errors.forEach(e => console.log(e));
  console.log('');
  process.exit(1);
}

'use strict';
// ModruleSync -- UI layer. Talks only to ModruleSyncEngine (match-engine.js) and the DOM; nothing
// here ever touches a network request, per the spec's own hard "zero-backend" requirement. Plain
// script (no ES module, no framework) so the page works from a local file:// open, not just when
// served over http/https.
//
// Interaction model for the Sort screen (drag/select/search) is a deliberate port of the real
// PGPatcher Load Order Editor's own first-ever drag-and-drop list (vortex-collection-tools'
// web/public/pgpatcher-app.js, ~lines 437-654) -- same shift-click range-select, ctrl/cmd-click
// toggle-select, search-highlights-not-hides, per-row enabled toggle with bulk-apply, and the
// "Priority order" undo-Sort-A-Z button. Deliberately NOT ported: Cut/Paste and conflict-winner/loser
// highlighting -- both are specific to the live Load Order Editor's own conflict-resolution workflow,
// outside this tool's scope (spec's own UI flow has no conflicts concept at all).

// ---------- Screen navigation ----------
var MS_SCREENS = ['screenUpload', 'screenReport', 'screenReconcile', 'screenSort', 'screenDownload'];
function showScreen(id) {
  MS_SCREENS.forEach(function (s) {
    document.getElementById(s).classList.toggle('hidden', s !== id);
  });
}

// ---------- State ----------
var msAuthorRules = null;
var msUserRules = null;
var msAuthorFileName = '';
var msUserFileName = '';

var msReport = null;          // { exact, normalized, review, newMods } -- see match-engine.js
var msReconcileWarned = false;

var msRankedNames = [];       // Sort screen, top -> bottom = highest -> lowest priority
var msUnrankedNames = [];
var msOriginalRankedOrder = []; // snapshot for the "Priority order" restore button
var msTags = new Map();       // name -> 'from-author' | 'own-rank' | 'hand-adjusted' (ranked panel display only)
var msEnabled = new Map();    // name -> boolean, seeded from the end-user's own file, user-editable
var msSelected = new Set();   // keys are `${panel}:${name}`
var msLastClicked = null;     // { panel, name } -- shift-click anchor
var msDragging = null;        // { names, fromPanel }
var msDownloadUrl = null;     // last-created object URL, revoked on rebuild/reset
var msLastSearchValue = {};   // panel -> last-seen search box value, for the scroll-to-match guard below

// ---------- Upload screen ----------
function showUploadError(message) {
  var box = document.getElementById('uploadError');
  box.textContent = message;
  box.classList.remove('hidden');
}
function hideUploadError() {
  document.getElementById('uploadError').classList.add('hidden');
}

function dropCardParts(slot) {
  var card = document.getElementById(slot === 'author' ? 'dropAuthor' : 'dropUser');
  return {
    card: card,
    empty: card.querySelector('.drop-card__empty'),
    filled: card.querySelector('.drop-card__filled'),
  };
}

function renderDropCard(slot) {
  var parts = dropCardParts(slot);
  var rules = slot === 'author' ? msAuthorRules : msUserRules;
  var fname = slot === 'author' ? msAuthorFileName : msUserFileName;
  document.getElementById(slot === 'author' ? 'authorFileName' : 'userFileName').textContent = fname;
  document.getElementById(slot === 'author' ? 'authorFileMeta' : 'userFileMeta').textContent = Object.keys(rules).length + ' mods';
  parts.card.classList.add('drop-card--filled');
  parts.empty.classList.add('hidden');
  parts.filled.classList.remove('hidden');
}

function resetDropCard(slot) {
  var parts = dropCardParts(slot);
  parts.card.classList.remove('drop-card--filled');
  parts.empty.classList.remove('hidden');
  parts.filled.classList.add('hidden');
}

function updateBuildReportBtn() {
  document.getElementById('buildReportBtn').disabled = !(msAuthorRules && msUserRules);
}

function handleFile(slot, file) {
  hideUploadError();
  var reader = new FileReader();
  reader.onload = function () {
    var parsed;
    try {
      parsed = ModruleSyncEngine.parseModrulesJson(String(reader.result));
    } catch (e) {
      showUploadError((slot === 'author' ? "Author's file: " : "Your file: ") + e.message);
      return;
    }
    if (Object.keys(parsed).length === 0) {
      showUploadError((slot === 'author' ? "Author's file" : "Your file") + " has no mods in it — nothing to match against.");
      return;
    }
    if (slot === 'author') { msAuthorRules = parsed; msAuthorFileName = file.name; }
    else { msUserRules = parsed; msUserFileName = file.name; }
    renderDropCard(slot);
    updateBuildReportBtn();
  };
  reader.onerror = function () {
    showUploadError("Couldn't read that file — try choosing it again.");
  };
  reader.readAsText(file);
}

function wireDropZone(slot, dropId, inputId, chooseBtnId) {
  var drop = document.getElementById(dropId);
  var input = document.getElementById(inputId);
  var chooseBtn = document.getElementById(chooseBtnId);

  chooseBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    input.click();
  });
  drop.addEventListener('click', function () { input.click(); });
  input.addEventListener('change', function () {
    if (input.files && input.files[0]) handleFile(slot, input.files[0]);
  });
  drop.addEventListener('dragover', function (e) {
    e.preventDefault();
    drop.classList.add('drop-card--dragover');
  });
  drop.addEventListener('dragleave', function () { drop.classList.remove('drop-card--dragover'); });
  drop.addEventListener('drop', function (e) {
    e.preventDefault();
    drop.classList.remove('drop-card--dragover');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) handleFile(slot, e.dataTransfer.files[0]);
  });
}
wireDropZone('author', 'dropAuthor', 'authorFileInput', 'chooseAuthorBtn');
wireDropZone('user', 'dropUser', 'userFileInput', 'chooseUserBtn');

document.getElementById('buildReportBtn').addEventListener('click', function () {
  if (!msAuthorRules || !msUserRules) return;
  msReport = ModruleSyncEngine.buildMatchReport(msAuthorRules, msUserRules);
  msReconcileWarned = false;
  msRenderReport();
  showScreen('screenReport');
});

// ---------- Match report screen ----------
document.querySelectorAll('.bucket__head[data-bucket]').forEach(function (head) {
  head.addEventListener('click', function () {
    var body = head.parentElement.querySelector('.bucket__body');
    if (body) body.classList.toggle('hidden');
  });
});

function msRenderReport() {
  var userCount = Object.keys(msUserRules).length;
  var authorCount = Object.keys(msAuthorRules).length;
  document.getElementById('reportSummary').textContent =
    userCount + ' of your mods checked against the author’s ' + authorCount + '.';

  document.getElementById('bucketExactCount').textContent = msReport.exact.length + ' mods';
  document.getElementById('bucketNormalizedCount').textContent = msReport.normalized.length + ' mods';
  document.getElementById('bucketReviewCount').textContent = msReport.review.length + ' mods';
  // Of the New mods bucket, the ones the player already ranked themselves keep that rank (below the
  // author's) -- see ModruleSyncEngine.buildSortState. Same rule, counted here so this line stays true.
  var ownRanked = msReport.newMods.filter(function (n) {
    var e = msUserRules[n];
    return ModruleSyncEngine.hasOwnRank(e) && e.enabled !== false;
  }).length;
  document.getElementById('bucketNewCount').textContent =
    msReport.newMods.length + ' mods — not in the author’s file, left exactly as they are.'
    + (ownRanked > 0
      ? ' ' + ownRanked + ' of your own ranked mod' + (ownRanked === 1 ? '' : 's') + ' keep'
        + (ownRanked === 1 ? 's its' : ' their') + ' rank, below the author’s.'
      : '')
    + ' Nothing to do here.';

  var exactList = document.getElementById('bucketExactList');
  exactList.innerHTML = '';
  msReport.exact.slice().sort(function (a, b) { return a.userName.localeCompare(b.userName); }).forEach(function (m) {
    var d = document.createElement('div');
    d.textContent = m.userName;
    exactList.appendChild(d);
  });

  // Disabled mods (see match-engine.js's `disabled` bucket): one quiet line, list behind "show list",
  // same pattern as the two matched buckets above. Hidden when there are none.
  var disabledNames = msReport.disabled || [];
  document.getElementById('bucketDisabled').classList.toggle('hidden', disabledNames.length === 0);
  document.getElementById('bucketDisabledCount').textContent =
    disabledNames.length + ' disabled mod' + (disabledNames.length === 1 ? '' : 's') + ' left as they are';
  var disabledList = document.getElementById('bucketDisabledList');
  disabledList.innerHTML = '';
  disabledNames.slice().sort(function (a, b) { return a.localeCompare(b); }).forEach(function (name) {
    var d = document.createElement('div');
    d.textContent = name;
    disabledList.appendChild(d);
  });

  var normList = document.getElementById('bucketNormalizedList');
  normList.innerHTML = '';
  msReport.normalized.slice().sort(function (a, b) { return a.userName.localeCompare(b.userName); }).forEach(function (m) {
    var d = document.createElement('div');
    d.textContent = m.userName + '  →  ' + m.authorName;
    normList.appendChild(d);
  });
}

document.getElementById('reportBackBtn').addEventListener('click', function () { showScreen('screenUpload'); });
document.getElementById('reportContinueBtn').addEventListener('click', function () {
  if (msReport.review.length > 0) {
    msRenderReconcile();
    showScreen('screenReconcile');
  } else {
    initializeSortState();
    showScreen('screenSort');
  }
});

// ---------- Reconciliation screen ----------
// Gating choice (flagged per the build task's own instruction, judgment call): proceeding with
// pending rows is NOT hard-blocked -- a first click on Continue shows a nudge and requires a second
// click to actually proceed, rather than disabling the button outright. Every fuzzy match already
// requires human confirmation before it's ever applied (match-engine.js never auto-applies tier 3),
// so a forced-proceed row just falls back to "unranked", the same safe default as if the user had
// clicked "Leave unranked"/"Not the same mod" themselves -- nothing is silently mismatched, only
// silently left for later. A hard block felt more annoying than useful for a list that could have a
// dozen-plus rows on a large real collection.
function msRenderReconcile() {
  var container = document.getElementById('reconcileRows');
  container.innerHTML = '';

  // Sorted alphabetically by "Your mod" (director's own request, live testing) -- a COPY, same
  // convention bucketExactList/bucketNormalizedList already use above, never msReport.review
  // itself: candidate counts, the Continue button's pending-count nudge, and
  // removeCandidateEverywhere all still need the underlying array's own identity/order untouched.
  // Puts near-duplicate names (a "- 2k"/"- 4k" variant pair, say) next to each other on screen --
  // exactly the situation this reconciliation screen most needs extra scrutiny for (see this same
  // session's own patchable-false leak, which was harder to notice for exactly this reason).
  msReport.review.slice().sort(function (a, b) { return a.userName.localeCompare(b.userName); }).forEach(function (row) {
    var stateClass = row.status === 'confirmed' ? ' reconcile-row--confirmed'
      : row.status === 'declined' ? ' reconcile-row--declined'
      : (row.candidates.length === 0 ? ' reconcile-row--none' : '');
    var div = document.createElement('div');
    div.className = 'reconcile-row' + stateClass;

    var modDiv = document.createElement('div');
    modDiv.className = 'reconcile-row__mod';
    var modLabel = document.createElement('div');
    modLabel.className = 'reconcile-row__label';
    modLabel.textContent = 'Your mod';
    var modName = document.createElement('div');
    modName.className = 'reconcile-row__name';
    modName.textContent = row.userName;
    modDiv.appendChild(modLabel);
    modDiv.appendChild(modName);
    div.appendChild(modDiv);

    var arrow = document.createElement('div');
    arrow.className = 'reconcile-row__arrow';
    arrow.textContent = '→';
    div.appendChild(arrow);

    var candDiv = document.createElement('div');
    candDiv.className = 'reconcile-row__candidate';
    if (row.candidates.length === 0 && row.status === 'confirmed') {
      // Real bug found live (2026-09-06): a zero-candidate row confirmed via the manual search
      // override (msToggleAuthorSearch) still fell into the "no candidate" branch below, which never
      // checked for 'confirmed' at all -- showing "No candidate found..." right next to a green
      // Confirmed badge, with no sign of what was actually picked.
      var pickedLabel = document.createElement('div');
      pickedLabel.className = 'reconcile-row__label';
      pickedLabel.textContent = 'Matched to';
      candDiv.appendChild(pickedLabel);
      var pickedName = document.createElement('div');
      pickedName.className = 'reconcile-row__name';
      pickedName.textContent = row.chosenAuthorName;
      candDiv.appendChild(pickedName);
    } else if (row.candidates.length === 0) {
      var noneMsg = document.createElement('div');
      noneMsg.textContent = row.status === 'declined'
        ? 'Marked as a different mod — will stay unranked.'
        : 'No candidate found above the match threshold (another row may have already claimed it).';
      candDiv.appendChild(noneMsg);
    } else {
      var top = row.candidates[0];
      var label = document.createElement('div');
      label.className = 'reconcile-row__label';
      label.appendChild(document.createTextNode('Best candidate'));
      var score = document.createElement('span');
      score.className = 'reconcile-row__score';
      score.textContent = Math.round(top.score * 100) + '% match';
      label.appendChild(score);
      candDiv.appendChild(label);

      var nameEl = document.createElement('div');
      nameEl.className = 'reconcile-row__name';
      nameEl.textContent = row.status === 'confirmed' ? (row.chosenAuthorName || top.authorName) : top.authorName;
      candDiv.appendChild(nameEl);

      // Why an upgrade pair matched: "4k to 2k: an upgrade" (the resolution word is ignored when
      // scoring, see match-engine.js scoreFor). Only for the candidate actually shown.
      var shownName = nameEl.textContent;
      var shownCand = row.candidates.filter(function (c) { return c.authorName === shownName; })[0];
      if (shownCand && shownCand.resolutionChange) {
        var rc = shownCand.resolutionChange;
        var resNote = document.createElement('div');
        resNote.className = 'reconcile-row__multi';
        resNote.textContent = rc.from + ' to ' + rc.to + ': ' + (rc.upgrade ? 'an upgrade' : 'a smaller version');
        candDiv.appendChild(resNote);
      }

      if (row.status === 'pending' && row.candidates.length > 1) {
        var multi = document.createElement('div');
        multi.className = 'reconcile-row__multi';
        var link = document.createElement('a');
        link.href = '#';
        var otherCount = row.candidates.length - 1;
        link.textContent = otherCount + ' other candidate' + (otherCount === 1 ? '' : 's');
        link.addEventListener('click', function (e) {
          e.preventDefault();
          msToggleCandidatePicker(row, candDiv);
        });
        multi.appendChild(link);
        candDiv.appendChild(multi);
      }
    }
    // Manual override -- real gap found live (2026-09-06): the scored candidates can rank the WRONG
    // entry above the real one (shared author-naming boilerplate can outweigh one genuinely
    // distinctive shared word), or there may be no candidate at all above the floor even though a
    // real match exists under a very different-looking name (a color/variant rename, a typo). Shown
    // on every still-pending row, candidates or not -- this is the fallback that always works
    // regardless of what the scorer did.
    if (row.status === 'pending') {
      var searchRow = document.createElement('div');
      searchRow.className = 'reconcile-row__multi';
      var searchLink = document.createElement('a');
      searchLink.href = '#';
      searchLink.textContent = '🔍 Search all of the author’s mods…';
      searchLink.addEventListener('click', function (e) {
        e.preventDefault();
        msToggleAuthorSearch(row, candDiv);
      });
      searchRow.appendChild(searchLink);
      candDiv.appendChild(searchRow);
    }
    div.appendChild(candDiv);

    var actions = document.createElement('div');
    actions.className = 'reconcile-row__actions';
    if (row.status === 'confirmed' || row.status === 'declined') {
      var statusEl = document.createElement('span');
      statusEl.className = 'reconcile-row__status';
      if (row.status === 'declined') statusEl.style.color = 'var(--text-muted)';
      statusEl.textContent = row.status === 'confirmed' ? '✓ Confirmed' : 'Left unranked';
      var undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'btn btn--ghost btn--small';
      undoBtn.textContent = 'Undo';
      undoBtn.addEventListener('click', function () { msUndoReconcileRow(row); });
      actions.appendChild(statusEl);
      actions.appendChild(undoBtn);
    } else if (row.candidates.length > 0) {
      var confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'btn btn--success btn--small';
      confirmBtn.textContent = '✓ Confirm match';
      confirmBtn.addEventListener('click', function () { msConfirmReconcileRow(row, row.candidates[0].authorName); });
      var declineBtn = document.createElement('button');
      declineBtn.type = 'button';
      declineBtn.className = 'btn btn--danger-ghost btn--small';
      declineBtn.textContent = 'Not the same mod';
      declineBtn.addEventListener('click', function () { msDeclineReconcileRow(row); });
      actions.appendChild(confirmBtn);
      actions.appendChild(declineBtn);
    } else {
      var leaveBtn = document.createElement('button');
      leaveBtn.type = 'button';
      leaveBtn.className = 'btn btn--ghost btn--small';
      leaveBtn.textContent = 'Leave unranked';
      leaveBtn.addEventListener('click', function () { msDeclineReconcileRow(row); });
      actions.appendChild(leaveBtn);
    }
    div.appendChild(actions);

    container.appendChild(div);
  });
}

function msToggleCandidatePicker(row, candDiv) {
  var existing = candDiv.querySelector('.reconcile-row__picker');
  if (existing) { existing.remove(); return; }
  var picker = document.createElement('div');
  picker.className = 'reconcile-row__picker';
  row.candidates.slice(1).forEach(function (c) {
    var opt = document.createElement('span');
    opt.className = 'reconcile-row__candidate-pick';
    opt.textContent = c.authorName + ' (' + Math.round(c.score * 100) + '% match)';
    opt.addEventListener('click', function () { msConfirmReconcileRow(row, c.authorName); });
    picker.appendChild(opt);
  });
  candDiv.appendChild(picker);
}

// Every author name tier 3 was allowed to consider (match-engine.js's own `authorPool`), live-
// filtered to exclude whatever any OTHER row has already confirmed this session -- exact/normalized
// matches are already excluded from authorPool itself (claimed before tier 3 ever runs). Lets the
// user recover from two real failure modes no amount of scoring-algorithm tuning fully closes: the
// right candidate scoring below the floor (or below a same-author-series decoy), and a genuine typo/
// rename between the two files. Text input, live-filtered as you type, closes on a pick.
function msToggleAuthorSearch(row, candDiv) {
  var existing = candDiv.querySelector('.reconcile-row__search');
  if (existing) { existing.remove(); return; }

  var wrap = document.createElement('div');
  wrap.className = 'reconcile-row__search';
  var input = document.createElement('input');
  input.type = 'text';
  input.className = 'reconcile-row__search-input';
  input.placeholder = 'Type to search the author’s full mod list…';
  var results = document.createElement('div');
  results.className = 'reconcile-row__search-results';

  function claimedByOtherRows() {
    var claimed = new Set();
    msReport.review.forEach(function (r) {
      if (r !== row && r.status === 'confirmed' && r.chosenAuthorName) claimed.add(r.chosenAuthorName);
    });
    return claimed;
  }
  function renderResults() {
    var q = input.value.trim().toLowerCase();
    var claimed = claimedByOtherRows();
    var pool = msReport.authorPool.filter(function (name) { return !claimed.has(name); });
    var matches = q ? pool.filter(function (name) { return name.toLowerCase().indexOf(q) !== -1; }) : pool;
    results.innerHTML = '';
    if (matches.length === 0) {
      var none = document.createElement('div');
      none.className = 'reconcile-row__search-empty';
      none.textContent = 'No matching mods.';
      results.appendChild(none);
      return;
    }
    matches.slice(0, 50).forEach(function (name) {
      var opt = document.createElement('div');
      opt.className = 'reconcile-row__candidate-pick';
      opt.textContent = name;
      opt.addEventListener('click', function () { msConfirmReconcileRow(row, name); });
      results.appendChild(opt);
    });
    if (matches.length > 50) {
      var more = document.createElement('div');
      more.className = 'reconcile-row__search-empty';
      more.textContent = matches.length - 50 + ' more — keep typing to narrow it down.';
      results.appendChild(more);
    }
  }
  input.addEventListener('input', renderResults);
  wrap.appendChild(input);
  wrap.appendChild(results);
  candDiv.appendChild(wrap);
  renderResults();
  input.focus();
}

function msResetReconcileNudge() {
  msReconcileWarned = false;
  document.getElementById('reconcileNudge').classList.add('hidden');
}

function msConfirmReconcileRow(row, authorName) {
  var cand = row.candidates.filter(function (c) { return c.authorName === authorName; })[0];
  // Real bug found live (2026-09-06): a manual search-pick (msToggleAuthorSearch) can confirm an
  // authorName that was never one of this row's own scored candidates at all -- falling back to -1
  // when `cand` isn't found would silently discard the real priority for exactly the case this
  // manual override exists to rescue. Read it straight from the author's own file instead.
  var authorEntry = msAuthorRules && msAuthorRules[authorName];
  var fallbackPriority = authorEntry && typeof authorEntry.priority === 'number' ? authorEntry.priority : -1;
  row.status = 'confirmed';
  row.chosenAuthorName = authorName;
  row.chosenPriority = cand ? cand.priority : fallbackPriority;
  // Claim this author entry everywhere else so two different unmatched mods can never both end up
  // confirmed against the same author priority.
  ModruleSyncEngine.removeCandidateEverywhere(msReport.review, authorName, row.userName);
  msResetReconcileNudge();
  msRenderReconcile();
}
function msDeclineReconcileRow(row) {
  row.status = 'declined';
  msResetReconcileNudge();
  msRenderReconcile();
}
function msUndoReconcileRow(row) {
  // Known, accepted v1 limitation (flagged in the handoff): undoing a confirmed match does NOT
  // restore that author entry to other rows it may have been silently removed from via
  // removeCandidateEverywhere above -- a rare double-undo edge case, not pursued further.
  row.status = 'pending';
  row.chosenAuthorName = null;
  row.chosenPriority = null;
  msRenderReconcile();
}

document.getElementById('reconcileBackBtn').addEventListener('click', function () { showScreen('screenReport'); });
document.getElementById('reconcileContinueBtn').addEventListener('click', function () {
  var pendingCount = msReport.review.filter(function (r) { return r.status === 'pending' && r.candidates.length > 0; }).length;
  if (pendingCount > 0 && !msReconcileWarned) {
    msReconcileWarned = true;
    var nudge = document.getElementById('reconcileNudge');
    nudge.textContent = '⚠ ' + pendingCount + ' mod' + (pendingCount === 1 ? '' : 's') + ' still need'
      + (pendingCount === 1 ? 's' : '') + ' review. Continuing now leaves ' + (pendingCount === 1 ? 'it' : 'them')
      + ' unranked — click Continue again to proceed anyway.';
    nudge.classList.remove('hidden');
    return;
  }
  msResetReconcileNudge();
  initializeSortState();
  showScreen('screenSort');
});

// ---------- Sort screen ----------
function initializeSortState() {
  // Author matches first, then the player's own already-ranked mods below them (see
  // ModruleSyncEngine.buildSortState for the rule and why).
  var state = ModruleSyncEngine.buildSortState(msUserRules, msReport);
  msRankedNames = state.ranked;
  msOriginalRankedOrder = msRankedNames.slice();
  msTags = state.tags;

  // Real data, director's own live testing (2026-09-06): of 1559 unranked mods in a real export, 497
  // were `patchable: false` in the user's own uploaded file -- vortex-collection-tools' own Load
  // Order Editor already determined, from real mesh/shader data, that these could never be patched
  // regardless of anything the author or this tool does. Pure noise with zero reason to ever drag
  // one into the ranked list. Same `patchable === false` convention already used in match-engine.js
  // (see its own tier-3 loop) -- a missing field imposes no extra restriction, so a plain native
  // PGPatcher modrules.json (never exported via this tool's own Load Order Editor, no `patchable`
  // field at all) still shows its full unranked list unfiltered, same as before this change.
  // buildFinalRules only ever writes an entry for a name in msRankedNames or msUnrankedNames, so a
  // mod excluded here (and never a ranked match either) gets NO entry at all in the final downloaded
  // file -- exactly what pgpApplyImportedModrules's own "a name with no entry is left completely
  // untouched" already expects for a mod that was never a real patch candidate to begin with.
  // (That patchable:false filter, and leaving disabled mods out, now live in buildSortState.)
  msUnrankedNames = state.unranked;

  msEnabled = new Map();
  Object.keys(msUserRules).forEach(function (name) {
    var existing = msUserRules[name] || {};
    msEnabled.set(name, existing.enabled !== undefined ? !!existing.enabled : true);
  });

  msSelected = new Set();
  msLastClicked = null;

  document.getElementById('sortLead').textContent =
    'Priorities are pre-filled from the author’s file. '
    + (state.ownRankedCount > 0
      ? state.ownRankedCount + ' of your own ranked mod' + (state.ownRankedCount === 1 ? '' : 's')
        + ' keep' + (state.ownRankedCount === 1 ? 's its' : ' their') + ' rank, below the author’s. The '
        + msUnrankedNames.length + ' other mod' + (msUnrankedNames.length === 1 ? '' : 's')
      : 'The ' + msUnrankedNames.length + ' mod' + (msUnrankedNames.length === 1 ? '' : 's'))
    + ' the author’s file didn’t include land'
    + (msUnrankedNames.length === 1 ? 's' : '') + ' on the right, same as PGPatcher’s own real "new mod" state —'
    + ' drag any of them into the ranked list to give them a priority; leave them where they are otherwise.';

  msRenderSortAll();
}

function msKey(panel, name) { return panel + ':' + name; }
function msPanelList(panel) { return panel === 'ranked' ? msRankedNames : msUnrankedNames; }
function msPanelId(panel, suffix) { return panel + suffix; }

// New Mods grouping (director's live-testing ask, 2026-12-02): names containing one of these terms
// are the ones most likely worth a manual look for PGPatcher, so they sort to the top of the panel.
// Plain case-insensitive SUBSTRING test on purpose, never a word-boundary regex: a real mod is named
// `...withParallax(Author's Choice)...`, with no break before "Parallax".
var MS_RELEVANT_TERMS = ['pbr', 'enb', 'parallax', 'complex material'];
function msIsLikelyRelevant(name) {
  var lower = name.toLowerCase();
  return MS_RELEVANT_TERMS.some(function (term) { return lower.indexOf(term) !== -1; });
}

// Render-time order for a panel. Ranked is the array as-is (its order IS the priority). New Mods is a
// sorted COPY: likely-relevant names A-Z, then everything else A-Z. msUnrankedNames itself is never
// touched here. Returns { names, dividerAt } where dividerAt is the index of the first "other" name,
// or -1 when one of the two groups is empty (no divider then).
function msDisplayOrder(panel) {
  var list = msPanelList(panel);
  if (panel !== 'unranked') return { names: list, dividerAt: -1 };
  var byName = function (a, b) { return a.localeCompare(b); };
  var relevant = list.filter(msIsLikelyRelevant).sort(byName);
  var other = list.filter(function (n) { return !msIsLikelyRelevant(n); }).sort(byName);
  return {
    names: relevant.concat(other),
    dividerAt: relevant.length > 0 && other.length > 0 ? relevant.length : -1
  };
}

function msToggleEnabled(panel, name) {
  var k = msKey(panel, name);
  var bulk = msSelected.has(k) && msSelected.size > 1;
  var newState = !msEnabled.get(name);
  if (bulk) {
    msSelected.forEach(function (sk) { msEnabled.set(sk.slice(sk.indexOf(':') + 1), newState); });
  } else {
    msEnabled.set(name, newState);
  }
  msRenderSortAll();
}

function msRenderList(panel) {
  var container = document.getElementById(msPanelId(panel, 'List'));
  var filter = document.getElementById(msPanelId(panel, 'SearchInput')).value.trim().toLowerCase();
  // Search-click/drag autoscroll fix, ported from the real Load Order Editor's own identical bug
  // (queue: pgpatcher-search-click-autoscroll) -- this file never got the fix when it was ported.
  // Only a REAL search-text change earns the scroll-to-first-match jump below; msRenderSortAll gets
  // called for all sorts of OTHER reasons (a click, a drop, a toggle) that leave the search box's own
  // value untouched, and re-snapping the view to the first match on every one of those made dragging
  // a row while a filter was active look completely broken -- the view yanked itself away mid-drag.
  var searchChanged = msLastSearchValue[panel] !== filter;
  msLastSearchValue[panel] = filter;
  container.innerHTML = '';
  var display = msDisplayOrder(panel);
  var names = display.names;
  var firstMatchRow = null;

  names.forEach(function (name, idx) {
    if (idx === display.dividerAt) {
      var divider = document.createElement('div');
      divider.className = 'pgp-row__divider';
      divider.textContent = 'Other mods';
      container.appendChild(divider);
    }
    var isMatch = !!filter && name.toLowerCase().indexOf(filter) !== -1;
    var k = msKey(panel, name);
    var row = document.createElement('div');
    row.className = 'pgp-row' + (msSelected.has(k) ? ' selected' : '') + (isMatch ? ' search-match' : '');
    row.draggable = true;
    row.setAttribute('data-panel', panel);
    row.setAttribute('data-name', name);
    if (isMatch && !firstMatchRow) firstMatchRow = row;

    var handle = document.createElement('span');
    handle.className = 'pgp-row__handle';
    handle.textContent = '::';
    row.appendChild(handle);

    if (panel === 'ranked') {
      var modEnabled = msEnabled.get(name);
      var isBulkTarget = msSelected.has(k) && msSelected.size > 1;
      var toggle = document.createElement('span');
      toggle.className = 'pgp-row__toggle' + (modEnabled ? ' enabled' : '');
      toggle.title = (modEnabled ? 'Will be patched' : 'Won’t be patched')
        + (isBulkTarget ? (' — click to toggle all ' + msSelected.size + ' selected mods') : ' — click to toggle');
      toggle.addEventListener('click', function (e) {
        e.stopPropagation();
        msToggleEnabled(panel, name);
      });
      row.appendChild(toggle);

      var rank = document.createElement('span');
      rank.className = 'pgp-row__rank';
      rank.textContent = String(idx + 1);
      row.appendChild(rank);
    }

    var nameEl = document.createElement('span');
    nameEl.className = 'pgp-row__name';
    nameEl.textContent = name;
    row.appendChild(nameEl);

    if (panel === 'ranked') {
      var tag = msTags.get(name);
      if (tag) {
        var tagEl = document.createElement('span');
        tagEl.className = 'pgp-row__tag ' + (tag === 'from-author' ? 'pgp-row__tag--applied'
          : tag === 'own-rank' ? 'pgp-row__tag--own' : 'pgp-row__tag--adjusted');
        tagEl.textContent = tag === 'from-author' ? 'from author' : tag === 'own-rank' ? 'your own rank' : 'hand-adjusted';
        row.appendChild(tagEl);
      }
    }

    row.addEventListener('click', function (e) {
      if (e.shiftKey && msLastClicked && msLastClicked.panel === panel) {
        // Shift-range follows what's on screen (New Mods shows a grouped copy, not the array order).
        var list = msDisplayOrder(panel).names;
        var a = list.indexOf(msLastClicked.name);
        var b = list.indexOf(name);
        var lo = Math.min(a, b), hi = Math.max(a, b);
        for (var i = lo; i <= hi; i++) msSelected.add(msKey(panel, list[i]));
      } else if (e.ctrlKey || e.metaKey) {
        if (msSelected.has(k)) msSelected.delete(k); else msSelected.add(k);
      } else {
        msSelected.clear();
        msSelected.add(k);
      }
      msLastClicked = { panel: panel, name: name };
      msRenderSortAll();
    });

    row.addEventListener('dragstart', function () {
      // Deliberately no re-render here even if this row wasn't already selected -- rebuilding the
      // DOM mid-drag would destroy the element the browser is currently dragging.
      if (!msSelected.has(k)) { msSelected.clear(); msSelected.add(k); }
      var draggedNames = Array.from(msSelected)
        .filter(function (s) { return s.indexOf(panel + ':') === 0; })
        .map(function (s) { return s.slice(panel.length + 1); });
      msDragging = { names: draggedNames, fromPanel: panel };
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', function () { row.classList.remove('dragging'); });
    row.addEventListener('dragover', function (e) { e.preventDefault(); });
    row.addEventListener('drop', function (e) {
      e.preventDefault();
      if (msDragging) msHandleDrop(panel, name);
    });

    container.appendChild(row);
  });

  // "No matches" feedback -- real confusion found live (2026-09-06): searching for a term with zero
  // real matches left the list looking untouched (nothing scrolled, nothing highlighted), which read
  // as "search is broken" rather than "search correctly found nothing". A row that happened to still
  // be selected from an earlier click made this worse -- its own blue selection outline looked like a
  // match highlight even though it had nothing to do with the current search text.
  if (filter && !firstMatchRow) {
    var noMatch = document.createElement('div');
    noMatch.className = 'pgp-row__no-match';
    noMatch.textContent = 'No matching mods.';
    container.appendChild(noMatch);
  }
  if (searchChanged && firstMatchRow) firstMatchRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
  container.addEventListener('dragover', function (e) { e.preventDefault(); });
  container.addEventListener('drop', function (e) {
    e.preventDefault();
    if (msDragging && e.target === container) msHandleDrop(panel, null);
  });
}

function msHandleDrop(targetPanel, beforeName) {
  if (!msDragging) return;
  var names = msDragging.names, fromPanel = msDragging.fromPanel;
  var fromList = msPanelList(fromPanel);
  for (var i = fromList.length - 1; i >= 0; i--) {
    if (names.indexOf(fromList[i]) !== -1) fromList.splice(i, 1);
  }
  var toList = msPanelList(targetPanel);
  var insertAt = toList.length;
  if (beforeName) {
    var foundAt = toList.indexOf(beforeName);
    if (foundAt !== -1) insertAt = foundAt;
  }
  toList.splice.apply(toList, [insertAt, 0].concat(names));

  // Any mod landing in Ranked as a result of a drag is, by definition, a hand adjustment -- "from
  // author" specifically means "still exactly where the author's own priority put it" (mockup's own
  // two-tag design). Leaving Ranked entirely drops the tag; there's nothing to tag in New Mods.
  if (targetPanel === 'ranked') {
    names.forEach(function (n) { msTags.set(n, 'hand-adjusted'); });
  } else {
    names.forEach(function (n) { msTags.delete(n); });
  }

  // Carry selection across the panel switch (delete the old `fromPanel:name` key, add the new
  // `toPanel:name` one) -- without this, a dragged row's stale selection key lingers in the panel it
  // just LEFT, so that panel's own selection-count readout keeps showing a nonzero count even once
  // it's empty. Caught live during this build's own browser verification pass.
  names.forEach(function (n) {
    if (msSelected.has(msKey(fromPanel, n))) {
      msSelected.delete(msKey(fromPanel, n));
      msSelected.add(msKey(targetPanel, n));
    }
  });

  msDragging = null;
  msRenderSortAll();
}

function msRenderSortAll() {
  msRenderList('ranked');
  msRenderList('unranked');
  document.getElementById('rankedCount').textContent = String(msRankedNames.length);
  document.getElementById('unrankedCount').textContent = String(msUnrankedNames.length);
  ['ranked', 'unranked'].forEach(function (panel) {
    var n = Array.from(msSelected).filter(function (sk) { return sk.indexOf(panel + ':') === 0; }).length;
    document.getElementById(msPanelId(panel, 'SelectionCount')).textContent = n > 0 ? (n + ' selected') : '';
  });
  // At-a-glance unchecked count -- see this element's own HTML comment for the real complaint this
  // answers. Ranked-only: New Mods has no per-row checkbox at all.
  var uncheckedCount = msRankedNames.filter(function (name) { return !msEnabled.get(name); }).length;
  var warningEl = document.getElementById('rankedUncheckedWarning');
  warningEl.textContent = uncheckedCount > 0 ? ('⚠ ' + uncheckedCount + ' unchecked') : '';
  warningEl.classList.toggle('hidden', uncheckedCount === 0);
}

function msWireToolbar(panel) {
  document.getElementById(msPanelId(panel, 'SearchInput')).addEventListener('input', msRenderSortAll);
  document.getElementById(msPanelId(panel, 'SortAzBtn')).addEventListener('click', function () {
    msPanelList(panel).sort(function (a, b) { return a.localeCompare(b); });
    msRenderSortAll();
  });
  document.getElementById(msPanelId(panel, 'SelectAllBtn')).addEventListener('click', function () {
    msPanelList(panel).forEach(function (name) { msSelected.add(msKey(panel, name)); });
    msRenderSortAll();
  });
  document.getElementById(msPanelId(panel, 'ClearSelBtn')).addEventListener('click', function () {
    Array.from(msSelected).forEach(function (sk) { if (sk.indexOf(panel + ':') === 0) msSelected.delete(sk); });
    msRenderSortAll();
  });
  document.getElementById(msPanelId(panel, 'InvertBtn')).addEventListener('click', function () {
    msPanelList(panel).forEach(function (name) {
      var k = msKey(panel, name);
      if (msSelected.has(k)) msSelected.delete(k); else msSelected.add(k);
    });
    msRenderSortAll();
  });
}
msWireToolbar('ranked');
msWireToolbar('unranked');

// Ranked panel only -- restores pgpOriginalRankedOrder's relative order for every mod still ranked;
// anything dragged INTO ranked since (not in that snapshot) is appended at the end, preserving its
// own relative order. A mod dragged OUT since is simply no longer in msRankedNames, correctly left
// alone in New Mods.
document.getElementById('rankedPriorityOrderBtn').addEventListener('click', function () {
  var snapshotSet = new Set(msOriginalRankedOrder);
  var stillPresent = msOriginalRankedOrder.filter(function (name) { return msRankedNames.indexOf(name) !== -1; });
  var draggedInSince = msRankedNames.filter(function (name) { return !snapshotSet.has(name); });
  msRankedNames = stillPresent.concat(draggedInSince);
  msRenderSortAll();
});

document.getElementById('sortBackBtn').addEventListener('click', function () { showScreen('screenReport'); });
document.getElementById('sortContinueBtn').addEventListener('click', function () {
  msBuildDownload();
  showScreen('screenDownload');
});

// ---------- Download screen ----------
function msBuildDownload() {
  var enabledObj = {};
  msEnabled.forEach(function (v, k) { enabledObj[k] = v; });
  var finalRules = ModruleSyncEngine.buildFinalRules(msUserRules, msRankedNames, msUnrankedNames, enabledObj, msReport.disabled || []);
  var json = JSON.stringify(finalRules, null, 2);
  var blob = new Blob([json], { type: 'application/json' });
  if (msDownloadUrl) URL.revokeObjectURL(msDownloadUrl);
  msDownloadUrl = URL.createObjectURL(blob);
  document.getElementById('downloadBtn').href = msDownloadUrl;
}

document.getElementById('startOverBtn').addEventListener('click', function () {
  msAuthorRules = null; msUserRules = null; msAuthorFileName = ''; msUserFileName = '';
  msReport = null; msReconcileWarned = false;
  msRankedNames = []; msUnrankedNames = []; msOriginalRankedOrder = [];
  msTags = new Map(); msEnabled = new Map(); msSelected = new Set(); msLastClicked = null; msDragging = null;
  msLastSearchValue = {};
  if (msDownloadUrl) { URL.revokeObjectURL(msDownloadUrl); msDownloadUrl = null; }
  resetDropCard('author');
  resetDropCard('user');
  document.getElementById('authorFileInput').value = '';
  document.getElementById('userFileInput').value = '';
  // Real bug found live (2026-09-06): this reset every piece of DATA state but never touched the
  // Sort screen's own search boxes -- since those DOM elements persist across the whole page (never
  // destroyed/recreated), a leftover filter from a PREVIOUS run stayed typed in when the user went
  // through the flow again, silently hiding rows in the new, unrelated file until they noticed and
  // cleared it by hand.
  document.getElementById('rankedSearchInput').value = '';
  document.getElementById('unrankedSearchInput').value = '';
  hideUploadError();
  updateBuildReportBtn();
  showScreen('screenUpload');
});

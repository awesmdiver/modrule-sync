'use strict';
// ModruleSync's matching engine -- pure logic, no DOM access, so it can be reasoned about (and, if
// this project ever grows a test runner, unit-tested) in complete isolation from the UI. Implements
// vortex-collection-tools' own design/SPEC-pgpatcher-priority-merge-tool.md "Matching algorithm"
// section verbatim -- see that spec for the full rationale (real naming-drift example, why each tier
// exists, why fuzzy matches never auto-apply). This file is a plain global (`ModruleSyncEngine`), not
// an ES module, so index.html can load it with a plain <script src> and the whole page works from a
// local file:// open too, not just over http.

var ModruleSyncEngine = (function () {
  // Real false positives found live (2026-09-05): "Karin follower or replacer fomod" matched
  // "Guards Armor Replacer PBR" at 47%, "Lunar Weapons Replacer" matched it at 48% -- character-level
  // edit distance (see levenshteinDistance/similarity below, still used for exact-length-ish typo
  // cases) treats two names as close whenever they happen to share a long common substring like
  // "replacer", regardless of whether that word is actually distinguishing. Lowered once the fuzzy
  // tier switched to weightedTokenSimilarity below, which doesn't have this failure mode -- an
  // unrelated pair sharing only generic/common words now scores near 0, not 45-50%.
  // Tuned against the real false positives found live (2026-09-05: "Jesters of Skyrim" -> "Scarves
  // of Skyrim - PBR", "MP_DX Stella Mithril Armor PBR" -> "Inquisitor Armor PBR", "Cathedral - 3D
  // Clovers" -> "Cathedral - 3D Pine Shrubs", etc.) after fixing the unseen-token weight bug above --
  // with that fix, every one of those false positives scores 48% or below, while every known-good
  // match (including deliberately awkward ones like "Chicken and Chicks PBR" -> "Chicken PBR") scores
  // 60%+. 0.55 sits in the middle of that real gap.
  var DEFAULT_FUZZY_FLOOR = 0.55;
  var MAX_CANDIDATES = 5;

  // Spec's own exact regex: strip a trailing run of space-separated numeric/version-ish tokens, then
  // compare case-insensitively. This is the heuristic that correctly pairs the real observed
  // "Window Shadows Ultimate - Patch Hub 151548 1.1 2026" vs. "Window Shadows Ultimate - Patch Hub"
  // drift (see spec's "Real-world grounding" section) -- PGPatcher's own name-normalization regex
  // only strips a HYPHEN-flanked suffix, so it misses this exact case.
  function normalizeName(name) {
    return String(name).replace(/\s+[\d.]+(?:\s+[\d.]+)*\s*$/, '').trim().toLowerCase();
  }

  // Standard Levenshtein edit distance, iterative DP (two-row rolling buffer, no full matrix needed).
  function levenshteinDistance(a, b) {
    if (a === b) return 0;
    var la = a.length, lb = b.length;
    if (la === 0) return lb;
    if (lb === 0) return la;
    var prev = new Array(lb + 1);
    var curr = new Array(lb + 1);
    for (var j = 0; j <= lb; j++) prev[j] = j;
    for (var i = 1; i <= la; i++) {
      curr[0] = i;
      var ca = a.charCodeAt(i - 1);
      for (var jj = 1; jj <= lb; jj++) {
        var cost = ca === b.charCodeAt(jj - 1) ? 0 : 1;
        curr[jj] = Math.min(
          prev[jj] + 1,      // deletion
          curr[jj - 1] + 1,  // insertion
          prev[jj - 1] + cost // substitution
        );
      }
      var tmp = prev; prev = curr; curr = tmp;
    }
    return prev[lb];
  }

  // Normalized similarity in [0, 1] -- 1 means identical (case-insensitive), 0 means nothing shared.
  // Simplest ratio that's easy to reason about without a test framework: 1 - (edit distance / longer
  // string's length). Judgment call, flagged in the build's own handoff -- longest-common-prefix was
  // the spec's other suggested option, but a plain edit-distance ratio handles a reordered/altered
  // middle segment (not just a differing suffix) better, which real mod-name drift can plausibly do.
  function similarity(a, b) {
    var la = String(a).toLowerCase();
    var lb = String(b).toLowerCase();
    if (la === lb) return 1;
    var maxLen = Math.max(la.length, lb.length);
    if (maxLen === 0) return 1;
    return 1 - levenshteinDistance(la, lb) / maxLen;
  }

  // Splits a name into lowercase word tokens on any non-alphanumeric run -- "3D Coin Piles - SE by
  // Xtudo" -> ["3d", "coin", "piles", "se", "by", "xtudo"].
  function tokenize(name) {
    return String(name).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  }

  // Inverse-document-frequency weight per token across `names` -- a token that shows up in most of
  // this author's mod names (e.g. "pbr", "se", "by", "xtudo", "replacer") is naming boilerplate, not
  // a distinguishing word, and should barely move the similarity score; a token that appears in only
  // one or two names (e.g. "karin", "lunar", "himbo") is exactly what actually identifies the mod.
  // +1 smoothing (both on document frequency and the final weight) keeps a token that appears in
  // literally every name from hitting log(1) = 0 and vanishing outright -- it still counts, just
  // barely, same reasoning as classic tf-idf smoothing.
  function computeIdf(names) {
    var docFreq = Object.create(null);
    var total = names.length;
    names.forEach(function (name) {
      var seen = new Set(tokenize(name));
      seen.forEach(function (tok) { docFreq[tok] = (docFreq[tok] || 0) + 1; });
    });
    var idf = Object.create(null);
    Object.keys(docFreq).forEach(function (tok) {
      idf[tok] = Math.log((total + 1) / (docFreq[tok] + 1)) + 1;
    });
    // Weight for a token this corpus has NEVER seen at all (df=0) -- same smoothed formula, not an
    // arbitrary flat default. Real bug found live (2026-09-05): weightedTokenSimilarity below used to
    // fall back to a flat weight of 1 for any token missing from this map, which is exactly every
    // word that's unique to the OTHER side (e.g. a word only the user's mod name uses, never the
    // author's) -- precisely the proper-noun/identity words ("jesters", "mithril", "stella") that
    // should count the MOST. A flat 1 made them count less than merely-uncommon author words like
    // "northern" (df=4, weight ~6.6), so two unrelated mods could still score high purely on shared
    // common vocabulary while their real distinguishing words were underweighted. __unseen isn't a
    // token tokenize() can ever produce (it splits on non-alphanumeric runs), so it's a safe sentinel
    // key on the same plain object.
    idf.__unseen = Math.log(total + 1) + 1;
    return idf;
  }

  // Weighted Sorensen-Dice coefficient over token sets, in [0, 1]. Real false positives found live
  // (2026-09-05): plain character-level `similarity()` below scored "Karin follower or replacer
  // fomod" vs. "Guards Armor Replacer PBR" at 47% and "Lunar Weapons Replacer" vs. the same candidate
  // at 48%, purely because both share a long substring ("replacer") -- it has no concept of "word",
  // let alone "common word". This scores shared BOILERPLATE tokens (pbr, replacer, se, by, xtudo, 4k,
  // version numbers...) near-zero via the idf weights above, so two names that only coincidentally
  // share generic vocabulary land near 0 instead of ~50%, while names sharing rare, actually-
  // distinguishing tokens (author + set name, not just a common suffix) still score high.
  function weightedTokenSimilarity(a, b, idf) {
    var setA = new Set(tokenize(a));
    var setB = new Set(tokenize(b));
    if (setA.size === 0 || setB.size === 0) return 0;
    var unseenWeight = idf && idf.__unseen != null ? idf.__unseen : 1;
    var weightOf = function (tok) { return idf[tok] != null ? idf[tok] : unseenWeight; };
    var sumA = 0; setA.forEach(function (t) { sumA += weightOf(t); });
    var sumB = 0; setB.forEach(function (t) { sumB += weightOf(t); });
    var sumShared = 0; setA.forEach(function (t) { if (setB.has(t)) sumShared += weightOf(t); });
    if (sumA + sumB === 0) return 0;
    return (2 * sumShared) / (sumA + sumB);
  }

  // ---------- Scoring-only name cleanup (tier 3 only) ----------
  // Real case, director's own files (2026-10-25): the player keeps "Tomato's Whiterun Remake - PBR -
  // 4k ..." enabled (the 2k twin disabled), the author's file has "Whiterun Remake - PBR - 2k". The
  // right pairing scored only ~60%: the owner word ("Tomato's") is unseen in the author's corpus, so
  // it gets the HIGHEST idf weight, and 4k/2k is a non-shared token on each side. Both are naming
  // decoration, not identity. These helpers are used ONLY inside scoreFor() below -- never by the
  // exact/normalized tiers and never by anything written out (output keys are always the player's own
  // untouched names, see buildFinalRules).
  var RESOLUTION_RE = /(^|[^a-z0-9])([1248]k)(?=$|[^a-z0-9])/gi;
  // A leading owner word with apostrophe-s ("Tomato's ", "Praedy's ") or a single leading word set off
  // by a dash ("Vanaheimr - "). Single word only, so a real multi-word title isn't eaten.
  var OWNER_PREFIX_RE = /^\s*(?:[^\s'’]+['’]s\s+|[^\s\-]+\s+-\s+)/i;

  function stripResolution(name) {
    return String(name).replace(RESOLUTION_RE, '$1 ');
  }
  function resolutionOf(name) {
    var m = String(name).match(/(?:^|[^a-z0-9])([1248]k)(?=$|[^a-z0-9])/i);
    return m ? m[1].toLowerCase() : null;
  }
  function hasOwnerPrefix(name) { return OWNER_PREFIX_RE.test(String(name)); }
  function stripOwnerPrefix(name) { return String(name).replace(OWNER_PREFIX_RE, ''); }

  // The tier-3 score: the best of (a) the plain weighted-token score with the resolution word dropped
  // from both sides, and (b) the same with an owner prefix dropped from whichever side has one -- but
  // only when the OTHER side doesn't. Two names with DIFFERENT owners ("Tomato's X" vs "Praedy's X")
  // keep both prefixes, so they never score a perfect match off the shared title alone; two names
  // with the SAME owner keep it too (it's simply a shared token then). Taking the max of (a) and (b)
  // means dropping a prefix can only ever help a pair, never lower a score it already had.
  function scoreFor(userName, authorName, idf) {
    var u = stripResolution(userName);
    var a = stripResolution(authorName);
    var best = weightedTokenSimilarity(u, a, idf);
    var uHas = hasOwnerPrefix(u), aHas = hasOwnerPrefix(a);
    if (uHas !== aHas) {
      var alt = weightedTokenSimilarity(uHas ? stripOwnerPrefix(u) : u, aHas ? stripOwnerPrefix(a) : a, idf);
      if (alt > best) best = alt;
    }
    return best;
  }

  // "4k to 2k"-style note for a candidate, so the player can see WHY an upgrade pair matched. Only
  // when both names carry a resolution word and they differ.
  function resolutionChange(userName, authorName) {
    var ur = resolutionOf(userName), ar = resolutionOf(authorName);
    if (!ur || !ar || ur === ar) return null;
    return { from: ur, to: ar, upgrade: parseInt(ur, 10) > parseInt(ar, 10) };
  }

  function priorityOf(rulesObj, name) {
    var entry = rulesObj[name];
    return entry && typeof entry.priority === 'number' ? entry.priority : -1;
  }

  function isEnabledIn(rulesObj, name) {
    var entry = rulesObj[name];
    return !!(entry && entry.enabled === true);
  }

  // The core matching pass. authorRules/userRules are plain objects keyed by mod name (the same shape
  // a real modrules.json has: {priority, enabled, meshesignored}, plus an OPTIONAL `patchable` field
  // -- see the newMods loop's own comment below). Every key in userRules ends up in AT MOST ONE of the
  // returned buckets -- exact, normalized, review, newMods, disabled -- never more than one, per the spec's
  // own UI-flow section; a mod explicitly marked `patchable: false` that also found no real match is
  // the one case that lands in none of them at all (dropped, not a partition violation -- there's
  // nothing useful to do with it either way). Author-only entries (never matched at all) are simply
  // never referenced by anything this returns -- callers only ever write into userRules' own key space
  // (see buildFinalRules), so there's no separate "dropped" list to track.
  function buildMatchReport(authorRules, userRules, opts) {
    opts = opts || {};
    var floor = opts.fuzzyFloor != null ? opts.fuzzyFloor : DEFAULT_FUZZY_FLOOR;
    var maxCandidates = opts.maxCandidates != null ? opts.maxCandidates : MAX_CANDIDATES;

    // Author names not yet claimed. Restricted to entries the author BOTH curated a priority for AND
    // currently has checked (priority !== -1 AND enabled === true) -- real bug found live
    // (2026-09-06): priority alone isn't enough. Real PGPatcher only ever ASSIGNS a priority to a
    // currently-enabled mod (ModSortDialog::updateMods, pgpatcher-fork: `if (mod->isEnabled)
    // mod->priority = ...`) -- it never resets one back to -1 just because the mod got unchecked
    // LATER. So a real author file can have a stale `{enabled: false, priority: 550}` entry left over
    // from before they unchecked it -- confirmed live (mod_author_modrules.json's own "Dwemer
    // Pipework Reworked 5": exactly this shape). Matching against a disabled entry like that would
    // transplant a priority the author is no longer actually curating.
    // Also honors an OPTIONAL `patchable` field on the author's own entries, same as the user-side
    // New Mods filter below -- the author may have supplied a plain, native PGPatcher-generated
    // modrules.json (no `patchable` field at all -- vortex-collection-tools' own Load Order Editor
    // produces byte-identical output to real PGPatcher, so this is functionally the same case), OR
    // they may have used that same editor's own "Export for ModruleSync" button, which stamps a real
    // `patchable` flag from actual mesh/shader data onto each entry. Support both: `patchable ===
    // false` excludes an entry even if it otherwise has a real priority + enabled (defense in depth
    // for a genuinely contradictory/stale combination); a missing field imposes no extra restriction.
    var remaining = new Set(Object.keys(authorRules).filter(function (name) {
      var entry = authorRules[name];
      if (entry && entry.patchable === false) return false;
      return priorityOf(authorRules, name) !== -1 && isEnabledIn(authorRules, name);
    }));
    var exact = [];
    var normalized = [];
    var review = [];
    var newMods = [];

    // Tier 1: exact string match.
    var afterTier1 = [];
    Object.keys(userRules).forEach(function (userName) {
      if (remaining.has(userName)) {
        exact.push({ userName: userName, authorName: userName, priority: priorityOf(authorRules, userName) });
        remaining.delete(userName);
      } else {
        afterTier1.push(userName);
      }
    });

    // Tier 2: normalized match (case-insensitive, trailing version/number run stripped).
    var afterTier2 = [];
    afterTier1.forEach(function (userName) {
      var normUser = normalizeName(userName);
      var found = null;
      remaining.forEach(function (authorName) {
        if (!found && normalizeName(authorName) === normUser) found = authorName;
      });
      if (found) {
        normalized.push({ userName: userName, authorName: found, priority: priorityOf(authorRules, found) });
        remaining.delete(found);
      } else {
        afterTier2.push(userName);
      }
    });

    // Tier 3/4: fuzzy candidates against whatever's STILL unclaimed, human-confirmed only. Nothing
    // is removed from `remaining` here -- a tier-3 match isn't real until the user confirms it in the
    // reconciliation step (see claimCandidate below), and the same remaining author entry can
    // legitimately show up as a candidate for more than one still-unresolved row until then.
    // idf is computed once over the FULL author corpus (not just `remaining`) so a token's weight
    // reflects how common it is in this author's actual naming conventions, not just among whatever
    // happens to still be unclaimed at this point in the pass.
    var idf = computeIdf(Object.keys(authorRules));
    var remainingArr = Array.from(remaining);
    // Real bug, director-caught live (2026-09-06): the patchable:false check further down only ever
    // ran as a FALLBACK, after scoring already happened -- so a disabled/non-patchable leftover
    // entry that happened to score above the floor against ANY author entry (even a wrong one)
    // still slipped into `review` as a real row to manually reject. Filtered out here, unconditionally,
    // before tier-3 scoring runs at all -- same destination (silently dropped, tracked nowhere) a
    // zero-candidate patchable:false entry already reached via that fallback branch, just applied
    // regardless of score. Confirmed real: a stale disabled duplicate ("Tomato's Whiterun Remake -
    // PBR - 2k...", patchable:false) scored 79% against its own author's real entry -- high enough
    // that once the ACTIVE variant claimed that same author entry via removeCandidateEverywhere,
    // this row's own next-best candidate was a completely unrelated mod, dangling a wrong suggestion
    // for an entry that was never real to begin with.
    // Director's own files (2026-10-25): a mod the player has DISABLED (`enabled: false`) is one
    // PGPatcher doesn't patch, so it can never take a priority -- typically the older 2k twin of an
    // enabled 4k. As a review row it only ever said "No candidate found..." (its author entry already
    // claimed by the 4k) and invited a wrong match. It now skips tier 3 and New Mods entirely and lands
    // in `disabled`, which buildFinalRules writes back exactly as the player's file had it (priority
    // included). Only after tiers 1-2, so an exact/normalized match behaves exactly as before.
    var disabled = [];
    afterTier2 = afterTier2.filter(function (userName) {
      var entry = userRules[userName];
      if (entry && entry.patchable === false) return false;
      if (entry && entry.enabled === false) { disabled.push(userName); return false; }
      return true;
    });

    afterTier2.forEach(function (userName) {
      // Real bug found live (2026-09-06): userName went into weightedTokenSimilarity RAW, never
      // normalized first, so a typical user-side name like "Tomato's Whiterun Remake - PBR - 4k
      // 173747 2.3.1 2026" tokenizes with its trailing Nexus mod id/version/year as their own
      // tokens ("173747", "2", "3", "1", "2026") -- noise that can never match anything in a clean
      // author-curated name, but still counts in the Sorensen-Dice denominator, diluting the real
      // word overlap. Tier 2 already strips this exact noise via normalizeName() before comparing;
      // tier 3 just never got the same treatment. Confirmed against real data: this exact pair
      // scored 0.39 (below the 0.55 floor, so it silently dropped to New Mods with zero visibility)
      // raw, 0.61 (a real, human-reviewable candidate) with userName normalized first.
      var normalizedUserName = normalizeName(userName);
      var candidates = remainingArr
        .map(function (authorName) {
          return {
            authorName: authorName,
            score: scoreFor(normalizedUserName, authorName, idf),
            priority: priorityOf(authorRules, authorName),
            resolutionChange: resolutionChange(normalizedUserName, authorName),
          };
        })
        .filter(function (c) { return c.score >= floor; })
        .sort(function (a, b) { return b.score - a.score; })
        .slice(0, maxCandidates);

      if (candidates.length > 0) {
        review.push({ userName: userName, candidates: candidates, status: 'pending', chosenAuthorName: null });
      } else {
        // patchable:false entries never get here (filtered above). Real complaint, live (2026-09-06):
        // New Mods listed every unmatched mod, most of which can never take a PGPatcher priority
        // (no meshes or shaders). `patchable` is an OPTIONAL field vortex-collection-tools' Load
        // Order Editor stamps on "Export for ModruleSync"; explicit `false` drops the mod entirely. A
        // plain modrules.json (no field) is unfiltered.
        newMods.push(userName);
      }
    });

    // Highest-confidence rows first -- lets the user clear the easy, obviously-right confirmations
    // in one pass before wading into the genuinely ambiguous low-percentage ones at the bottom.
    review.sort(function (a, b) { return b.candidates[0].score - a.candidates[0].score; });

    // Real gap found live (2026-09-06): the scored candidates are only ever the top few by token
    // similarity, and that score can genuinely rank the WRONG entry above the right one when the
    // right one shares fewer of the author's own boilerplate naming tokens (confirmed real: "GTS -
    // PBR VO - Holidays Fixes..." scored its real match, "PBR for GTS - Holidays PBR", at 50%, but a
    // same-author-series decoy at 62%, purely on shared "GTS/PBR/1.1/2026" tokens neither name is
    // actually about). No amount of algorithm tuning fully closes that -- the fix is letting the user
    // manually search the full remaining pool themselves. `authorPool` is exactly that: every author
    // name tier 3 was allowed to consider (already excludes exact/normalized-claimed entries),
    // returned once so the UI can offer a live search across it without re-deriving this set itself.
    return { exact: exact, normalized: normalized, review: review, newMods: newMods, disabled: disabled, authorPool: remainingArr.slice().sort() };
  }

  // Called once a reconciliation row is confirmed -- removes that author name from every OTHER still-
  // pending row's own candidate list, live. Without this, two different unmatched user mods could both
  // get offered (and both confirm) the SAME author entry, silently assigning one author priority to
  // two different real mods. Mutates `review` in place; returns nothing.
  function removeCandidateEverywhere(review, authorName, exceptUserName) {
    review.forEach(function (row) {
      if (row.userName === exceptUserName) return;
      row.candidates = row.candidates.filter(function (c) { return c.authorName !== authorName; });
    });
  }

  // Final merge -- spec's own "What actually gets merged" + "canonical-name rule" sections, applied
  // literally: output keys are ALWAYS the end-user's own names (rankedNames/unrankedNames both come
  // from the end-user's file, never the author's), priority is recomputed the same
  // `priority = order.length - index` way the real Load Order Editor's own /save route already does
  // (not a literal copy of the author's raw priority integers -- those only ever drove sort ORDER,
  // see app.js), and enabled/meshesignored stay whatever the end-user's own file already had unless
  // the sort screen's own toggle explicitly changed one (enabledOverrides).
  // `keepAsIsNames` (optional): names written back exactly as the player's own file has them --
  // priority, enabled, meshesignored all untouched (the report's `disabled` bucket). Appended after
  // ranked/unranked so every other entry's position and bytes are unchanged.
  function buildFinalRules(userRules, rankedNames, unrankedNames, enabledOverrides, keepAsIsNames) {
    enabledOverrides = enabledOverrides || {};
    keepAsIsNames = keepAsIsNames || [];
    var out = {};
    var total = rankedNames.length;

    function fieldsFor(name) {
      var existing = userRules[name] || {};
      var enabled = Object.prototype.hasOwnProperty.call(enabledOverrides, name)
        ? !!enabledOverrides[name]
        : (existing.enabled !== undefined ? !!existing.enabled : true);
      var meshesignored = existing.meshesignored !== undefined ? !!existing.meshesignored : false;
      return { enabled: enabled, meshesignored: meshesignored };
    }

    rankedNames.forEach(function (name, idx) {
      var f = fieldsFor(name);
      out[name] = { priority: total - idx, enabled: f.enabled, meshesignored: f.meshesignored };
    });
    unrankedNames.forEach(function (name) {
      var f = fieldsFor(name);
      out[name] = { priority: -1, enabled: f.enabled, meshesignored: f.meshesignored };
    });
    keepAsIsNames.forEach(function (name) {
      if (Object.prototype.hasOwnProperty.call(out, name)) return;
      var existing = userRules[name] || {};
      out[name] = {
        priority: typeof existing.priority === 'number' ? existing.priority : -1,
        enabled: existing.enabled !== undefined ? !!existing.enabled : true,
        meshesignored: existing.meshesignored !== undefined ? !!existing.meshesignored : false,
      };
    });
    return out;
  }

  // A real priority the player set themselves: a number that isn't PGPatcher's -1 "unranked".
  function hasOwnRank(entry) {
    return !!entry && typeof entry.priority === 'number' && entry.priority >= 0;
  }

  // The sort screen's starting state, as pure data (app.js's initializeSortState renders it).
  // Ranked list = author-matched mods (highest author priority first), then -- director's call,
  // 2026-10-25, real files: 33 hand-ranked mods with no author counterpart were coming out at -1 --
  // every mod the player had already ranked themselves that the author's file did NOT claim, kept
  // in the player's own order (highest own priority first), BELOW every author match so the
  // author's order still wins. Only enabled, non-`patchable:false` mods with a real own priority
  // qualify; anything the player left at -1 or disabled stays where it always was.
  // Unranked = every other user mod except `patchable:false` ones (see app.js for why those are
  // dropped entirely).
  function buildSortState(userRules, report) {
    var matched = [];
    report.exact.forEach(function (m) { matched.push({ name: m.userName, priority: m.priority }); });
    report.normalized.forEach(function (m) { matched.push({ name: m.userName, priority: m.priority }); });
    report.review.forEach(function (r) {
      if (r.status === 'confirmed' && r.chosenAuthorName) {
        matched.push({ name: r.userName, priority: (r.chosenPriority != null ? r.chosenPriority : -1) });
      }
    });
    // Highest author priority first -- same descending order PGModManager::compareMods uses for real.
    matched.sort(function (a, b) { return b.priority - a.priority; });
    var matchedSet = new Set(matched.map(function (e) { return e.name; }));
    // A disabled mod (report.disabled) is never shown and never ranked: buildFinalRules writes it
    // back exactly as the player's file had it.
    var disabledSet = new Set(report.disabled || []);

    var own = Object.keys(userRules).filter(function (name) {
      if (matchedSet.has(name) || disabledSet.has(name)) return false;
      var entry = userRules[name];
      return hasOwnRank(entry) && entry.enabled !== false && entry.patchable !== false;
    });
    own.sort(function (a, b) { return userRules[b].priority - userRules[a].priority; });

    var tags = new Map();
    matched.forEach(function (e) { tags.set(e.name, 'from-author'); });
    own.forEach(function (name) { tags.set(name, 'own-rank'); });

    var ranked = matched.map(function (e) { return e.name; }).concat(own);
    var rankedSet = new Set(ranked);
    var unranked = Object.keys(userRules).filter(function (name) {
      if (rankedSet.has(name) || disabledSet.has(name)) return false;
      var entry = userRules[name];
      return !(entry && entry.patchable === false);
    });
    return { ranked: ranked, unranked: unranked, tags: tags, ownRankedCount: own.length };
  }

  // Parses an uploaded file's raw text into a modrules.json-shaped object, or throws a plain,
  // user-facing Error -- never lets a raw JSON.parse SyntaxError or a silent wrong-shape reach the
  // UI unexplained.
  function parseModrulesJson(text) {
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error("That file isn't valid JSON — couldn't read it as a modrules.json file.");
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error("That doesn't look like a modrules.json file (expected an object mapping mod names to their settings).");
    }
    return data;
  }

  return {
    DEFAULT_FUZZY_FLOOR: DEFAULT_FUZZY_FLOOR,
    normalizeName: normalizeName,
    similarity: similarity,
    tokenize: tokenize,
    computeIdf: computeIdf,
    weightedTokenSimilarity: weightedTokenSimilarity,
    scoreFor: scoreFor,
    resolutionChange: resolutionChange,
    buildMatchReport: buildMatchReport,
    removeCandidateEverywhere: removeCandidateEverywhere,
    buildFinalRules: buildFinalRules,
    hasOwnRank: hasOwnRank,
    buildSortState: buildSortState,
    parseModrulesJson: parseModrulesJson,
  };
})();

// Lets Node load this file for the tests; a plain no-op in the browser.
if (typeof module !== 'undefined' && module.exports) module.exports = ModruleSyncEngine;

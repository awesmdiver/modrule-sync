'use strict';
// Engine tests for the upgrade-pair scoring and the disabled-mods bucket. Plain Node, no dependencies:
//   node tests/match-engine.test.js
// Made-up small files only (mod names borrowed from the real case, nothing else).
var assert = require('assert');
var E = require('../match-engine.js');

var results = [];
function test(name, fn) {
  try { fn(); results.push('ok   ' + name); }
  catch (e) { results.push('FAIL ' + name + '\n     ' + e.message); process.exitCode = 1; }
}

function authorFile() {
  return {
    'Whiterun Remake - PBR - 2k': { priority: 1193, enabled: true, meshesignored: false },
    'Riften Docks - PBR - 2k': { priority: 900, enabled: true, meshesignored: false },
    'Solitude Walls - PBR': { priority: 800, enabled: true, meshesignored: false },
    'Exact Same Mod': { priority: 700, enabled: true, meshesignored: false },
    'Window Shadows Ultimate - Patch Hub': { priority: 600, enabled: true, meshesignored: false },
    'Markarth Stones - PBR': { priority: 500, enabled: true, meshesignored: false },
    'Windhelm Remake - PBR - 2k': { priority: 400, enabled: false, meshesignored: false },
  };
}
function userFile() {
  return {
    "Tomato's Whiterun Remake - PBR - 4k 173747 2.3.1 2026": { priority: 42, enabled: true, meshesignored: false },
    "Tomato's Whiterun Remake - PBR - 2k 173747 2.3.1 2026": { priority: -1, enabled: false, meshesignored: false },
    "Tomato's Windhelm Remake - PBR - 2k 99999 1.0 2026": { priority: 46, enabled: false, meshesignored: true },
    'Exact Same Mod': { priority: 10, enabled: true, meshesignored: false },
    'Window Shadows Ultimate - Patch Hub 151548 1.1 2026': { priority: 9, enabled: true, meshesignored: false },
    'Brand New Follower': { priority: -1, enabled: true, meshesignored: false },
  };
}
var USER_4K = "Tomato's Whiterun Remake - PBR - 4k 173747 2.3.1 2026";
var USER_2K = "Tomato's Whiterun Remake - PBR - 2k 173747 2.3.1 2026";
var USER_WINDHELM = "Tomato's Windhelm Remake - PBR - 2k 99999 1.0 2026";

test('Whiterun: one high-scoring review row for the 4k, none for the disabled 2k', function () {
  var r = E.buildMatchReport(authorFile(), userFile());
  assert.strictEqual(r.review.length, 1, 'review rows: ' + JSON.stringify(r.review.map(function (x) { return x.userName; })));
  var row = r.review[0];
  assert.strictEqual(row.userName, USER_4K);
  assert.strictEqual(row.candidates[0].authorName, 'Whiterun Remake - PBR - 2k');
  assert.ok(row.candidates[0].score >= 0.9, 'score ' + row.candidates[0].score);
  assert.deepStrictEqual(row.candidates[0].resolutionChange, { from: '4k', to: '2k', upgrade: true });
  assert.strictEqual(row.status, 'pending', 'fuzzy match must not apply by itself');
  assert.ok(r.disabled.indexOf(USER_2K) !== -1);
  assert.ok(r.newMods.indexOf(USER_2K) === -1);
  assert.deepStrictEqual(r.newMods, ['Brand New Follower']);
});

test('a disabled mod with a priority is written back untouched', function () {
  var u = userFile();
  var r = E.buildMatchReport(authorFile(), u);
  assert.ok(r.disabled.indexOf(USER_WINDHELM) !== -1);
  var out = E.buildFinalRules(u, ['Exact Same Mod'], ['Brand New Follower'], {}, r.disabled);
  assert.deepStrictEqual(out[USER_WINDHELM], { priority: 46, enabled: false, meshesignored: true });
  assert.deepStrictEqual(out[USER_2K], { priority: -1, enabled: false, meshesignored: false });
});

test('exact and normalized tiers are unchanged', function () {
  var r = E.buildMatchReport(authorFile(), userFile());
  assert.deepStrictEqual(r.exact, [{ userName: 'Exact Same Mod', authorName: 'Exact Same Mod', priority: 700 }]);
  assert.deepStrictEqual(r.normalized, [{
    userName: 'Window Shadows Ultimate - Patch Hub 151548 1.1 2026',
    authorName: 'Window Shadows Ultimate - Patch Hub', priority: 600,
  }]);
  // Resolution and owner words are not stripped for the normalized tier.
  assert.strictEqual(E.normalizeName("Tomato's Whiterun Remake - PBR - 4k 173747 2.3.1 2026"), "tomato's whiterun remake - pbr - 4k");
});

test("Praedy's Apocrypha 4K against Praedy's Apocrypha 2K scores high", function () {
  var idf = E.computeIdf(["Praedy's Apocrypha 2K", 'Solitude Walls - PBR', 'Markarth Stones - PBR']);
  var s = E.scoreFor("praedy's apocrypha 4k", "Praedy's Apocrypha 2K", idf);
  assert.ok(s >= 0.9, 'score ' + s);
});

test('two mods differing only by owner prefix do not get a perfect score', function () {
  var idf = E.computeIdf(["Praedy's Whiterun Remake", 'Solitude Walls - PBR', 'Markarth Stones - PBR']);
  var s = E.scoreFor("tomato's whiterun remake", "Praedy's Whiterun Remake", idf);
  assert.ok(s < 1, 'score ' + s);
  var s2 = E.scoreFor('vanaheimr - whiterun remake', "Praedy's Whiterun Remake", idf);
  assert.ok(s2 < 1, 'score ' + s2);
});

test('merged output for already-matched mods is identical to before', function () {
  var u = userFile();
  var r = E.buildMatchReport(authorFile(), u);
  var ranked = ['Exact Same Mod', 'Window Shadows Ultimate - Patch Hub 151548 1.1 2026'];
  var before = E.buildFinalRules(u, ranked, ['Brand New Follower'], {});
  var after = E.buildFinalRules(u, ranked, ['Brand New Follower'], {}, r.disabled);
  ranked.concat(['Brand New Follower']).forEach(function (n) {
    assert.strictEqual(JSON.stringify(after[n]), JSON.stringify(before[n]));
  });
  assert.deepStrictEqual(Object.keys(after).slice(0, 3), Object.keys(before));
  assert.deepStrictEqual(after['Exact Same Mod'], { priority: 2, enabled: true, meshesignored: false });
});

console.log(results.join('\n'));

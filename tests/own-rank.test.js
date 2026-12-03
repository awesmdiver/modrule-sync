'use strict';
// Run: node tests/own-rank.test.js -- made-up files only.
// The player's own already-ranked mods keep their rank, below the author's.
var assert = require('assert');
var E = require('../match-engine.js');

var author = {
  'Alpha Textures': { priority: 300, enabled: true, meshesignored: false },
  'Bravo Meshes': { priority: 200, enabled: true, meshesignored: false },
};
var user = {
  'Alpha Textures': { priority: 50, enabled: true, meshesignored: true },
  'Bravo Meshes': { priority: 60, enabled: true, meshesignored: false },
  'My Hand Ranked Low': { priority: 10, enabled: true, meshesignored: true },
  'My Hand Ranked High': { priority: 40, enabled: true, meshesignored: false },
  'Left Unranked': { priority: -1, enabled: true, meshesignored: false },
  'Ranked But Disabled': { priority: 30, enabled: false, meshesignored: false },
  'Ranked Not Patchable': { priority: 20, enabled: true, meshesignored: false, patchable: false },
};

var report = E.buildMatchReport(author, user);
var s = E.buildSortState(user, report);

// Author matches first (author order), then own-ranked in the player's own order.
assert.deepStrictEqual(s.ranked, ['Alpha Textures', 'Bravo Meshes', 'My Hand Ranked High', 'My Hand Ranked Low']);
assert.strictEqual(s.ownRankedCount, 2);
assert.strictEqual(s.tags.get('Alpha Textures'), 'from-author');
assert.strictEqual(s.tags.get('My Hand Ranked High'), 'own-rank');
// Unranked stays unranked; patchable:false stays out entirely.
assert.deepStrictEqual(s.unranked.slice().sort(), ['Left Unranked']);
// A disabled mod the report puts in `disabled` is in neither list (never shown, never ranked).
assert.ok(report.disabled.indexOf('Ranked But Disabled') !== -1);
assert.ok(s.ranked.indexOf('Ranked But Disabled') === -1);
assert.ok(s.unranked.indexOf('Ranked But Disabled') === -1);

var out = E.buildFinalRules(user, s.ranked, s.unranked, {}, report.disabled);
// Author-matched output is unchanged from before (still the top two, same order).
assert.strictEqual(out['Alpha Textures'].priority, 4);
assert.strictEqual(out['Bravo Meshes'].priority, 3);
assert.strictEqual(out['My Hand Ranked High'].priority, 2);
assert.strictEqual(out['My Hand Ranked Low'].priority, 1);
assert.strictEqual(out['Left Unranked'].priority, -1);
// Written back exactly as the player's file had it (priority 30, still disabled).
assert.strictEqual(out['Ranked But Disabled'].priority, 30);
assert.ok(!('Ranked Not Patchable' in out));
// enabled / meshesignored untouched.
assert.strictEqual(out['Alpha Textures'].meshesignored, true);
assert.strictEqual(out['My Hand Ranked Low'].meshesignored, true);
assert.strictEqual(out['Ranked But Disabled'].enabled, false);

// A mod dragged into ranked stays ranked; one dragged out is unranked.
var ranked = s.ranked.filter(function (n) { return n !== 'My Hand Ranked Low'; }).concat(['Left Unranked']);
var unranked = ['My Hand Ranked Low'];
var out2 = E.buildFinalRules(user, ranked, unranked, {});
assert.strictEqual(out2['Left Unranked'].priority, 1);
assert.strictEqual(out2['My Hand Ranked Low'].priority, -1);

// Without any own-ranked mods, the ranked list is exactly the author matches (old behaviour).
var user2 = { 'Alpha Textures': { priority: -1, enabled: true }, 'Extra': { priority: -1, enabled: true } };
var s2 = E.buildSortState(user2, E.buildMatchReport(author, user2));
assert.deepStrictEqual(s2.ranked, ['Alpha Textures']);
assert.strictEqual(s2.ownRankedCount, 0);

console.log('own-rank: all checks passed');

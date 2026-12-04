import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, batch, draft, grant, node, rule } from '../examples/scenario.mjs';
import { inspectState } from '../audit/invariants.mjs';
import { query } from '../audit/views.mjs';
import { setup } from './setup.mjs';

const review = (release, rule, decision = 'approve', extra = {}) => ({
  kind: 'review-release', release: release.id, rule, decision, note: '按新规则复核', ...extra,
});

function withRule(f) {
  f.ingest();
  f.authorize();
}

test('a sampling batch counts once even when it is cut into several originals', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  f.ingest();
  f.write('second-zh', 'curator', 3, node('zh-2', 'zh'));
  f.write('third-zh', 'curator', 3, node('zh-3', 'zh'));
  f.write('batch-a', 'curator', 4, batch('a', ['source-zh', 'second-zh', 'third-zh']));
  f.write('zh-right', 'steward', 4, grant('source-zh'));
  f.write('zh2-right', 'steward', 4, grant('second-zh'));
  f.write('zh3-right', 'steward', 4, grant('third-zh'));
  f.write('fr-right', 'steward', 4, grant('source-fr'));
  f.write('rule', 'steward', 5, rule('n', { takesEffect: at(6), minimumSources: 2, minimumBatches: 2 }));
  const { kind, note, ...proposal } = draft({ items: ['aligned', 'second-zh', 'third-zh'], languages: ['fr', 'zh'] });
  const preview = f.read('coverage', proposal, 6, 'curator');
  assert.deepEqual(preview.sourceCoverage, { fr: 1, zh: 3 });
  assert.deepEqual(preview.coverage, { fr: 0, zh: 0 });
  assert.deepEqual(preview.batchCoverage, { fr: [], zh: [] });
  assert.deepEqual(preview.missingLanguages, ['fr', 'zh']);
  assert.deepEqual(preview.gaps.provenance.map((gap) => gap.language), ['fr', 'zh']);
  assert.throws(() => f.propose('insufficient', 6), { code: 'release_not_eligible' });
  f.write('confirm', 'reviewer', 7, {
    kind: 'confirm-batch', batch: 'batch-a', evidence: 'b'.repeat(64), note: '来源证明',
  });
  assert.throws(() => f.propose('still-insufficient', 7, {
    items: ['aligned', 'second-zh', 'third-zh'], languages: ['fr', 'zh'],
  }), { code: 'release_not_eligible' });
});

test('confirming batch provenance later changes eligibility only from that point on', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  f.ingest();
  f.write('zh2', 'curator', 3, node('zh-2', 'zh'));
  f.write('zh3', 'curator', 3, node('zh-3', 'zh'));
  f.write('batch-a', 'curator', 4, batch('a', ['source-zh', 'zh2', 'zh3'], { sampled: at(1) }));
  f.write('zh-right', 'steward', 4, grant('source-zh'));
  f.write('zh2-right', 'steward', 4, grant('zh2'));
  f.write('zh3-right', 'steward', 4, grant('zh3'));
  f.write('fr-right', 'steward', 4, grant('source-fr'));
  f.write('rule', 'steward', 5, rule('n', { takesEffect: at(6), minimumSources: 2, minimumBatches: 2 }));
  assert.throws(() => f.write('self-confirm', 'curator', 7, {
    kind: 'confirm-batch', batch: 'batch-a', evidence: 'a'.repeat(64), note: '自证',
  }), { code: 'batch_independence' });
  const confirmed = f.write('confirm', 'reviewer', 7, {
    kind: 'confirm-batch', batch: 'batch-a', evidence: 'a'.repeat(64), note: '独立核准',
  });
  assert.equal(confirmed.proven, true);
  const detail = f.read('batch-detail', { batch: 'batch-a' }, 8);
  assert.equal(detail.provenance, 'confirmed');
  assert.equal(detail.confirmed.by, 'reviewer');
});

test('a package first published after the rule takes effect must be reviewed again', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  withRule(f);
  f.write('batch-zh', 'curator', 4, batch('zh', ['source-zh'], { evidence: '1'.repeat(64) }));
  f.write('batch-fr', 'curator', 4, batch('fr', ['source-fr'], { evidence: '2'.repeat(64) }));
  f.write('confirm-zh', 'reviewer', 5, {
    kind: 'confirm-batch', batch: 'batch-zh', evidence: '1'.repeat(64), note: '来源证明',
  });
  f.write('confirm-fr', 'reviewer', 5, {
    kind: 'confirm-batch', batch: 'batch-fr', evidence: '2'.repeat(64), note: '来源证明',
  });
  f.write('rule', 'steward', 6, rule('n', { takesEffect: at(8), minimumSources: 1, minimumBatches: 1 }));
  const edition = f.propose('edition', 6);
  f.approve(edition, 7);
  const status = f.read('detail', { release: edition.id }, 8);
  assert.equal(status.status, 'review_required');
  assert.throws(() => f.publish(edition, 10), { code: 'review_required' });
  const reviewed = f.write('rereview', 'reviewer', 9, review(edition, 'rule'));
  assert.equal(reviewed.status, 'reviewed');
  const history = f.read('release-history', { release: edition.id }, 9);
  assert.equal(history.reviewRequired, true);
  assert.equal(history.review.decision, 'approve');
  assert.equal(history.approval.actor, 'reviewer');
  f.publish(edition, 10);
  assert.equal(f.read('detail', { release: edition.id }, 10).status, 'published');
  const consistency = inspectState(f.db.state(), 'audit');
  assert.equal(consistency.status, 'consistent');
});

test('a package already published under the old rule keeps delivering to its end', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  withRule(f);
  const edition = f.basic();
  f.write('rule', 'steward', 11, rule('n', { takesEffect: at(12), minimumSources: 2, minimumBatches: 2 }));
  const copy = f.collect(edition, 'east', 13);
  assert.equal(copy.status, 'collected');
  const history = f.read('release-history', { release: edition.id }, 13);
  assert.equal(history.reviewRequired, false);
  assert.equal(history.currentRule.minimumBatches, 2);
  assert.equal(history.publishedUnderRule, null);
});

test('a release first published before the rule keeps the old rule when rechecked at its own time', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  withRule(f);
  f.write('batch-zh', 'curator', 4, batch('zh', ['source-zh']));
  f.write('batch-fr', 'curator', 4, batch('fr', ['source-fr']));
  f.write('confirm-zh', 'reviewer', 5, { kind: 'confirm-batch', batch: 'batch-zh', evidence: '1'.repeat(64), note: '证明' });
  f.write('confirm-fr', 'reviewer', 5, { kind: 'confirm-batch', batch: 'batch-fr', evidence: '2'.repeat(64), note: '证明' });
  f.write('rule', 'steward', 6, rule('n', { takesEffect: at(12), minimumSources: 2, minimumBatches: 2 }));
  const edition = f.propose('edition', 6);
  f.approve(edition, 7);
  f.publish(edition, 10);
  assert.equal(f.collect(edition, 'east', 10).status, 'collected');
  const history = f.read('release-history', { release: edition.id }, 12);
  assert.equal(history.publishedUnderRule, null);
  assert.equal(history.reviewRequired, false);
  const state = f.db.transact('read', () => f.db.state());
  assert.equal(state.releases[edition.id].published.rule, null);
});

test('batch records list unproven sources separately from covered batches', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  withRule(f);
  f.write('clear', 'curator', 4, batch('clear', ['source-zh'], { evidence: '3'.repeat(64) }));
  f.write('confirm', 'reviewer', 5, { kind: 'confirm-batch', batch: 'clear', evidence: '3'.repeat(64), note: '来源证明' });
  f.write('legacy', 'curator', 5, batch('legacy', ['source-fr']));
  const rows = f.read('batch-register', { collection: 'readings' }, 6);
  assert.deepEqual(rows.items.map((row) => [row.id, row.provenance]),
    [['clear', 'confirmed'], ['legacy', 'unproven']]);
  const report = f.read('language-coverage', { node: 'aligned' }, 6);
  const zh = report.languages.find((row) => row.language === 'zh');
  assert.deepEqual(zh.batchIds, ['clear']);
  const fr = report.languages.find((row) => row.language === 'fr');
  assert.equal(fr.independentBatches, 0);
  assert.deepEqual(fr.unprovenSources, ['source-fr']);
});

test('coverage and rules are queryable as known at an earlier journal position', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  withRule(f);
  const before = f.db.audit('audit');
  f.write('rule', 'steward', 5, rule('n', { takesEffect: at(8) }));
  const after = f.db.audit('audit');
  const past = f.db.historical('audit', before.position);
  const rulesBefore = query(past.state, 'audit', { view: 'coverage-rules', args: { collection: 'readings' } }, at(5));
  assert.equal(rulesBefore.total, 0);
  assert.equal(rulesBefore.current, null);
  const rulesAfter = f.read('coverage-rules', { collection: 'readings' }, 5);
  assert.equal(rulesAfter.total, 1);
  assert.equal(rulesAfter.current, null);
  const atPoint = f.read('coverage-rule', { rule: 'rule' }, 6);
  assert.equal(atPoint.stage, 'scheduled');
  assert.equal(atPoint.minimumBatches, 1);
  const live = f.read('coverage-rules', { collection: 'readings' }, 8);
  assert.equal(live.current.id, 'rule');
  assert.equal(past.position, before.position);
  assert.equal(after.position, before.position + 1);
});

test('a rule cannot be registered after it has already taken effect or loosen the standard', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  f.ingest();
  assert.throws(() => f.write('late', 'steward', 5, rule('late', { takesEffect: at(4) })), { code: 'rule_effective' });
  f.write('base', 'steward', 5, rule('base', { takesEffect: at(6), minimumSources: 2, minimumBatches: 2 }));
  assert.throws(() => f.write('loose', 'steward', 7, rule('loose', { takesEffect: at(9), minimumSources: 1 })), { code: 'rule_loosened' });
  assert.throws(() => f.write('loose-batches', 'steward', 7, rule('loose', { takesEffect: at(9), minimumBatches: 1 })), { code: 'rule_loosened' });
  assert.throws(() => f.write('curator-rule', 'curator', 7, rule('bad', { takesEffect: at(9) })), { code: 'actor_scope' });
});

test('a recheck denial blocks publication and leaves the original approval separately visible', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  withRule(f);
  f.write('rule', 'steward', 6, rule('n', { takesEffect: at(8), minimumSources: 1, minimumBatches: 1 }));
  const edition = f.propose('edition', 6);
  f.approve(edition, 7);
  f.write('deny', 'reviewer', 9, review(edition, 'rule', 'deny'));
  assert.equal(f.read('detail', { release: edition.id }, 9).status, 'denied');
  assert.throws(() => f.publish(edition, 10), { code: 'publish_not_ready' });
  const history = f.read('release-history', { release: edition.id }, 9);
  assert.equal(history.approval.decision, 'approve');
  assert.equal(history.review.decision, 'deny');
});

test('a later batch confirmation does not rewrite an earlier published coverage conclusion', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  withRule(f);
  f.write('batch-zh', 'curator', 4, batch('zh', ['source-zh']));
  f.write('batch-fr', 'curator', 4, batch('fr', ['source-fr']));
  f.write('confirm-zh', 'reviewer', 5, { kind: 'confirm-batch', batch: 'batch-zh', evidence: '1'.repeat(64), note: '证明' });
  f.write('confirm-fr', 'reviewer', 5, { kind: 'confirm-batch', batch: 'batch-fr', evidence: '2'.repeat(64), note: '证明' });
  f.write('rule', 'steward', 5, rule('n', { takesEffect: at(9), minimumSources: 1, minimumBatches: 1 }));
  const edition = f.propose('edition', 6);
  f.approve(edition, 7);
  f.write('review-now', 'reviewer', 9, review(edition, 'rule'));
  const baseline = structuredClone(f.read('release-history', { release: edition.id }, 9).review.baseline);
  assert.deepEqual(baseline.batchCoverage, { fr: ['batch-fr'], zh: ['batch-zh'] });
  f.publish(edition, 10);
  f.write('zh2', 'curator', 11, node('zh-again', 'zh'));
  f.write('zh2-right', 'steward', 11, grant('zh2', { starts: at(11), ends: at(100) }));
  f.write('batch-zh2', 'curator', 11, batch('zh-2', ['zh2']));
  f.write('attest-zh2', 'reviewer', 12, {
    kind: 'confirm-batch', batch: 'batch-zh2', evidence: '3'.repeat(64), note: '补记',
  });
  const after = f.read('release-history', { release: edition.id }, 12);
  assert.deepEqual(after.review.baseline, baseline);
  assert.equal(after.status, 'published');
  const batches = f.read('batch-register', { collection: 'readings', proven: true }, 12);
  assert.deepEqual(batches.items.map((row) => row.id), ['batch-fr', 'batch-zh', 'batch-zh2']);
});

import { allowed, collectionOf, purposes } from '../rights/registry.mjs';
import { digest, fields, hash, id, ids, own, pick, requireFact, text } from '../rights/values.mjs';
import { recheck, scan, timeWindow } from '../lineage/vetting.mjs';
import { currentRule, ruleFor, ruleSummary } from '../lineage/policy.mjs';

export function releaseOf(state, key) {
  const release = own(state.releases, id(key, '发布单'));
  requireFact(release, 'unknown_release', '没有此发布单');
  return release;
}

export function intended(state, raw, now) {
  const collection = collectionOf(state, raw.collection);
  const target = {
    collection: collection.id, purpose: pick(raw.purpose, purposes, '用途'),
    recipients: ids(raw.recipients, 1, 30), items: ids(raw.items, 1, 80), languages: ids(raw.languages, 1, 20),
    ...timeWindow(raw, now),
  };
  requireFact(target.languages.every((language) => collection.languages.includes(language)),
    'unknown_language', '选定语种不属于资料集');
  for (const id of target.recipients) allowed(state, id, 'recipient', collection.id);
  return target;
}

export function proposeRelease(state, actor, raw, context) {
  fields(raw, ['kind', 'collection', 'purpose', 'recipients', 'items', 'languages', 'starts', 'ends', 'note'],
    ['reviewOf', 'recheckOf', 'amendOf', 'prior', 'supersedes']);
  const target = intended(state, raw, context.now);
  allowed(state, actor, 'curator', target.collection);
  const rule = ruleFor(state, target, context.now);
  const pinned = scan(state, target, { rule });
  requireFact(!pinned.held.length && !pinned.missing.length && !pinned.missingLanguages.length,
    'release_not_eligible', '发布对象缺少授权、资料隔离或独立来源不足');
  const prior = raw.reviewOf ?? raw.recheckOf ?? raw.amendOf ?? raw.prior ?? raw.supersedes ?? null;
  const seal = hash({ target, pinned });
  const request = { ...target, id: context.request, pinned, seal, actor, created: context.now,
    note: text(raw.note), approved: null, published: null, invalidated: null, deliveries: {},
    rule: ruleSummary(rule), prior: prior === null ? null : id(prior, '原发布单'), review: null };
  state.releases[request.id] = request;
  return { id: request.id, status: 'proposed', seal, sources: pinned.sources.length,
    rule: request.rule };
}

function usable(state, item, time) {
  requireFact(!item.invalidated && time < item.ends && recheck(state, item).ok,
    'release_invalid', '批准资料或固定授权已失效');
}

function requiresReview(state, item, at) {
  if (item.published) return false;
  const current = currentRule(state, item.collection, at);
  if (!current) return false;
  if ((item.rule?.id ?? null) === current.id) return false;
  return !(item.review?.decision === 'approve' && item.review.rule === current.id);
}

export function approveRelease(state, actor, raw, context) {
  fields(raw, ['kind', 'release', 'seal', 'decision', 'note'], ['reviewOf', 'recheckOf', 'rule']);
  const item = releaseOf(state, raw.release);
  allowed(state, actor, 'reviewer', item.collection);
  requireFact(!item.approved && actor !== item.actor, 'independent_review', '需要未复核的单及独立批准人');
  usable(state, item, context.now);
  requireFact(digest(raw.seal) === item.seal, 'review_seal', '审核摘要与原发布计划不符');
  const decision = pick(raw.decision, ['approve', 'deny'], '审核决定');
  item.approved = { actor, decision, at: context.now, note: text(raw.note),
    rule: item.rule?.id ?? null, seal: item.seal };
  return { id: item.id, status: decision, rule: item.rule };
}

// Packages crossing the rule's effective moment before their first publication are
// rechecked against the new rule. The new decision is recorded separately from the
// original approval and remains queryable at its own journal position.
export function reviewRelease(state, actor, raw, context) {
  fields(raw, ['kind', 'release', 'rule', 'decision', 'note'],
    ['seal', 'reviewOf', 'recheckOf', 'originalSeal', 'basis']);
  const item = releaseOf(state, raw.release);
  allowed(state, actor, 'reviewer', item.collection);
  requireFact(actor !== item.actor, 'independent_review', '复核须由原经办人之外的人员办理');
  requireFact(item.approved && !item.published, 'review_not_pending', '只有已批准但尚未首次发布的单需要复核');
  usable(state, item, context.now);
  const rule = currentRule(state, item.collection, context.now);
  requireFact(rule, 'unknown_rule', '当前没有生效的覆盖规则');
  requireFact(item.rule?.id !== rule.id && !(item.review?.decision === 'approve' && item.review.rule === rule.id),
    'review_not_required', '该单无需按新规则复核');
  requireFact(raw.rule === rule.id, 'review_rule', '复核应引用当前生效的覆盖规则');
  const decision = pick(raw.decision, ['approve', 'deny'], '复核结论');
  if (raw.seal !== undefined) {
    requireFact(digest(raw.seal) === item.seal, 'review_seal', '复核摘要与原发布计划不符');
  }
  const chosen = decision === 'approve' ? scan(state, item, { rule, at: context.now }) : null;
  if (chosen) {
    requireFact(!chosen.held.length && !chosen.missing.length && !chosen.missingLanguages.length,
      'review_not_eligible', '按新规则复核时仍有缺口');
    requireFact(!item.pinned.held.length, 'review_not_eligible', '资料仍在隔离');
  }
  const previous = item.review;
  if (previous) {
    item.reviews ??= [];
    item.reviews.push(previous);
  }
  item.review = {
    by: actor, at: context.now, decision, note: text(raw.note), rule: rule.id, seal: item.seal,
    previous: previous?.by ?? null, priorSeal: item.approved?.seal ?? null,
    batchGaps: decision === 'approve' ? chosen.batchGaps : null,
    baseline: decision === 'approve' ? {
      sources: chosen.sources.length, minimumSources: chosen.rule.minimumSources,
      minimumBatches: chosen.rule.minimumBatches,
      coverage: chosen.coverage, batchCoverage: chosen.batchCoverage,
    } : null,
  };
  return { id: item.id, status: 'reviewed', decision, rule: rule.id,
    previous: item.approved?.seal ?? null, batchGaps: item.review.batchGaps };
}

export function publishRelease(state, actor, raw, context) {
  fields(raw, ['kind', 'release']);
  const item = releaseOf(state, raw.release);
  allowed(state, actor, 'curator', item.collection);
  requireFact(actor === item.actor && item.approved?.decision === 'approve' && !item.published &&
    item.review?.decision !== 'deny', 'publish_not_ready', '须由原经办人发布已批准的内容');
  usable(state, item, context.now);
  requireFact(context.now >= item.starts, 'release_not_started', '发布窗口尚未生效');
  const rule = currentRule(state, item.collection, context.now);
  if (requiresReview(state, item, context.now)) {
    requireFact(item.review?.decision === 'approve' && item.review?.rule === (rule?.id ?? null),
      'review_required', '跨越规则生效时间才首次发布的单须按新规则复核');
  }
  item.published = { actor, at: context.now, rule: rule?.id ?? null,
    review: item.review?.by ?? null };
  return { id: item.id, status: 'published', seal: item.seal,
    rule: rule ? ruleSummary(rule) : item.rule };
}

export function releaseStatus(state, item, now) {
  if (item.invalidated) return 'withdrawn';
  if (item.approved?.decision === 'deny' || item.review?.decision === 'deny') return 'denied';
  if (now >= item.ends) return 'expired';
  if (!item.approved) return 'proposed';
  if (!item.published) return requiresReview(state, item, now) ? 'review_required' : 'approved';
  return 'published';
}

export function invalidate(state, item, source, time) {
  if (item.invalidated || item.approved?.decision === 'deny') return false;
  if (time >= item.ends && Object.keys(item.deliveries).length === 0) return false;
  item.invalidated = { ...source, at: time };
  for (const record of Object.values(item.deliveries)) {
    record.stop = { at: time, cause: source.kind, reference: source.reference, response: null };
  }
  return true;
}

export function invalidateMatching(state, predicate, cause, now) {
  const found = [];
  for (const item of Object.values(state.releases)) {
    if (predicate(item) && invalidate(state, item, cause, now)) found.push(item.id);
  }
  return found.sort();
}

export function withdrawRelease(state, actor, raw, context) {
  fields(raw, ['kind', 'release', 'reason']);
  const item = releaseOf(state, raw.release);
  allowed(state, actor, 'steward', item.collection);
  const reason = text(raw.reason);
  requireFact(invalidate(state, item, { kind: 'release', reference: item.id, reason, actor }, context.now),
    'release_not_withdrawable', '发布单已停用或不具备可撤回状态');
  return { id: item.id, status: 'withdrawn', notified: Object.keys(item.deliveries).sort() };
}

import { releaseOf, releaseStatus } from '../distribution/outbox.mjs';
import { closure, nodeOf } from '../lineage/nodes.mjs';
import { currentRule, ruleFor, ruleSummary } from '../lineage/policy.mjs';
import { fits, grantOf } from '../rights/grants.mjs';
import { allowed, allowedAny, collectionOf } from '../rights/registry.mjs';
import { fields, id, own, requireFact, order } from '../rights/values.mjs';
import { selectPage } from './impact.mjs';

function explainGrant(grant, scope) {
  if (fits(grant, scope)) return 'accepted';
  if (grant.revoked) return 'withdrawn';
  if (grant.start > scope.from) return 'not_yet_effective';
  if (grant.end < scope.until) return 'ends_before_release';
  if (!grant.recipients.includes(scope.recipient)) return 'recipient_outside_scope';
  if (scope.derivative && !grant.derivatives) return 'original_only';
  return 'purpose_outside_scope';
}

export function releaseEvidence(state, actor, raw, at) {
  fields(raw, ['release'], ['limit', 'after', 'recipient']);
  const item = releaseOf(state, raw.release);
  allowed(state, actor, 'auditor', item.collection);
  const recipient = raw.recipient === undefined ? null : id(raw.recipient);
  requireFact(!recipient || item.recipients.includes(recipient), 'unknown_recipient', '接收方未获此发布单的范围');
  const relevant = item.pinned.authorizations.filter((link) => !recipient || link.recipient === recipient);
  const groups = new Map();
  for (const link of relevant) {
    const grant = grantOf(state, link.grant);
    const result = explainGrant(grant, { ...link, purpose: item.purpose, from: item.starts, until: item.ends });
    const current = groups.get(link.source) ?? { id: link.source, recipients: [] };
    current.recipients.push({
      id: link.recipient, grant: link.grant, result, derivative: link.derivative,
      stop: own(item.deliveries, link.recipient)?.stop?.at ?? null,
    });
    groups.set(link.source, current);
  }
  const held = item.pinned.graph.map((id) => own(state.holds, id))
    .filter((entry) => entry && !entry.recovered).map(({ id, node }) => ({ id, node }));
  const governed = ruleFor(state, item);
  return { release: item.id, status: releaseStatus(state, item, at), held,
    starts: item.starts, ends: item.ends, pinned: item.seal, rule: item.rule ?? ruleSummary(governed),
    ...selectPage([...groups.values()], raw) };
}

// Shows the rule recorded on the package, the rule that was in force at its first
// publication, and the current rule, so an auditor can see whether a later rule
// required rechecking and whether the past decision stayed as it was.
export function releaseHistory(state, actor, raw, at) {
  fields(raw, ['release']);
  const item = releaseOf(state, raw.release);
  allowedAny(state, actor, ['auditor', 'reviewer'], item.collection);
  const current = currentRule(state, item.collection, at);
  const live = item.published ? currentRule(state, item.collection, item.published.at) : null;
  const status = releaseStatus(state, item, at);
  const governing = item.published ? live : current;
  return {
    release: item.id, collection: item.collection, status,
    proposedRule: item.rule ?? null,
    firstPublished: item.published ?? null,
    publishedUnderRule: live ? ruleSummary(live) : null,
    currentRule: current ? ruleSummary(current) : null,
    ruleChanged: Boolean(current) && (item.rule?.id ?? null) !== current.id,
    reviewRequired: Boolean(governing) && (item.rule?.id ?? null) !== governing.id,
    approval: item.approved ?? null, reviews: item.reviews ?? [], review: item.review ?? null,
    publication: item.published ?? null, prior: item.prior ?? null,
  };
}

function rootCount(nodes) {
  const count = {};
  for (const item of nodes) {
    if (item.form !== 'source') continue;
    count[item.language] = (count[item.language] ?? 0) + 1;
  }
  return count;
}

export function compareRelease(state, actor, raw) {
  fields(raw, ['earlier', 'later'], ['after', 'limit']);
  const earlier = releaseOf(state, raw.earlier);
  const later = releaseOf(state, raw.later);
  requireFact(earlier.collection === later.collection && earlier.id !== later.id &&
    earlier.created <= later.created, 'comparison_scope', '请选择同一资料集的前后两次发布');
  allowed(state, actor, 'auditor', earlier.collection);
  const left = new Set(earlier.items);
  const right = new Set(later.items);
  const keys = [...new Set([...left, ...right])].sort(order);
  const rows = keys.map((key) => {
    const source = nodeOf(state, key);
    return { id: key, language: source.language, form: source.form, state: !left.has(key) ? 'added' :
      !right.has(key) ? 'removed' : 'shared' };
  });
  const subject = (record) => Object.fromEntries(record.pinned.authorizations
    .map((link) => [link.source + '/' + link.recipient, link.grant]));
  const before = subject(earlier);
  const after = subject(later);
  const links = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [...links].filter((key) => own(before, key) !== own(after, key)).length;
  return {
    collection: later.collection, earlier: earlier.id, later: later.id,
    previousCoverage: rootCount(closure(state, earlier.items)), nextCoverage: rootCount(closure(state, later.items)),
    grantsChanged: changed, ...selectPage(rows, raw),
  };
}

export function grantInventory(state, actor, raw, at) {
  fields(raw, ['collection'], ['source', 'limit', 'after']);
  const group = collectionOf(state, raw.collection);
  allowed(state, actor, 'auditor', group.id);
  const source = raw.source === undefined ? null : nodeOf(state, raw.source);
  requireFact(!source || (source.collection === group.id && source.form === 'source'),
    'source_required', '选择本资料集内的原始资料');
  const rows = [];
  for (const entry of Object.values(state.grants)) {
    if (entry.collection !== group.id || (source && source.id !== entry.source)) continue;
    const { id, by, recipients, purpose, start, end, revoked } = entry;
    const stage = revoked ? 'withdrawn' : at >= end ? 'expired' : at < start ? 'scheduled' : 'active';
    rows.push({ id, source: entry.source, by, purpose, recipients, start, end, stage,
      derivatives: entry.derivatives, revoked: revoked?.at ?? null });
  }
  const counts = {};
  for (const row of rows) counts[row.stage] = (counts[row.stage] ?? 0) + 1;
  return { collection: group.id, counts, ...selectPage(rows, raw) };
}

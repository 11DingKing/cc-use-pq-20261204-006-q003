import { packet } from '../distribution/receipts.mjs';
import { closure } from '../lineage/nodes.mjs';
import { recheck } from '../lineage/vetting.mjs';
import { currentRule } from '../lineage/policy.mjs';
import { globalAudit } from '../rights/registry.mjs';
import { hash, own } from '../rights/values.mjs';

function checkNode(state, node, issue) {
  const parents = node.parents.map((parent) => own(state.nodes, parent));
  if (parents.some((parent) => !parent || parent.depth >= node.depth || parent.collection !== node.collection)) {
    issue('lineage', '父资料不存在、范围不同或深度次序错误');
    return;
  }
  const expected = node.form === 'source' ? [node.id] : [...new Set(parents.flatMap((parent) => parent.sources))].sort();
  if (hash(expected) !== hash(node.sources)) issue('sources', '独立来源集合与上游不符');
  const current = own(state.holds, node.id);
  if (current && hash(current) !== hash(own(state.holdHistory, current.id) ?? null)) {
    issue('hold_history', '现行隔离与其历史凭据不同');
  }
}

function checkStop(stop, issue) {
  const earlier = stop.previous ?? [];
  const attempts = stop.response ? [...earlier, stop.response] : earlier;
  let earliest = stop.at;
  const seen = new Set();
  for (const [index, attempt] of attempts.entries()) {
    if (attempt.observed < earliest || attempt.at < attempt.observed ||
      (attempt.review && attempt.review.at < attempt.at)) {
      issue('stop_timeline', '处置回证与复核的时间次序不符');
    }
    if (seen.has(attempt.reference)) issue('stop_reference', '同一领取物重复使用处置回证');
    if (index < earlier.length && attempt.review?.decision !== 'reject') {
      issue('stop_review', '已被替代的回证缺少退回复核');
    }
    seen.add(attempt.reference);
    earliest = attempt.review?.at ?? attempt.at;
  }
}

function checkBatch(state, batch, issue) {
  for (const source of batch.sources) {
    const node = own(state.nodes, source);
    if (!node || node.form !== 'source' || node.collection !== batch.collection) {
      issue('batch_source', '采样批引用了不存在或非原始的資料');
    }
    const owner = Object.values(state.batches).find((entry) => entry.sources.includes(source));
    if (owner?.id !== batch.id) issue('batch_duplicate_source', '原始资料同时属于多个采样批');
  }
  if (batch.confirmed && batch.confirmed.by === batch.by) {
    issue('batch_independence', '采样批核准人与登记人相同');
  }
}

function checkRule(state, rule, issue) {
  const previous = rule.previous === null ? null : own(state.coverageRules, rule.previous);
  if (previous && rule.minimumSources < previous.minimumSources) {
    issue('rule_loosened', '覆盖规则降低了独立来源要求');
  }
  if (previous && rule.minimumBatches < previous.minimumBatches) {
    issue('rule_loosened', '覆盖规则降低了独立采样批要求');
  }
  const earlier = Object.values(state.coverageRules).filter((entry) => entry.id !== rule.id &&
    entry.collection === rule.collection && entry.recordedAt <= rule.recordedAt);
  if (earlier.some((entry) => entry.takesEffect > rule.takesEffect &&
      entry.minimumSources < rule.minimumSources)) {
    issue('rule_precedence', '较晚登记的规则会先于已登记规则生效且要求更低');
  }
}

function checkRelease(state, release, issue) {
  const target = Object.fromEntries(
    ['collection', 'purpose', 'recipients', 'items', 'languages', 'starts', 'ends']
      .map((key) => [key, release[key]]));
  if (release.seal !== hash({ target, pinned: release.pinned })) issue('release_seal', '批准范围摘要不符');
  if (release.items.some((key) => !own(state.nodes, key))) {
    issue('release_item', '发布单引用了不存在的资料');
    return;
  }
  const scope = closure(state, release.items).map((node) => node.id);
  if (hash(scope) !== hash(release.pinned.graph)) issue('release_lineage', '固定图范围与原资料链不同');
  if (release.pinned.authorizations.some((link) => !own(state.grants, link.grant))) {
    issue('release_grant', '发布单引用了不存在的授权');
  } else if (!release.invalidated && release.approved?.decision !== 'deny' && release.ends > state.at &&
    !recheck(state, release).ok) {
    issue('unpropagated_stop', '当前发布未记录应有的撤回');
  }
  if (release.published && release.approved?.decision !== 'approve') {
    issue('publish_without_approval', '发布缺少独立批准');
  }
  if (release.review && release.review.rule !== currentRule(state, release.collection, release.review.at)?.id) {
    issue('review_rule', '复核所引用的规则在当时尚未生效');
  }
  if (release.published) {
    const live = currentRule(state, release.collection, release.published.at);
    if ((release.published.rule ?? null) !== (live?.id ?? null)) {
      issue('publish_rule', '首次发布未按当时生效的规则记录');
    }
    if ((release.rule?.id ?? null) !== (live?.id ?? null) &&
      !(release.review?.decision === 'approve' && release.review.rule === (live?.id ?? null))) {
      issue('review_required', '跨越规则生效时间的首次发布缺少新规则复核');
    }
  }
  for (const [recipient, delivery] of Object.entries(release.deliveries)) {
    if (!release.published || !release.recipients.includes(recipient) ||
      packet(state, release, recipient).digest !== delivery.digest) {
      issue('delivery', '领取者或文件摘要不在原发布范围');
    }
    if (Boolean(release.invalidated) !== Boolean(delivery.stop) ||
      (delivery.stop && delivery.stop.at !== release.invalidated?.at)) {
      issue('delivery_stop', '停用决定未透传到实际领取回执');
    }
    if (delivery.stop) checkStop(delivery.stop, issue);
  }
}

export function inspectState(state, actor) {
  globalAudit(state, actor);
  const issues = [];
  for (const item of Object.values(state.nodes)) {
    checkNode(state, item, (field, description) => issues.push({ id: item.id, field, description }));
  }
  for (const item of Object.values(state.batches ?? {})) {
    checkBatch(state, item, (field, description) => issues.push({ id: item.id, field, description }));
  }
  for (const item of Object.values(state.coverageRules ?? {})) {
    checkRule(state, item, (field, description) => issues.push({ id: item.id, field, description }));
  }
  for (const item of Object.values(state.releases)) {
    checkRelease(state, item, (field, description) => issues.push({ id: item.id, field, description }));
  }
  return { status: issues.length ? 'inconsistent' : 'consistent', issues,
    nodes: Object.keys(state.nodes).length, releases: Object.keys(state.releases).length,
    batches: Object.keys(state.batches ?? {}).length, rules: Object.keys(state.coverageRules ?? {}).length };
}

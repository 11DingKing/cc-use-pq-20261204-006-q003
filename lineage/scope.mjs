import { allowed, purposes } from '../rights/registry.mjs';
import { clock, fields, ids, own, order, pick, requireFact } from '../rights/values.mjs';
import { batchForSource, proven } from './batches.mjs';
import { closure, nodeOf } from './nodes.mjs';
import { ruleFor, ruleSummary } from './policy.mjs';
import { coverageByLanguage } from './vetting.mjs';

function accessibleForPurpose(state, root, target) {
  const byRecipient = [];
  for (const recipient of target.recipients) {
    const checks = root.sources.map((source) => {
      const applicable = Object.values(state.grants).filter((grant) =>
        grant.source === source && grant.purpose === target.purpose && grant.recipients.includes(recipient) &&
        (!target.derivative || grant.derivatives) && !grant.revoked && grant.end > target.from);
      const intervals = applicable.map((grant) => ({
        id: grant.id, from: Math.max(grant.start, target.from), to: grant.end,
      })).sort((left, right) => left.from - right.from || right.to - left.to);
      return { source, intervals };
    });
    const possible = checks.length && checks.every((item) => item.intervals.length);
    const times = [...new Set(checks.flatMap((entry) => entry.intervals.map((item) => item.from)))].sort((a, b) => a - b);
    let first = null;
    if (possible) {
      for (const start of times) {
        const chosen = checks.map(({ intervals }) => intervals.filter(({ from, to }) => from <= start && start < to)
          .sort((a, b) => b.to - a.to)[0]);
        if (chosen.every(Boolean)) {
          first = { start, end: Math.min(...chosen.map(({ to }) => to)) };
          break;
        }
      }
    }
    byRecipient.push({ id: recipient, first, missingSources: checks.filter(({ intervals }) => !intervals.length)
      .map(({ source }) => source) });
  }
  return byRecipient;
}

export function nextWindow(state, actor, raw, at) {
  fields(raw, ['node', 'purpose', 'recipients', 'from']);
  const root = nodeOf(state, raw.node);
  allowed(state, actor, 'curator', root.collection);
  const purpose = pick(raw.purpose, purposes, '用途');
  const recipients = ids(raw.recipients, 1, 20);
  for (const recipient of recipients) allowed(state, recipient, 'recipient', root.collection);
  const from = clock(raw.from);
  requireFact(from >= at, 'history_required', '预查从当前时点开始');
  const blocked = closure(state, [root.id]).filter((entry) => own(state.holds, entry.id) &&
    !state.holds[entry.id].recovered).map((entry) => entry.id);
  const rule = ruleFor(state, { collection: root.collection, starts: from }, at);
  const scope = { purpose, recipients, from, derivative: root.form !== 'source' };
  const batches = coverageByLanguage(state, root.sources, rule);
  const uncovered = root.sources.filter((source) => {
    const batch = batchForSource(state, source);
    return !proven(batch);
  }).sort(order);
  if (blocked.length) return { node: root.id, blocked, rule: ruleSummary(rule), recipients: [] };
  return {
    node: root.id, blocked, rule: ruleSummary(rule),
    batchCoverage: batches.batchCoverage, unprovenSources: uncovered,
    recipients: accessibleForPurpose(state, root, scope),
  };
}

export function languageCoverage(state, actor, raw) {
  fields(raw, ['node']);
  const root = nodeOf(state, raw.node);
  allowed(state, actor, 'auditor', root.collection);
  const nodes = closure(state, [root.id]);
  const byLanguage = new Map();
  for (const node of nodes) {
    const current = byLanguage.get(node.language) ?? { language: node.language,
      original: [], derived: [], held: [], from: new Set(), batches: new Set(), unproven: [] };
    if (node.form === 'source') current.original.push(node.id);
    else current.derived.push(node.id);
    if (own(state.holds, node.id) && !state.holds[node.id].recovered) current.held.push(node.id);
    for (const source of node.sources) {
      current.from.add(source);
      const batch = batchForSource(state, source);
      if (proven(batch)) current.batches.add(batch.id);
      else current.unproven.push(source);
    }
    byLanguage.set(node.language, current);
  }
  const reports = [...byLanguage.values()].sort((a, b) => a.language < b.language ? -1 : 1)
    .map(({ from, batches, unproven, ...report }) => ({
      ...report, independentlyTraced: from.size,
      independentBatches: batches.size, batchIds: [...batches].sort(order),
      unprovenSources: [...new Set(unproven)].sort(order),
    }));
  return { node: root.id, independentTotal: root.sources.length, languages: reports };
}

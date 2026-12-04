import { allowed, collectionOf } from '../rights/registry.mjs';
import { clock, fields, id, integer, own, order, requireFact, text } from '../rights/values.mjs';

// The dataset owner registers a coverage rule ahead of its effective moment.
// Releases already published under the earlier rule keep delivering until their
// own agreement ends unless a grant is withdrawn or material is held separately.
// Releases first published from the effective moment onward are judged again.

const ruleSources = ['minimumSources', 'minSources', 'sources', 'minimumIndependentSources', 'independentSources'];
const ruleBatches = ['minimumBatches', 'minBatches', 'batches', 'minimumIndependentBatches',
  'minimumSamples', 'minimumSampleBatches'];
const effectiveFields = ['takesEffect', 'effectiveAt', 'effective', 'from', 'starts', 'inForceFrom'];

function firstPresent(raw, names) {
  for (const name of names) {
    if (Object.hasOwn(raw, name)) return raw[name];
  }
  return undefined;
}

function languageList(value, group) {
  requireFact(Array.isArray(value) && value.length >= 1 && value.length <= 30,
    'bad_array', '语种列表数量超限');
  const decoded = value.map((item) => id(item, '语种'));
  requireFact(decoded.every((language) => group.languages.includes(language)),
    'unknown_language', '选定语种不属于资料集');
  requireFact(new Set(decoded).size === decoded.length, 'duplicate_item', '语种有重复');
  return decoded.sort(order);
}

export function ruleOf(state, key) {
  const record = own(state.coverageRules, id(key, '覆盖规则'));
  requireFact(record, 'unknown_rule', '没有此覆盖规则');
  return record;
}

export function currentRule(state, collection, at) {
  const candidates = Object.values(state.coverageRules)
    .filter((rule) => rule.collection === collection && rule.takesEffect <= at)
    .sort((left, right) => right.takesEffect - left.takesEffect ||
      right.recordedAt - left.recordedAt || (left.id < right.id ? -1 : 1));
  return candidates[0] ?? null;
}

export function ruleFor(state, target, at) {
  const moment = at === undefined ? target.starts : at;
  const rule = currentRule(state, target.collection, moment);
  if (!rule) {
    const group = collectionOf(state, target.collection);
    return { id: null, takesEffect: null, collection: group.id,
      minimumSources: group.minimumSources, minimumBatches: 0,
      languages: group.languages.slice(), inherited: true };
  }
  return { ...rule };
}

export function registerCoverageRule(state, actor, raw, context) {
  fields(raw, ['kind', 'collection'],
    [...effectiveFields, ...ruleSources, ...ruleBatches, 'languages', 'note', 'name', 'reason']);
  const group = collectionOf(state, raw.collection);
  allowed(state, actor, 'steward', group.id);
  const effectiveRaw = firstPresent(raw, effectiveFields);
  requireFact(effectiveRaw !== undefined, 'missing_field', '缺少生效时间');
  const takesEffect = clock(effectiveRaw);
  requireFact(takesEffect >= context.now, 'rule_effective', '覆盖规则须预先登记并从随后时刻生效');
  const previous = currentRule(state, group.id, context.now);
  const sourceRaw = firstPresent(raw, ruleSources);
  const batchRaw = firstPresent(raw, ruleBatches);
  requireFact(sourceRaw !== undefined || batchRaw !== undefined, 'missing_field',
    '缺少新的覆盖标准');
  const minimumSources = sourceRaw === undefined ? (previous?.minimumSources ?? group.minimumSources) :
    integer(sourceRaw, 1, 30, '最低独立来源数');
  const minimumBatches = batchRaw === undefined ? (previous?.minimumBatches ?? 0) :
    integer(batchRaw, 1, 30, '最低独立采样批数');
  requireFact(minimumSources >= (previous?.minimumSources ?? group.minimumSources),
    'rule_loosened', '新规则不能低于现行独立来源要求');
  requireFact(minimumBatches >= (previous?.minimumBatches ?? 0),
    'rule_loosened', '新规则不能低于现行独立采样批要求');
  const languages = raw.languages === undefined ? group.languages.slice() :
    languageList(raw.languages, group);
  const rule = {
    id: context.request, collection: group.id, takesEffect, minimumSources, minimumBatches,
    languages, previous: previous?.id ?? null, by: actor, recordedAt: context.now,
    note: raw.note === undefined ? null : text(raw.note),
  };
  state.coverageRules[rule.id] = rule;
  return {
    id: rule.id, status: 'registered', collection: rule.collection, takesEffect,
    minimumSources, minimumBatches, languages: rule.languages,
    effective: takesEffect,
  };
}

export function ruleSummary(rule) {
  if (!rule) return null;
  return {
    id: rule.id ?? null, collection: rule.collection, takesEffect: rule.takesEffect ?? null,
    minimumSources: rule.minimumSources, minimumBatches: rule.minimumBatches,
    languages: rule.languages.slice(),
  };
}

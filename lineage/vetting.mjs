import { chooseGrant, fits, grantOf } from '../rights/grants.mjs';
import { collectionOf } from '../rights/registry.mjs';
import { clock, day, order, own, requireFact } from '../rights/values.mjs';
import { batchForSource, proven } from './batches.mjs';
import { closure, nodeOf } from './nodes.mjs';
import { ruleFor, ruleSummary } from './policy.mjs';

export function coverageByLanguage(state, sources, rule) {
  const sourceCounts = {};
  const provenCounts = {};
  const unprovenBy = {};
  for (const source of sources) {
    const language = state.nodes[source].language;
    sourceCounts[language] = (sourceCounts[language] ?? 0) + 1;
    const batch = batchForSource(state, source);
    if (proven(batch)) {
      provenCounts[language] ??= new Set();
      provenCounts[language].add(batch.id);
    } else {
      (unprovenBy[language] ??= []).push(source);
    }
  }
  const legacy = rule.minimumBatches === 0;
  const batchCoverage = {};
  const coverage = {};
  for (const language of Object.keys(sourceCounts).sort(order)) {
    const batchIds = [...(provenCounts[language] ?? [])].sort(order);
    batchCoverage[language] = batchIds;
    coverage[language] = legacy ? sourceCounts[language] : batchIds.length;
  }
  return { sourceCounts, batchCoverage, coverage, unprovenBy, legacy };
}

function checkLanguages(state, target, rule, sources) {
  const { sourceCounts, batchCoverage, coverage, unprovenBy, legacy } = coverageByLanguage(state, sources, rule);
  const relevant = target.languages.slice();
  const inRule = (language) => rule.languages.includes(language);
  const missingLanguages = relevant.filter((language) => {
    if (!inRule(language)) return true;
    if ((sourceCounts[language] ?? 0) < rule.minimumSources) return true;
    return !legacy && (batchCoverage[language] ?? []).length < rule.minimumBatches;
  });
  const batchGaps = relevant.map((language) => ({
    language,
    inRule: inRule(language),
    requiredSources: rule.minimumSources,
    sources: sourceCounts[language] ?? 0,
    requiredBatches: legacy ? 0 : rule.minimumBatches,
    batches: (batchCoverage[language] ?? []).length,
    batchIds: batchCoverage[language] ?? [],
    unprovenSources: (unprovenBy[language] ?? []).slice().sort(order),
  })).filter((gap) => !gap.inRule || gap.sources < gap.requiredSources ||
    gap.batches < gap.requiredBatches);
  return {
    coverage, sourceCoverage: sourceCounts, batchCoverage, batchGaps,
    missingLanguages, legacy,
  };
}

export function scan(state, target, options = {}) {
  const policy = collectionOf(state, target.collection);
  const releases = target.items.map((id) => nodeOf(state, id));
  requireFact(releases.every((node) => node.collection === policy.id), 'item_scope', '包内资料跨资料集');
  const rule = options.rule ?? ruleFor(state, target, options.at ?? state.at);
  const graph = closure(state, target.items);
  const held = graph.filter((node) => own(state.holds, node.id) && !state.holds[node.id].recovered);
  const requirements = new Map();
  for (const entry of releases) {
    for (const source of entry.sources) {
      const derive = entry.id !== source;
      requirements.set(source, derive || requirements.get(source) === true);
    }
  }
  const sources = [...requirements.keys()].sort(order);
  const languages = checkLanguages(state, target, rule, sources);
  const missing = [];
  const authorizations = [];
  for (const source of sources) {
    for (const recipient of target.recipients) {
      const scope = { source, recipient, derivative: requirements.get(source), purpose: target.purpose,
        from: target.starts, until: target.ends };
      const grant = chooseGrant(state, scope);
      if (grant) authorizations.push({ source, recipient, derivative: scope.derivative, grant: grant.id });
      else missing.push({ source, recipient, derivative: scope.derivative });
    }
  }
  return {
    authorizations, missing,
    ...languages,
    gaps: {
      permission: missing.map(({ source, recipient }) => ({ kind: 'permission', source, recipient })),
      provenance: languages.batchGaps.map(({ language, ...gap }) => ({ kind: 'provenance', language, ...gap })),
    },
    rule: ruleSummary(rule),
    held: held.map((node) => node.id),
    graph: graph.map((node) => node.id), sources,
    ok: !held.length && !languages.missingLanguages.length && !missing.length,
  };
}

export function recheck(state, release) {
  const invalid = [];
  const held = release.pinned.graph.filter((key) => own(state.holds, key) && !state.holds[key].recovered);
  for (const link of release.pinned.authorizations) {
    const grant = grantOf(state, link.grant);
    if (!fits(grant, { ...link, purpose: release.purpose, from: release.starts, until: release.ends })) {
      invalid.push({ grant: grant.id, recipient: link.recipient, source: link.source });
    }
  }
  return { ok: !invalid.length && !held.length, invalid, held };
}

export function timeWindow(raw, now) {
  const starts = clock(raw.starts);
  const ends = clock(raw.ends);
  requireFact(starts >= now && starts <= now + 14 * day && starts < ends && ends <= starts + 30 * day,
    'release_window', '发布开始须在两周内，发布期最长30日');
  return { starts, ends };
}

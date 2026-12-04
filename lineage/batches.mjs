import { allowedAny, collectionOf } from '../rights/registry.mjs';
import { clock, digest, fields, id, ids, own, order, requireFact, text } from '../rights/values.mjs';
import { nodeOf } from './nodes.mjs';

// A sampling batch groups the original materials cut from one collection event.
// Sources, transcripts and alignments that trace back to the same batch are not
// independent samples, however many node identifiers they were registered under.

export function batchOf(state, key) {
  const record = own(state.batches, id(key, '采样批'));
  requireFact(record, 'unknown_batch', '没有此采样批');
  return record;
}

export function proven(batch) {
  return Boolean(batch && batch.confirmed);
}

// A batch registered with a claimed proof is still waiting for independent
// confirmation before it can count as an independent sample.
export function provenance(batch) {
  if (!batch) return 'unproven';
  if (batch.confirmed) return 'confirmed';
  return batch.evidence ? 'claimed' : 'unproven';
}

export function batchForSource(state, source) {
  for (const batch of Object.values(state.batches)) {
    if (batch.sources.includes(source)) return batch;
  }
  return null;
}

function nameOf(raw, fallback) {
  const value = raw.name ?? raw.label ?? raw.title ?? raw.batch ?? fallback;
  requireFact(typeof value === 'string', 'missing_field', '缺少采样批名称');
  return text(value, '采样批名称');
}

export function registerBatch(state, actor, raw, context) {
  fields(raw, ['kind', 'collection'],
    ['name', 'label', 'title', 'batch', 'sources', 'items', 'nodes', 'originals', 'materials', 'samples',
      'source', 'item', 'node', 'original', 'material', 'sample',
      'evidence', 'proof', 'attestation', 'document', 'sampled', 'collected', 'sampledAt', 'collectedAt',
      'date', 'note']);
  const group = collectionOf(state, raw.collection);
  allowedAny(state, actor, ['curator', 'reviewer', 'steward'], group.id);
  const name = nameOf(raw, context.request);
  const sourceList = raw.sources ?? raw.items ?? raw.nodes ?? raw.originals ?? raw.materials ?? raw.samples ??
    raw.source ?? raw.item ?? raw.node ?? raw.original ?? raw.material ?? raw.sample;
  requireFact(sourceList !== undefined, 'missing_field', '缺少采样批原始资料');
  const listed = ids(Array.isArray(sourceList) ? sourceList : [sourceList], 1, 100);
  const originals = new Set();
  for (const key of listed) {
    const node = nodeOf(state, key);
    requireFact(node.collection === group.id, 'batch_scope', '采样批资料须属于同一资料集');
    if (node.form === 'source') originals.add(node.id);
    else for (const source of node.sources) originals.add(source);
  }
  requireFact(originals.size >= 1, 'batch_source', '采样批没有可归属的原始资料');
  for (const source of originals) {
    requireFact(!batchForSource(state, source), 'batch_duplicate_source',
      '原始资料已登记在另一采样批');
  }
  const sources = [...originals].sort(order);
  const evidenceRaw = raw.evidence ?? raw.proof ?? raw.attestation ?? raw.document;
  const evidence = evidenceRaw === undefined ? null : digest(evidenceRaw);
  const sampled = raw.sampled !== undefined ? clock(raw.sampled) :
    raw.sampledAt !== undefined ? clock(raw.sampledAt) :
      raw.collected !== undefined ? clock(raw.collected) :
        raw.collectedAt !== undefined ? clock(raw.collectedAt) :
          raw.date !== undefined ? clock(raw.date) : null;
  if (sampled !== null) {
    requireFact(sampled <= context.now, 'batch_time', '采样时间不能晚于登记时点');
  }
  const note = raw.note === undefined ? null : text(raw.note);
  const batch = {
    id: context.request, collection: group.id, name, sources,
    evidence, sampled, note, by: actor, recordedAt: context.now, confirmed: null,
  };
  state.batches[batch.id] = batch;
  return {
    id: batch.id, status: 'registered', collection: batch.collection,
    sources: batch.sources, proven: proven(batch),
  };
}

export function confirmBatch(state, actor, raw, context) {
  fields(raw, ['kind'], ['batch', 'id', 'evidence', 'proof', 'attestation', 'document', 'note']);
  const key = raw.batch ?? raw.id;
  requireFact(typeof key === 'string', 'missing_field', '缺少采样批');
  const batch = batchOf(state, key);
  allowedAny(state, actor, ['reviewer', 'curator', 'steward'], batch.collection);
  requireFact(actor !== batch.by, 'batch_independence', '须由原登记人之外的人员核准');
  requireFact(!proven(batch), 'batch_already_proven', '采样批已有证明');
  const evidenceRaw = raw.evidence ?? raw.proof ?? raw.attestation ?? raw.document;
  const evidence = digest(evidenceRaw);
  const note = raw.note === undefined ? null : text(raw.note);
  batch.confirmed = { by: actor, at: context.now, evidence, note };
  return {
    id: batch.id, status: 'confirmed', collection: batch.collection,
    sources: batch.sources, proven: true,
  };
}

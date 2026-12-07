import { normalizeProjectKey } from './project-registration.js';

// REQ-INT-009 / REQ-INT-011: identity-only diagnostics, never registration or replay.
export function uuidValue(value) {
  if (!/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) return null;
  return value.toLowerCase().replace(/-/g, '');
}

function validText(value, allowEmpty = false) {
  return typeof value === 'string' && (allowEmpty || value.trim().length > 0)
    && value.length <= 200 && !/[\r\n\0]/.test(value);
}

export function diagnoseProjectRegistry({ notionProjects, miProjects } = {}) {
  if (!Array.isArray(notionProjects) || !Array.isArray(miProjects)
    || notionProjects.some(p => !p || !validText(p.sourceId) || !validText(p.projectKey, true))
    || miProjects.some(p => !p || !Number.isSafeInteger(p.id) || p.id < 1
      || !validText(p.projectKey) || !['active', 'archived'].includes(p.status))
    || new Set(miProjects.map(p => p.id)).size !== miProjects.length) {
    throw new Error('Invalid project identity projection.');
  }
  const sourceIdentity = p => uuidValue(p.sourceId) || p.sourceId;
  const localIdentity = p => uuidValue(p.projectKey) || p.projectKey;
  const sourceCounts = new Map();
  const businessKeyCounts = new Map();
  const localKeyCounts = new Map();
  for (const p of miProjects) {
    const key = localIdentity(p);
    localKeyCounts.set(key, (localKeyCounts.get(key) || 0) + 1);
  }
  for (const p of notionProjects) {
    const key = sourceIdentity(p);
    sourceCounts.set(key, (sourceCounts.get(key) || 0) + 1);
    if (p.projectKey.trim() !== '') {
      businessKeyCounts.set(p.projectKey, (businessKeyCounts.get(p.projectKey) || 0) + 1);
    }
  }
  // The local key may be a Notion page UUID or an exact business project key.
  // Name, alias, fuzzy matching, status filtering and inferred identities are forbidden.
  const candidates = notionProjects.map(n => miProjects.filter(m =>
    (uuidValue(n.sourceId) !== null && uuidValue(n.sourceId) === uuidValue(m.projectKey))
    || (n.projectKey.trim() !== '' && n.projectKey === m.projectKey)));
  const references = new Map();
  for (const matches of candidates) {
    for (const m of matches) references.set(m.id, (references.get(m.id) || 0) + 1);
  }
  const projects = notionProjects.map((n, i) => {
    const matches = candidates[i];
    const ambiguous = sourceCounts.get(sourceIdentity(n)) > 1
      || businessKeyCounts.get(n.projectKey) > 1 || matches.length > 1
      || matches.some(m => localKeyCounts.get(localIdentity(m)) > 1)
      || matches.some(m => references.get(m.id) > 1);
    return {
      sourceId: n.sourceId, projectKey: n.projectKey,
      status: ambiguous ? 'ambiguous' : matches.length === 0 ? 'missing_in_mi' : 'matched',
      miProjects: matches.map(m => ({ id: m.id, projectKey: m.projectKey, status: m.status })),
    };
  });
  const unmatchedMiProjects = miProjects.filter(m => !references.has(m.id))
    .map(m => ({ id: m.id, projectKey: m.projectKey, status: m.status }));
  const ambiguousMiProjects = miProjects.filter(m => localKeyCounts.get(localIdentity(m)) > 1)
    .map(m => ({ id: m.id, projectKey: m.projectKey, status: m.status }));
  return {
    readOnly: true,
    counts: {
      notion: notionProjects.length, mi: miProjects.length,
      matched: projects.filter(p => p.status === 'matched').length,
      missingInMi: projects.filter(p => p.status === 'missing_in_mi').length,
      ambiguous: projects.filter(p => p.status === 'ambiguous').length + ambiguousMiProjects.length,
      matchedArchived: projects.filter(p => p.status === 'matched' && p.miProjects[0].status === 'archived').length,
      unmatchedMi: unmatchedMiProjects.length,
    },
    projects, unmatchedMiProjects, ambiguousMiProjects,
    semantics: 'Only explicit identity projections; exact business key or UUID value. Ambiguous counts affected Notion rows plus duplicate-key MI rows, whether referenced or unmatched. Unmatched MI includes ambiguous rows with no reference. Missing is relative to supplied scope, not proof of operational absence. No registration, sync or classification.',
  };
}

// Notion business keys are mapped to MI's canonical key format. A previously
// recorded page binding remains authoritative when the business key changes.
export function planNotionProjectSync(notionProjects, miProjects, bindings) {
  if (!Array.isArray(notionProjects) || notionProjects.some((p) => !p
    || typeof p.sourceId !== 'string' || !uuidValue(p.sourceId)
    || !validText(p.projectKey, true) || !validText(p.name))) {
    throw new Error('Invalid Notion project snapshot.');
  }
  const incoming = notionProjects.map((p) => ({
    ...p, sourceId: uuidValue(p.sourceId), projectKey: normalizeProjectKey(p.projectKey),
  }));
  if (incoming.some((p, i) => notionProjects[i].projectKey.trim() && !p.projectKey)) {
    throw new Error('Invalid Notion project key.');
  }
  const pageIds = new Set(incoming.map(({ sourceId }) => sourceId));
  const keyIdentity = (key) => uuidValue(key) ?? key;
  const incomingKeyIds = incoming.map(({ projectKey }) => keyIdentity(projectKey)).filter(Boolean);
  if (new Set(incomingKeyIds).size !== incomingKeyIds.length || incoming.some(({ sourceId, projectKey }) => {
    const keyId = uuidValue(projectKey);
    return keyId !== sourceId && pageIds.has(keyId);
  })) throw new Error('Ambiguous Notion project identity.');
  const diagnosis = diagnoseProjectRegistry({ notionProjects: incoming, miProjects });
  if (diagnosis.counts.ambiguous) throw new Error('Ambiguous Notion project identity.');
  const claimed = new Set();
  const plans = diagnosis.projects.map((row, i) => {
    const { sourceId, projectKey } = row;
    const matchedId = row.miProjects[0]?.id;
    const boundId = bindings[sourceId];
    const existing = miProjects.find((p) => p.id === (boundId ?? matchedId));
    if ((boundId != null && (!existing || (matchedId != null && matchedId !== boundId)))
      || (existing && (claimed.has(existing.id)
        || Object.entries(bindings).some(([page, id]) => page !== sourceId && id === existing.id)))) {
      throw new Error('Conflicting Notion page binding.');
    }
    if (existing) claimed.add(existing.id);
    if (!projectKey || existing?.status === 'archived') {
      return { action: 'skip', sourceId, existing };
    }
    if (!existing) return { action: 'create', sourceId, projectKey, name: incoming[i].name };
    if (existing.projectKey === projectKey) return { action: 'bind', sourceId, existing };
    if (existing.createdBy !== 'import') throw new Error('Notion sync cannot replace a user-owned project key.');
    return { action: 'update_key', sourceId, projectKey, existing };
  });
  const projectedKeys = new Map(miProjects.map((p) => [p.id, keyIdentity(p.projectKey)]));
  for (const plan of plans) {
    if (plan.action === 'update_key') projectedKeys.set(plan.existing.id, keyIdentity(plan.projectKey));
  }
  const finalKeyIds = [
    ...projectedKeys.values(),
    ...plans.filter((p) => p.action === 'create').map((p) => keyIdentity(p.projectKey)),
  ];
  if (new Set(finalKeyIds).size !== finalKeyIds.length) {
    throw new Error('Ambiguous Notion project identity.');
  }
  return plans;
}

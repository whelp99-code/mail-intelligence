export const AI_PROJECT_SOURCE = 'ai-project';
export const AI_PROJECT_CONFIRM_CONFIDENCE = 0.85;

export function isAiProjectDecision(classification) {
  return classification?.projectCandidate?.source === AI_PROJECT_SOURCE;
}

/** Projects offered to the model, closed ones included: old mail still belongs to finished work. */
export function projectCatalog(projects = []) {
  return projects.map((project) => ({
    id: String(project.id),
    name: project.name,
    aliases: project.aliases || [],
    ...(project.parties ? { parties: project.parties } : {}),
    ...(project.period ? { period: project.period } : {}),
    status: project.status === 'archived' ? 'closed' : 'active',
  }));
}

/**
 * Turn one model row into a project observation. An unlisted id is never repaired into a guess:
 * it becomes "unsure" so a person can decide.
 */
export function parseAiProject(row = {}, projects = [], locate = () => null) {
  const choice = String(row.project ?? '').trim();
  const confidence = Number(row.projectConfidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
  const evidence = locate(row.projectEvidence);
  if (choice === 'none') return { kind: 'none', confidence, evidence };
  if (choice === 'new') {
    const name = String(row.newProjectName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return name ? { kind: 'new', name, confidence, evidence } : { kind: 'unsure', confidence, evidence };
  }
  const project = projects.find((item) => String(item.id) === choice);
  if (project) return { kind: 'existing', projectId: Number(project.id), confidence, evidence };
  return { kind: 'unsure', confidence, evidence };
}

/**
 * Project fields for a classification. The caller applies corrections and learned policies afterwards,
 * so a person's decision always wins over this one.
 */
export function aiProjectResolution(rules = {}, observation = null, projects = []) {
  if (!observation || rules.projectCandidate?.yearConflict) return null;
  const { kind, confidence, evidence } = observation;
  const literal = rules.projectResolution === 'confirmed' ? rules.primaryProjectId : null;
  const candidate = { source: AI_PROJECT_SOURCE, choice: kind, confidence };
  const certain = confidence >= AI_PROJECT_CONFIRM_CONFIDENCE;
  const result = (projectResolution, primaryProjectId, projectCandidate) => ({
    primaryProjectId, projectResolution, projectCandidate, evidence: evidence || null, confidence,
  });
  if (kind === 'existing') {
    const project = projects.find((item) => Number(item.id) === observation.projectId);
    if (!project) return null;
    const named = { ...candidate, projectId: project.id, projectKey: project.projectKey || '', name: project.name };
    // A renewal mail shares its name with last year's finished deal. Its own year says it is not that one.
    if (observation.closedOtherYear?.includes(project.id)) return result('review_required', null, { ...named, yearConflict: true });
    // The mail already names this project; a weaker answer must not undo that.
    if (literal === project.id) return null;
    const others = literal ? [literal] : [...(rules.projectCandidate?.matches || []).map((item) => item.projectId), ...(observation.closedNames || [])];
    // The mail names one project outright and the model reads another: neither is safe to file automatically.
    if (others.length && !others.includes(project.id)) return result('review_required', null, { ...named, conflictsWith: others[0] });
    return certain && evidence ? result('confirmed', project.id, named) : result('candidate', null, named);
  }
  // A literal project name in the current text outranks "none", "new" and "unsure".
  if (literal) return null;
  if (kind === 'new') return result('candidate', null, { ...candidate, label: observation.name });
  if (kind === 'none') return certain && evidence && !observation.closedNames?.length && !observation.closedOtherYear?.length ? result('unassigned', null, candidate) : null;
  return result('review_required', null, candidate);
}

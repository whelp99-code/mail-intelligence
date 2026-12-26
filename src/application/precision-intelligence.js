import {
  applyLearnedPolicy,
  bestLearningPolicy,
  feedbackStatusForOverrides,
  policyFromCorrection,
  policyMatches,
  subjectTokens,
  MAX_GENERALIZED_MESSAGES,
} from '../domain/correction-generalization.js';
import {
  labelLlmFailure,
  mergeLlmClassification,
  withClosedYears,
} from '../domain/precision-llm.js';
import { isAiProjectDecision } from '../domain/precision-llm-project.js';
import { normalizeProjectKey, normalizeProjectName } from '../domain/project-registration.js';
import {
  applyPrecisionCorrection,
  classificationFingerprint,
  classifyMessage,
  normalizePrecisionCorrection,
  reconcileStoredAiProjectDecision,
  refreshProjectResolution,
  precisionSummary as summarizeClassifications,
} from '../domain/precision-classifier.js';
import {
  explainIntelligentMatch,
  intelligentSmartViews,
  parseIntelligentQuery,
} from '../domain/intelligent-search.js';
import { evaluateSemanticSearchResults } from '../domain/search-semantic-ranker.js';

function mailboxKey(value = '') {
  return String(value || 'me').trim().toLowerCase() || 'me';
}

function llmCacheKey(message = {}, meta = {}) {
  return [
    String(message.id || ''),
    String(message.changeKey || message.receivedAt || ''),
    String(meta.provider || 'llm'),
    String(meta.model || ''),
    String(meta.promptVersion || 'precision-llm'),
  ].join('::');
}

function boundedLimit(value, fallback = 250, max = 1000) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

function validatedSearchDecision(decision, results) {
  const hasResults = Array.isArray(results) && results.length > 0;
  if (!decision
    || decision.answerable !== hasResults
    || decision.abstained !== !hasResults
    || !['direct_result', 'no_safe_result'].includes(decision.reason)
    || (hasResults && decision.reason !== 'direct_result')
    || (!hasResults && decision.reason !== 'no_safe_result')) {
    throw new Error('Invalid semantic search decision.');
  }
  return decision;
}

export class PrecisionIntelligenceService {
  constructor({ store, now = () => new Date() }) {
    if (!store) throw new Error('store is required.');
    this.store = store;
    this.now = now;
  }

  ensureMailbox(mailboxUser = '') {
    const key = mailboxKey(mailboxUser);
    return this.store.ensureMailbox({
      key,
      address: mailboxUser,
      graphUser: mailboxUser,
    });
  }

  listProjects(mailboxUser = '', options = {}) {
    const mailbox = this.ensureMailbox(mailboxUser);
    return this.store.listProjects(mailbox.id, options);
  }

  syncNotionProjectKeys(mailboxUser, notionProjects, options = {}) {
    if (typeof mailboxUser !== 'string' || !mailboxUser.trim()) {
      throw new Error('Notion project sync requires an explicit mailbox.');
    }
    const mailbox = this.store.getMailbox(mailboxKey(mailboxUser));
    if (!mailbox) throw new Error('Notion project sync requires an existing mailbox.');
    return this.store.syncNotionProjectKeys(mailbox.id, notionProjects, options);
  }

  createProject(mailboxUser = '', project = {}, { reclassify = true } = {}) {
    const mailbox = this.ensureMailbox(mailboxUser);
    const created = this.store.createProject(mailbox.id, project);
    const classification = reclassify
      ? this.classifyStored(mailboxUser, { force: true })
      : { processed: 0, changed: 0, reviewRequired: 0 };
    return { project: created, reclassification: classification };
  }

  /**
   * Mirror the CRM's projects. The CRM owns existence and status; names and aliases already registered here stay.
   * Customer, partner and period are kept only as context for the model.
   */
  syncWorkProjects(mailboxUser, items = []) {
    const mailbox = this.store.getMailbox(mailboxKey(mailboxUser));
    if (!mailbox) throw new Error('Project sync requires an existing mailbox.');
    const { changedTerms, ...result } = this.store.transaction(() => {
      const existing = this.store.listProjects(mailbox.id, { includeArchived: true });
      const keys = new Set(items.map((item) => normalizeProjectKey(item.projectKey)));
      // Which local project a CRM project was first matched to, so a later rename there does not create a second one.
      const bindingKey = `project.crm.v1.${mailbox.id}`;
      const bindings = this.store.getMetadata(bindingKey, {});
      const locate = (projects, item) => projects.find((project) => project.id === bindings[normalizeProjectKey(item.projectKey)])
        || projects.find((project) => project.projectKey === normalizeProjectKey(item.projectKey))
        || projects.find((project) => !keys.has(project.projectKey) && project.normalizedName === normalizeProjectName(item.name));
      const find = (item) => locate(existing, item);
      // Several CRM rows can stand for one local project, which stays open while any of them is.
      const open = new Set(items.filter((item) => item.status === 'active').map((item) => find(item)?.id));
      const handled = new Set();
      const rows = items.flatMap((item) => {
        const project = find(item);
        if (!project) return [{ projectKey: item.projectKey, name: item.name, aliases: [], status: item.status, createdBy: 'import' }];
        const status = open.has(project.id) ? 'active' : 'archived';
        if (project.createdBy !== 'import' || project.status === status || handled.has(project.id)) return [];
        handled.add(project.id);
        return [{ projectKey: project.projectKey, name: project.name, aliases: project.aliases, status, createdBy: 'import' }];
      });
      const created = rows.filter((row) => !find(row)).length;
      this.store.importProjects(mailbox.id, rows);
      const registered = this.store.listProjects(mailbox.id, { includeArchived: true });
      const context = {};
      for (const item of items) {
        const project = locate(registered, item);
        if (!project) continue;
        context[project.id] = { parties: item.parties || '', period: item.period || '' };
        bindings[normalizeProjectKey(item.projectKey)] = project.id;
      }
      this.store.setMetadata(bindingKey, bindings);
      this.store.setMetadata(`project.context.v1.${mailbox.id}`, context);
      const changedTerms = this.applyLearnedTerms(mailbox.id, items.map((item) => ({ project: locate(registered, item), terms: item.learnedTerms })));
      return { received: items.length, created, statusChanged: rows.length - created, projects: registered.length, changedTerms };
    });
    // Mail already here is filed too, but only the mail that carries a changed number is read again.
    const affected = this.store.messageIdsContaining(mailbox.id, changedTerms);
    const refiled = affected.filter((id) => this.classifyOne(mailboxUser, id, { refreshProjects: true }).changed).length;
    return { ...result, termsChanged: changedTerms.length, refiled };
  }

  /**
   * Contract and order numbers learned from settled mail work as aliases, so the rules file such mail without a model.
   * Each sync replaces the learned set; names and aliases a person registered are never touched.
   * Returns the numbers that were added or withdrawn.
   */
  applyLearnedTerms(mailboxId, entries) {
    const metadataKey = `project.learned.v1.${mailboxId}`;
    const learned = this.store.getMetadata(metadataKey, {});
    const projects = this.store.listProjects(mailboxId, { includeArchived: true });
    const own = (project) => project.aliases.filter((alias) => !(learned[project.id] || []).includes(alias));
    // Two CRM rows may point at one local project; its numbers are then taken together.
    const byProject = Map.groupBy(entries.filter(({ project, terms }) => project?.createdBy === 'import' && Array.isArray(terms)), ({ project }) => project.id);
    const targets = [...byProject.values()].map((group) => ({ project: group[0].project, terms: group.flatMap(({ terms }) => terms) }));
    // Only the projects replaced in this sync give up their learned terms; every other project keeps its own.
    const replaced = new Set(targets.map(({ project }) => project.id));
    const taken = new Set(projects.flatMap((project) => [project.name, ...(replaced.has(project.id) ? own(project) : project.aliases)]
      .map(normalizeProjectName)));
    const claims = new Map();
    for (const term of targets.flatMap(({ terms }) => [...new Set(terms.map(normalizeProjectName))])) claims.set(term, (claims.get(term) || 0) + 1);
    const rows = [];
    const changed = new Set();
    for (const { project, terms } of targets) {
      const kept = own(project);
      const before = learned[project.id] || [];
      // A number two projects claim, or one already registered elsewhere, identifies neither.
      const next = [...new Set(terms)].filter((term) => claims.get(normalizeProjectName(term)) === 1 && !taken.has(normalizeProjectName(term)))
        .sort().slice(0, Math.max(0, 30 - kept.length));
      if (JSON.stringify(next) === JSON.stringify(before)) continue;
      for (const term of [...next.filter((item) => !before.includes(item)), ...before.filter((item) => !next.includes(item))]) changed.add(term);
      learned[project.id] = next;
      rows.push({ projectKey: project.projectKey, name: project.name, aliases: [...kept, ...next], status: project.status, createdBy: 'import' });
    }
    this.store.importProjects(mailboxId, rows);
    this.store.setMetadata(metadataKey, learned);
    return [...changed];
  }

  classifyOne(mailboxUser = '', messageOrId, options = {}) {
    const mailbox = this.ensureMailbox(mailboxUser);
    const message = typeof messageOrId === 'string'
      ? this.store.getMessage(mailbox.id, messageOrId)
      : messageOrId;
    if (!message?.id) throw new Error('Precision classification requires a stored message.');
    const evaluated = this.evaluateOne(mailbox, message, options);
    const saved = this.store.savePrecisionClassification(mailbox.id, message.id, evaluated.classification);
    return { automatic: evaluated.automatic, correction: evaluated.correction, classification: saved,
      changed: !evaluated.previous || evaluated.previous.fingerprint !== saved.fingerprint };
  }

  /** Explicitly reconcile one existing AI-backed row; never create a mailbox or analyze mail. */
  reconcileStoredAiProject(mailboxUser, messageId, { propagate = false, serialPeerIds = [] } = {}) {
    if (typeof mailboxUser !== 'string' || !mailboxUser.trim()
      || typeof messageId !== 'string' || !messageId.trim()) {
      throw new Error('Project reconciliation requires an explicit mailbox and message ID.');
    }
    const mailbox = this.store.getMailbox(mailboxKey(mailboxUser));
    if (!mailbox) throw new Error('Project reconciliation requires an existing mailbox.');
    return this.store.transaction(() => {
      const message = this.store.getMessage(mailbox.id, messageId);
      if (!message || message.deletedAt) throw new Error('Project reconciliation requires an active stored message.');
      const previous = this.store.getPrecisionClassification(mailbox.id, messageId);
      if (!previous) throw new Error('Project reconciliation requires an AI-backed classification.');
      if (typeof propagate !== 'boolean' || !Array.isArray(serialPeerIds) || serialPeerIds.length > 500
        || serialPeerIds.some((id) => typeof id !== 'string' || !id.trim())
        || (!propagate && serialPeerIds.length)) throw new Error('Invalid project propagation scope.');
      const correction = this.store.getPrecisionCorrection(mailbox.id, messageId);
      const thread = propagate && message.conversationId
        ? this.store.getThreadMessages(mailbox.id, messageId, { limit: 500 }) : [];
      // A capped thread could omit a contradictory message.
      const peerIds = propagate && thread.length < 500
        ? new Set([...thread.map(({ id }) => id), ...serialPeerIds]) : new Set();
      peerIds.delete(messageId);
      const peers = [...peerIds].map((id) => ({
        message: this.store.getMessage(mailbox.id, id),
        classification: this.store.getPrecisionClassification(mailbox.id, id),
      }));
      const next = this.keepClosedFiling(mailbox.id, previous, reconcileStoredAiProjectDecision({
        message,
        classification: previous,
        projects: this.store.listProjects(mailbox.id),
        correction,
        peers,
      }), correction);
      // Keep learned edits as well as explicit corrections on contextual replay.
      if (next === previous || (propagate && !correction && this.matchingPolicy(mailbox.id, message))) {
        return { classification: previous, changed: false };
      }
      return { classification: this.store.savePrecisionClassification(mailbox.id, messageId, next), changed: true };
    });
  }

  evaluateOne(mailbox, message, options = {}) {
    const projects = this.store.listProjects(mailbox.id);
    const mailboxAddresses = this.store.getMailboxSenderAliases(mailbox.id);
    const previous = this.store.getPrecisionClassification(mailbox.id, message.id);
    const priorObservation = ['hybrid', 'user-corrected'].includes(previous?.source) && previous.provider !== 'rules'
      && options.replaceAi !== true
      ? this.store.getAcceptedPrecisionObservation(mailbox.id, message, previous)
      : null;
    const keepAi = previous?.source === 'ai'
      && previous.provider
      && previous.provider !== 'rules'
      && options.replaceAi !== true;
    let automatic = keepAi
      ? previous
      : classifyMessage(message, {
        projects,
        mailboxAddress: mailbox.address || mailbox.mailbox_key,
        mailboxAddresses,
        now: options.now || this.now(),
        source: options.source || 'rules',
        provider: options.provider || 'rules',
        model: options.model || '',
        promptVersion: options.promptVersion,
      });
    if (priorObservation) {
      const known = this.store.listProjects(mailbox.id, { includeArchived: true });
      automatic = mergeLlmClassification(automatic, withClosedYears(priorObservation, message, known), previous, { projects: known });
    }
    if (keepAi && options.refreshProjects === true && !isAiProjectDecision(previous)) {
      const rules = classifyMessage(message, { projects, mailboxAddress: mailbox.address || mailbox.mailbox_key,
        mailboxAddresses, now: options.now || this.now() });
      automatic = refreshProjectResolution(previous, rules);
    }
    const correction = this.store.getPrecisionCorrection(mailbox.id, message.id);
    const learnedPolicy = correction ? null : this.matchingPolicy(mailbox.id, message);
    const finalClassification = correction
      ? applyPrecisionCorrection(automatic, correction)
      : learnedPolicy
        ? applyLearnedPolicy(automatic, learnedPolicy)
        : automatic;
    return {
      classification: this.keepClosedFiling(mailbox.id, previous, finalClassification, correction),
      automatic,
      correction,
      previous,
    };
  }

  classifyMessages(mailboxUser = '', messages = [], options = {}) {
    let changed = 0;
    let reviewRequired = 0;
    const results = [];
    for (const message of messages) {
      const result = this.classifyOne(mailboxUser, message, options);
      results.push(result.classification);
      if (result.changed) changed += 1;
      if (result.classification.reviewStatus === 'review_required') reviewRequired += 1;
    }
    return {
      processed: results.length,
      changed,
      reviewRequired,
      classifications: results,
    };
  }

  classifyStored(mailboxUser = '', {
    force = false,
    batchSize = 250,
    maxMessages = 50_000,
  } = {}) {
    const mailbox = this.ensureMailbox(mailboxUser);
    const safeBatch = boundedLimit(batchSize, 250, 1000);
    const safeMax = boundedLimit(maxMessages, 50_000, 100_000);
    let processed = 0;
    let changed = 0;
    let reviewRequired = 0;
    let offset = 0;

    while (processed < safeMax) {
      const remaining = Math.min(safeBatch, safeMax - processed);
      const messages = force
        ? this.store.getMessagePage(mailbox.id, { limit: remaining, offset })
        : this.store.getMessagesNeedingPrecision(mailbox.id, { limit: remaining });
      if (!messages.length) break;
      const batch = this.classifyMessages(mailboxUser, messages);
      processed += batch.processed;
      changed += batch.changed;
      reviewRequired += batch.reviewRequired;
      if (force) offset += messages.length;
      if (messages.length < remaining) break;
    }

    const walCheckpoint = typeof this.store.checkpointWal === 'function'
      ? this.store.checkpointWal('TRUNCATE')
      : null;

    return {
      processed,
      changed,
      reviewRequired,
      truncated: processed >= safeMax,
      walCheckpoint,
    };
  }

  getClassification(mailboxUser = '', messageId) {
    const mailbox = this.ensureMailbox(mailboxUser);
    const current = this.store.getPrecisionClassification(mailbox.id, messageId);
    if (current) {
      return {
        classification: current,
        correction: this.store.getPrecisionCorrection(mailbox.id, messageId),
        events: this.store.getPrecisionEvents(mailbox.id, messageId),
      };
    }
    const result = this.classifyOne(mailboxUser, messageId);
    return {
      classification: result.classification,
      correction: result.correction,
      events: this.store.getPrecisionEvents(mailbox.id, messageId),
    };
  }

  correct(mailboxUser = '', messageId, input = {}) {
    const mailbox = this.ensureMailbox(mailboxUser);
    const correction = normalizePrecisionCorrection(input);
    if (correction.overrides.primaryProjectId != null) {
      const project = this.store.getProject(mailbox.id, correction.overrides.primaryProjectId);
      // A person may confirm the closed project the mail is already filed under, but not move new mail into one.
      const filed = this.store.getPrecisionClassification(mailbox.id, messageId)?.primaryProjectId;
      if (!project || (project.status !== 'active' && project.id !== filed)) {
        throw new Error('Precision correction project must reference an active project in the same mailbox.');
      }
      correction.overrides.projectResolution = 'confirmed';
      correction.overrides.projectCandidate = {
        projectId: project.id,
        projectKey: project.projectKey,
        name: project.name,
        source: 'user-correction',
        confidence: 1,
      };
    }
    return this.store.transaction(() => {
      const savedCorrection = this.store.savePrecisionCorrection(mailbox.id, messageId, correction);
      const message = this.store.getMessage(mailbox.id, messageId);
      const feedback = this.recordCorrectionFeedback(mailbox.id, message, savedCorrection);
      const policyInput = message ? policyFromCorrection(message, savedCorrection) : null;
      const previousPolicy = policyInput && this.store.listLearningPolicies(mailbox.id)
        .find((item) => item.policyKey === policyInput.policyKey);
      // A correction never narrows sender scope. Only saveLearningPolicy with a new scope does.
      const policyForSave = previousPolicy?.scope === 'sender'
        ? { ...policyInput, scope: 'sender', subjectTokens: [], subjectTemplate: '' }
        : policyInput;
      const policy = policyForSave ? this.store.saveLearningPolicy(mailbox.id, policyForSave) : null;
      const generalized = policy && message
        ? this.applyPolicyToSimilar(mailboxUser, mailbox.id, message, policy, previousPolicy)
        : { applied: [], skippedExplicit: [], truncated: false };
      const result = this.classifyOne(mailboxUser, messageId);
      return {
        correction: savedCorrection,
        classification: result.classification,
        events: this.store.getPrecisionEvents(mailbox.id, messageId),
        feedback,
        learningPolicy: policy,
        generalized,
      };
    });
  }

  /** Closing a project never unfiles the mail already in it; only a person or another project moves it. */
  keepClosedFiling(mailboxId, previous, next, correction) {
    const moved = ['primaryProjectId', 'projectResolution'].some((field) => Object.hasOwn(correction?.overrides || {}, field));
    if (moved || next.primaryProjectId != null || previous?.primaryProjectId == null
      || this.store.getProject(mailboxId, previous.primaryProjectId)?.status !== 'archived') return next;
    const kept = {
      ...next,
      primaryProjectId: previous.primaryProjectId,
      projectResolution: previous.projectResolution,
      projectCandidate: previous.projectCandidate,
      evidence: { ...next.evidence, project: previous.evidence?.project ?? null },
      confidence: { ...next.confidence, project: previous.confidence?.project ?? 0 },
    };
    return { ...kept, fingerprint: classificationFingerprint(kept) };
  }

  matchingPolicy(mailboxId, message) {
    const policy = bestLearningPolicy(message, this.store.listLearningPolicies(mailboxId));
    const projectId = policy?.overrides?.primaryProjectId;
    // A rule stops filing new mail once its project is closed.
    return projectId != null && this.store.getProject(mailboxId, projectId)?.status !== 'active' ? null : policy;
  }

  recordCorrectionFeedback(mailboxId, message, correction) {
    if (!message?.id) return null;
    const userStatus = feedbackStatusForOverrides(correction?.overrides || {});
    if (!userStatus) return null;
    return this.store.saveFeedback(mailboxId, message.id, {
      userStatus,
      reasonCode: correction.reasonCode || userStatus,
      reasonLabel: correction.note || correction.reasonCode || userStatus,
      note: correction.note || '',
      sender: message.from || '',
      subject: message.subject || '',
      subjectTokens: subjectTokens(message.subject),
      savedAt: correction.savedAt,
    });
  }

  senderScopeCandidates(mailboxId, email, fromSender, lookup = {}) {
    const seen = new Set(fromSender.map((item) => item?.id).filter(Boolean));
    const addressed = [];
    for (const id of this.store.listMessageIdsByRecipientEmail(mailboxId, email, lookup)) {
      if (!id || seen.has(id)) continue;
      const stored = this.store.getMessage(mailboxId, id);
      if (!stored?.id) continue;
      seen.add(stored.id);
      addressed.push(stored);
    }
    return fromSender.concat(addressed);
  }

  applyPolicyToSimilar(mailboxUser, mailboxId, message, policy, previousPolicy) {
    const live = (item) => item && item.active !== 0 && item.active !== false;
    const senderWide = policy?.scope === 'sender' && live(policy);
    const previousWide = previousPolicy?.scope === 'sender' && live(previousPolicy);
    const email = policy?.senderEmail || previousPolicy?.senderEmail;
    const lookup = senderWide || previousWide ? { limit: null } : {};
    const fromSender = this.store.listMessagesBySender(mailboxId, email, lookup);
    const candidates = senderWide || previousWide
      ? this.senderScopeCandidates(mailboxId, email, fromSender, lookup)
      : fromSender;
    const applied = [];
    const skippedExplicit = [];
    let considered = 0;
    for (const candidate of candidates) {
      if (!candidate?.id || candidate.id === message.id) continue;
      if (!senderWide
        && !policyMatches(candidate, policy)
        && !(previousPolicy && policyMatches(candidate, previousPolicy))) continue;
      considered += 1;
      if (this.store.getPrecisionCorrection(mailboxId, candidate.id)) {
        skippedExplicit.push(candidate.id);
        continue;
      }
      if (!senderWide && !previousWide && applied.length >= MAX_GENERALIZED_MESSAGES) continue;
      this.classifyOne(mailboxUser, candidate);
      applied.push(candidate.id);
    }
    return {
      applied,
      skippedExplicit,
      truncated: considered > applied.length + skippedExplicit.length,
    };
  }

  /** What the model reads besides the mail itself. */
  llmContext(mailboxUser, messages = []) {
    const mailbox = this.ensureMailbox(mailboxUser);
    const context = this.store.getMetadata(`project.context.v1.${mailbox.id}`, {});
    return {
      projects: this.store.listProjects(mailbox.id, { includeArchived: true })
        .map((project) => ({ ...project, ...context[project.id] })),
      mailboxAddress: mailbox.address || mailboxUser,
      messages: messages.map((message) => ({
        ...message,
        attachmentNames: this.store.getAttachmentsForMessage(mailbox.id, message.id).map((item) => item.name),
        earlierInThread: this.store.getThreadMessages(mailbox.id, message.id, { limit: 500 })
          .filter((item) => item.id !== message.id && !item.deletedAt && item.receivedAt <= message.receivedAt)
          .slice(-4).reverse(),
        counterpartHistory: this.store.counterpartProjectHistory(mailbox.id, message),
      })),
    };
  }

  acceptLlmObservations(mailboxUser, observations = [], meta = {}) {
    const accepted = [];
    const skipped = [];
    const mailbox = this.ensureMailbox(mailboxUser);
    const projects = this.store.listProjects(mailbox.id, { includeArchived: true });
    for (const observation of observations) {
      const result = this.store.transaction(() => {
        const message = this.store.getMessage(mailbox.id, observation.messageId);
        if (!message || message.deletedAt) return { reason: 'missing-message' };
        if (this.store.getPrecisionCorrection(mailbox.id, message.id)) return { reason: 'explicit-correction' };
        const previous = this.store.getPrecisionClassification(mailbox.id, message.id);
        if (previous?.reviewStatus === 'confirmed') return { reason: 'confirmed-classification' };
        const metadata = {
          provider: observation.provider || meta.provider || 'unknown',
          model: observation.model || meta.model || '',
          promptVersion: observation.promptVersion || meta.promptVersion,
          analyzedAt: observation.analyzedAt || meta.analyzedAt || this.now().toISOString(),
        };
        const rules = this.rulesClassification(mailboxUser, message);
        const merged = mergeLlmClassification(rules, observation, metadata, { projects });
        const policy = this.matchingPolicy(mailbox.id, message);
        const finalClassification = policy ? applyLearnedPolicy(merged, policy) : merged;
        const saved = this.store.savePrecisionClassification(mailbox.id, message.id,
          this.keepClosedFiling(mailbox.id, previous, finalClassification));
        this.store.saveAnalysis(mailbox.id, message.id, llmCacheKey(message, metadata), {
          ...metadata,
          source: 'ai',
          status: observation.legacyStatus || 'active',
          confidence: observation.confidence,
          summary: [observation.rationale || observation.workState],
          evidenceItems: [observation.evidence?.exactText || ''],
          nextActions: [],
          aiRationale: observation.rationale || '',
        });
        this.store.saveObservation(mailbox.id, message.id, {
          ...metadata,
          observationType: 'precision-classification',
          value: { ...observation, messageRevision: message.changeKey || message.receivedAt || '' },
          evidence: [observation.evidence?.exactText || ''],
          source: 'ai',
          confidence: observation.confidence,
          reviewStatus: 'accepted',
          createdAt: metadata.analyzedAt,
        });
        return { saved };
      });
      if (result.saved) accepted.push(result.saved);
      else skipped.push({ messageId: observation.messageId, reason: result.reason });
    }
    return { accepted, skipped };
  }

  recordLlmFailures(mailboxUser, failures = [], meta = {}) {
    const recorded = [];
    for (const failure of failures) {
      const mailbox = this.ensureMailbox(mailboxUser);
      const message = this.store.getMessage(mailbox.id, failure.messageId);
      if (!message || message.deletedAt) continue;
      const metadata = {
        provider: failure.provider || meta.provider || '',
        model: failure.model || meta.model || '',
        promptVersion: failure.promptVersion || meta.promptVersion || '',
        analyzedAt: failure.analyzedAt || meta.analyzedAt,
      };
      const { saved, fallback } = this.store.transaction(() => {
        const previous = this.store.getPrecisionClassification(mailbox.id, message.id);
        // A failed repeat says nothing new, so an earlier answer about this mail stands.
        if (this.store.getPrecisionCorrection(mailbox.id, message.id) || previous?.reviewStatus === 'confirmed'
          || isAiProjectDecision(previous)) {
          return { saved: previous };
        }
        const rules = this.rulesClassification(mailboxUser, message);
        const fallback = labelLlmFailure(rules, failure);
        const policy = this.matchingPolicy(mailbox.id, message);
        const finalClassification = policy ? applyLearnedPolicy(fallback, policy) : fallback;
        return { saved: this.store.savePrecisionClassification(mailbox.id, message.id,
          this.keepClosedFiling(mailbox.id, previous, finalClassification)), fallback };
      });
      this.store.saveAnalysis(mailbox.id, message.id, `${llmCacheKey(message, metadata)}::failed`, {
        source: fallback ? 'rules-fallback' : 'ai',
        ...metadata,
        status: fallback?.legacyStatus || 'active',
        confidence: null,
        summary: [failure.message || failure.code || 'llm-failed'],
        evidenceItems: [],
        nextActions: [],
        aiRationale: '',
        errorCode: failure.code || 'LLM_FAILED',
        errorMessage: failure.message || '',
      });
      this.store.saveObservation(mailbox.id, message.id, {
        observationType: 'precision-classification',
        value: { code: failure.code || 'LLM_FAILED' },
        evidence: [],
        source: 'ai',
        ...metadata,
        reviewStatus: 'rejected',
        createdAt: metadata.analyzedAt,
      });
      recorded.push(saved);
    }
    return recorded;
  }

  rulesClassification(mailboxUser, message) {
    const mailbox = this.ensureMailbox(mailboxUser);
    return classifyMessage(message, {
      projects: this.store.listProjects(mailbox.id),
      mailboxAddress: mailbox.address || mailboxUser,
      mailboxAddresses: this.store.getMailboxSenderAliases(mailbox.id),
      now: this.now(),
      source: 'rules',
      provider: 'rules',
      model: '',
    });
  }

  summary(mailboxUser = '', { classifyPending = true } = {}) {
    const mailbox = this.ensureMailbox(mailboxUser);
    const classificationRun = classifyPending ? this.classifyStored(mailboxUser) : null;
    const classifications = Object.values(this.store.getPrecisionClassificationMap(mailbox.id));
    const storedSummary = this.store.precisionSummary(mailbox.id);
    const calculated = summarizeClassifications(classifications);
    return {
      ...storedSummary,
      calculated,
      projects: this.store.listProjects(mailbox.id).length,
      classificationRun,
    };
  }

  search(mailboxUser = '', query, { limit = 25, now = this.now() } = {}) {
    const mailbox = this.ensureMailbox(mailboxUser);
    this.classifyStored(mailboxUser);
    const parsedQuery = parseIntelligentQuery(query, { now });
    const callerLimit = boundedLimit(limit, 25, 100);
    const resultLimit = Math.min(callerLimit, boundedLimit(parsedQuery.limitHint, callerLimit, 100));
    const chronological = parsedQuery.sortOrder === 'date_desc';
    const searchOptions = {
      // Admit semantic evidence before latest-N truncation without exceeding the candidate cap.
      limit: chronological ? 100 : resultLimit,
    };
    const evaluationOptions = { preserveOrder: chronological };
    let evaluated = evaluateSemanticSearchResults(
      parsedQuery.originalQuery,
      this.store.intelligentSearch(mailbox.id, parsedQuery, searchOptions),
      evaluationOptions,
    );
    let results = evaluated.results.slice(0, resultLimit);
    let effectiveParsedQuery = parsedQuery;
    let fallbackApplied = false;
    if (results.length === 0 && parsedQuery.searchPlan?.fallbackPolicy?.allowed) {
      effectiveParsedQuery = {
        ...parsedQuery,
        searchMode: 'coverage',
      };
      evaluated = evaluateSemanticSearchResults(
        parsedQuery.originalQuery,
        this.store.intelligentSearch(mailbox.id, effectiveParsedQuery, searchOptions),
        evaluationOptions,
      );
      results = evaluated.results.slice(0, resultLimit);
      fallbackApplied = true;
    }
    const decision = validatedSearchDecision(evaluated.decision, results);
    return {
      parsedQuery,
      fallbackApplied,
      effectiveResidualOperator: effectiveParsedQuery.searchMode === 'coverage' ? 'COVERAGE' : effectiveParsedQuery.residualOperator,
      softTokenCount: parsedQuery.searchPlan?.softTokens?.length || 0,
      ...decision,
      results: results.map((result) => ({
        ...result,
        matchedBecause: explainIntelligentMatch(result, effectiveParsedQuery),
      })),
    };
  }

  smartViews(now = this.now()) {
    return intelligentSmartViews(now);
  }
}

export const precisionIntelligenceInternals = {
  boundedLimit,
  mailboxKey,
};

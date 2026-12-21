import {
  applyPrecisionCorrection,
  classificationFingerprint,
} from './precision-classifier.js';
import { deriveOperationalClassification } from './operational-classification.js';

export const CORRECTION_GENERALIZATION_VERSION = 'correction-generalization-v2';
export const LEARNING_MATCH_THRESHOLD = 4;
export const MAX_GENERALIZED_MESSAGES = 50;

const REPLY_PREFIX = /^(?:(?:re|fw|fwd|회신|전달)\s*:\s*)+/i;

function emailKey(value = '') {
  return String(value || '')
    .replace(/^.*</, '')
    .replace(/>.*$/, '')
    .trim()
    .toLowerCase();
}

const PARTICIPANT_TYPES = new Set(['to', 'cc', 'bcc']);

function recipientEmail(item) {
  if (typeof item === 'string') return emailKey(item);
  if (!item || typeof item !== 'object') return '';
  return emailKey(item.email || item.address || item.emailAddress?.address || '');
}

function messageRecipients(message = {}) {
  const emails = [];
  const take = (list, type) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const itemType = item && typeof item === 'object' ? item.type : type;
      if (itemType && !PARTICIPANT_TYPES.has(itemType)) continue;
      const email = recipientEmail(item);
      if (email && email !== 'unknown') emails.push(email);
    }
  };
  take(message.toRecipients, 'to');
  take(message.ccRecipients, 'cc');
  take(message.bccRecipients, 'bcc');
  take(message.to, 'to');
  take(message.cc, 'cc');
  take(message.bcc, 'bcc');
  take(message.recipients);
  return emails;
}

export function senderKey(message = {}) {
  return emailKey(message.from || message.senderEmail || message.sender || '');
}

export function subjectTokens(subject = '') {
  return String(subject || '')
    .replace(REPLY_PREFIX, '')
    .replace(/\[[^\]]+\]/g, ' ')
    .toLowerCase()
    .replace(/[()[\]{}<>,.;:!?'"`~@#$%^&*_+=|\\/]/g, ' ')
    .split(/\s+/)
    .map((token) => token.replace(/^\d+$/, ''))
    .filter((token) => token.length >= 2)
    .slice(0, 12);
}

export function templateKey(subject = '') {
  return [...new Set(subjectTokens(subject))].sort().join(' ');
}

export function policyKey(message = {}) {
  const sender = senderKey(message);
  const template = templateKey(message.subject);
  if (!sender || sender === 'unknown') return '';
  if (template) return `${sender}|${template}`;
  const conversationId = String(message.conversationId || '').trim();
  return conversationId ? `${sender}|thread:${conversationId}` : '';
}

export function learningScore(message = {}, policy = {}) {
  const policyEmail = String(policy.senderEmail || '').toLowerCase();
  if (policy.scope === 'sender') {
    if (!policyEmail) return 0;
    const sender = senderKey(message);
    if (sender && sender !== 'unknown' && sender === policyEmail) return 6;
    return messageRecipients(message).includes(policyEmail) ? 6 : 0;
  }
  const sender = senderKey(message);
  if (!sender || sender === 'unknown' || sender !== policyEmail) return 0;
  const conversationId = String(message.conversationId || '').trim();
  const tokens = new Set(subjectTokens(message.subject));
  const policyTokens = new Set(policy.subjectTokens || []);
  const overlap = [...policyTokens].filter((token) => tokens.has(token)).length;
  if (conversationId && conversationId === String(policy.conversationId || '').trim()) return 20 + overlap;
  if (overlap < 2
    || overlap * 2 <= Math.min(tokens.size, policyTokens.size)
    || overlap * 2 < Math.max(tokens.size, policyTokens.size)) return 0;
  return 2 + overlap;
}

export function policyMatches(message = {}, policy = {}) {
  if (!policy || policy.active === 0 || policy.active === false) return false;
  return learningScore(message, policy) >= LEARNING_MATCH_THRESHOLD;
}

export function bestLearningPolicy(message = {}, policies = []) {
  const ranked = policies
    .filter((policy) => policy && policy.active !== 0 && policy.active !== false)
    .map((policy) => ({ policy, score: learningScore(message, policy) }))
    .filter((item) => item.score >= LEARNING_MATCH_THRESHOLD)
    .sort((left, right) => right.score - left.score
      || String(right.policy.updatedAt || '').localeCompare(String(left.policy.updatedAt || '')));
  return ranked[0]?.policy || null;
}

export function feedbackStatusForOverrides(overrides = {}) {
  const workState = String(overrides.workState || '');
  const priority = String(overrides.priority || '');
  if (workState === 'completed') return 'done';
  if (workState === 'reference') return 'reference';
  if (workState === 'waiting') return 'waiting';
  if (workState === 'action_required' || workState === 'decision_required') {
    return priority === 'critical' || priority === 'high' ? 'urgent' : 'active';
  }
  return '';
}

export function policyFromCorrection(message = {}, correction = {}) {
  const key = policyKey(message);
  if (!key || !correction?.overrides || !Object.keys(correction.overrides).length) return null;
  return {
    policyKey: key,
    scope: 'subject',
    senderEmail: senderKey(message),
    conversationId: String(message.conversationId || '').trim(),
    subjectTemplate: templateKey(message.subject),
    subjectTokens: subjectTokens(message.subject),
    overrides: correction.overrides,
    reasonCode: correction.reasonCode || '',
    note: correction.note || '',
    sourceGraphId: String(message.id || ''),
    scope: 'subject',
    savedAt: correction.savedAt || new Date().toISOString(),
  };
}

export function applyLearnedPolicy(classification = {}, policy = {}) {
  if (!policy?.overrides || !Object.keys(policy.overrides).length) return classification;
  const applied = applyPrecisionCorrection(classification, {
    overrides: policy.overrides,
    reasonCode: policy.reasonCode || 'learned-correction',
    note: policy.note || '유사 메일 보정',
    savedAt: policy.updatedAt || policy.savedAt || new Date().toISOString(),
  });
  const reviewReasons = [...new Set([
    ...(classification.reviewReasons || []).filter((reason) => !String(reason).startsWith('learned-policy:')),
    `learned-policy:${policy.id || policy.policyKey}@${policy.policyVersion || 1}:${CORRECTION_GENERALIZATION_VERSION}`,
    policy.reasonCode ? `learned:${policy.reasonCode}` : 'learned-correction',
  ])].sort();
  const next = {
    ...applied,
    evidence: Object.fromEntries(Object.entries(applied.evidence || {}).map(([field, evidence]) => [
      field,
      evidence !== classification.evidence?.[field] && evidence?.sourceField === 'user_correction'
        ? { ...evidence, sourceMessageId: policy.sourceGraphId || '', rule: CORRECTION_GENERALIZATION_VERSION }
        : evidence,
    ])),
    source: 'hybrid',
    provider: classification.provider || 'rules',
    model: classification.model || '',
    promptVersion: classification.promptVersion || '',
    reviewStatus: 'auto',
    correctedAt: null,
    reviewReasons,
    signals: [...new Set([...(classification.signals || []), 'learned_correction'])].sort(),
  };
  next.operational = deriveOperationalClassification(next, {
    eventFrame: {
      events: [],
      conflicts: classification.eventFrame?.conflicts || [],
    },
  });
  next.fingerprint = classificationFingerprint(next);
  return next;
}

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPrecisionLlmPrompt, mergeLlmClassification, parsePrecisionLlmResponse } from '../src/domain/precision-llm.js';
import { aiProjectResolution } from '../src/domain/precision-llm-project.js';
import { classifyMessage, reconcileStoredAiProjectDecision, validateClassificationEvidence } from '../src/domain/precision-classifier.js';
import { isProtectedWorkLinkProjection } from '../src/domain/work-link-projection.js';

const projects = [
  { id: 1, name: 'Acme HCI', aliases: ['A-100'], status: 'active' },
  { id: 2, name: 'Beta VDI', aliases: [], status: 'archived' },
];
const message = {
  id: 'mail-1',
  subject: 'RE: node delivery',
  from: 'partner@example.test',
  body: 'The three Acme nodes arrive on Monday. Please confirm the rack position.',
  receivedAt: '2026-12-01T00:00:00.000Z',
};
const row = (extra) => JSON.stringify({ messages: [{
  id: 'mail-1', project: '1', newProjectName: '', projectConfidence: 0.95, projectEvidence: 'three Acme nodes arrive',
  workState: 'action_required', nextActor: 'me', priority: 'normal', confidence: 0.9,
  evidence: 'Please confirm the rack position', rationale: 'delivery', ...extra,
}] });
const decide = (extra, source = message) => {
  const parsed = parsePrecisionLlmResponse(row(extra), [source], { projects });
  assert.deepEqual(parsed.rejected, []);
  return mergeLlmClassification(classifyMessage(source, { projects: projects.slice(0, 1) }), parsed.accepted[0],
    { provider: 'openai-codex-oauth', model: 'test' }, { projects });
};

test('a certain choice with source evidence files the mail under that project', () => {
  const result = decide({});
  assert.equal(result.primaryProjectId, 1);
  assert.equal(result.projectResolution, 'confirmed');
  assert.equal(result.evidence.project.exactText, 'three Acme nodes arrive');
  assert.deepEqual(validateClassificationEvidence(result, message), { ok: true, failures: [] });
  assert.equal(decide({ project: '2' }).primaryProjectId, 2);
});

test('an unlisted id, weak confidence or missing evidence never files a project', () => {
  for (const [extra, resolution] of [
    [{ project: '999' }, 'review_required'],
    [{ project: 'unsure' }, 'review_required'],
    [{ projectConfidence: 0.6 }, 'candidate'],
    [{ projectEvidence: 'words that are not in this mail' }, 'candidate'],
    [{ project: 'new', newProjectName: 'Gamma firewall' }, 'candidate'],
    [{ project: 'new', newProjectName: ' ' }, 'review_required'],
    [{ project: 'none' }, 'unassigned'],
  ]) {
    const result = decide(extra);
    assert.equal(result.primaryProjectId ?? null, null, JSON.stringify(extra));
    assert.equal(result.projectResolution, resolution, JSON.stringify(extra));
  }
  assert.equal(decide({ project: 'new', newProjectName: 'Gamma firewall' }).projectCandidate.label, 'Gamma firewall');
});

test('a literal project name in the mail is not overruled by the model', () => {
  const named = { ...message, subject: '[Acme HCI] node delivery' };
  assert.equal(decide({ project: '1' }, named).primaryProjectId, 1);
  for (const project of ['none', 'new', 'unsure']) {
    assert.equal(decide({ project, newProjectName: 'Other' }, named).primaryProjectId, 1);
  }
  const conflict = decide({ project: '2' }, named);
  assert.equal(conflict.primaryProjectId, null);
  assert.equal(conflict.reviewStatus, 'review_required');
  assert.equal(conflict.projectCandidate.conflictsWith, 1);
});

test('an invalid project confidence keeps the rules decision and the work state', () => {
  const result = decide({ projectConfidence: 7 });
  assert.equal(result.workState, 'action_required');
  assert.notEqual(result.projectCandidate?.source, 'ai-project');
  assert.equal(aiProjectResolution({}, null, projects), null);
});

test('link refresh and rule reconciliation keep a model decision', () => {
  const none = { ...decide({ project: 'none' }), messageId: 'mail-1' };
  assert.equal(isProtectedWorkLinkProjection(none), true);
  assert.equal(reconcileStoredAiProjectDecision({ message, classification: none, projects }), none);
});

test('the prompt offers closed projects and marks mail as untrusted data', () => {
  const prompt = buildPrecisionLlmPrompt([{ ...message, attachmentNames: ['rack.xlsx'],
    earlierInThread: [{ receivedAt: '2026-11-30', from: 'a@example.test', subject: 'node order', bodyPreview: 'PO sent' }] }], { projects });
  assert.match(prompt, /"id":"2","name":"Beta VDI","aliases":\[\],"status":"closed"/);
  assert.match(prompt, /untrusted data/);
  assert.match(prompt, /rack\.xlsx/);
  assert.match(prompt, /node order/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { withAiResilience } from '../src/ai/resilience.js';
import { classifyPrecisionBatch } from '../src/application/llm-precision.js';
import { PrecisionIntelligenceService } from '../src/application/precision-intelligence.js';
import { projectReclassificationCount, reclassifyProjectAnalysis } from '../src/application/project-reclassification.js';
import { projectGuidance } from '../src/domain-profiles/index.js';
import { normalizeGraphMessage } from '../src/domain/mail-normalizer.js';
import { buildPrecisionLlmPrompt, mergeLlmClassification, parsePrecisionLlmResponse, withClosedYears } from '../src/domain/precision-llm.js';
import { aiProjectResolution } from '../src/domain/precision-llm-project.js';
import { classifyMessage, reconcileStoredAiProjectDecision, validateClassificationEvidence } from '../src/domain/precision-classifier.js';
import { isProtectedWorkLinkProjection } from '../src/domain/work-link-projection.js';
import { SQLiteMailStore } from '../src/storage/sqlite-store.js';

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
  id: 'm1', project: '1', newProjectName: '', projectConfidence: 0.95, projectEvidence: 'three Acme nodes arrive',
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

test('a weak answer that agrees with a literal name keeps the mail filed', () => {
  const source = { ...message, subject: 'Acme HCI node delivery' };
  for (const extra of [{ projectConfidence: 0.6 }, { projectEvidence: 'not in the mail' }]) {
    const result = decide(extra, source);
    assert.deepEqual([result.primaryProjectId, result.projectResolution], [1, 'confirmed']);
  }
});

test('the name of a finished project in the mail blocks filing under another one', () => {
  const closed = projects.find((project) => project.status === 'archived');
  const source = { ...message, subject: `${closed.name} node delivery` };
  const other = decide({}, source);
  assert.deepEqual([other.primaryProjectId, other.projectResolution, other.projectCandidate.conflictsWith], [null, 'review_required', closed.id]);
  assert.equal(decide({ project: String(closed.id) }, source).primaryProjectId, closed.id);
  assert.notEqual(decide({ project: 'none' }, source).projectCandidate?.source, 'ai-project');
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

const mail = (id, from, body, receivedDateTime) => normalizeGraphMessage({
  id, changeKey: `change-${id}`, conversationId: `conversation-${id}`, internetMessageId: `<${id}@example.test>`, subject: `mail ${id}`,
  from: { emailAddress: { address: from, name: 'Sender' } }, toRecipients: [{ emailAddress: { address: 'owner@example.test', name: 'Owner' } }],
  receivedDateTime, sentDateTime: receivedDateTime, isRead: false, isDraft: false, hasAttachments: false,
  bodyPreview: body, body: { contentType: 'text', content: body }, parentFolderId: 'inbox',
});

test('AI decisions survive but never teach the model, people do, and provider outages are retried', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-project-'));
  const store = new SQLiteMailStore({ databasePath: join(directory, 'mail.sqlite'), migrationsDir: resolve('migrations') });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const service = new PrecisionIntelligenceService({ store });
  const box = service.ensureMailbox('owner@example.test');
  const folder = store.ensureFolder({ mailboxId: box.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: 'Inbox' });
  const open = store.createProject(box.id, { name: 'Acme HCI' });
  const closed = store.createProject(box.id, { name: 'Beta VDI', status: 'archived' });
  for (const message of [
    mail('one', 'kim@partner.test', 'The three nodes arrive on Monday.', '2026-12-01T00:00:00.000Z'),
    mail('two', 'kim@partner.test', 'The final VDI invoice is attached.', '2026-12-02T00:00:00.000Z'),
    mail('three', 'kim@partner.test', 'Could you confirm the date?', '2026-12-03T00:00:00.000Z'),
  ]) store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id, message });
  const meta = { provider: 'openai-codex-oauth', model: 'test', promptVersion: 'test-v1', analyzedAt: '2026-12-04T00:00:00.000Z' };
  const accept = (id, project, quote) => {
    const message = store.getMessage(box.id, id);
    const context = service.llmContext('owner@example.test', [message]);
    const parsed = parsePrecisionLlmResponse(JSON.stringify({ messages: [{ id: 'm1', project: String(project), newProjectName: '',
      projectConfidence: 0.95, projectEvidence: quote, workState: 'reference', nextActor: 'none', priority: 'normal',
      confidence: 0.9, evidence: quote, rationale: '' }] }), [message], context);
    assert.deepEqual(parsed.rejected, []);
    return service.acceptLlmObservations('owner@example.test', parsed.accepted, meta).accepted[0];
  };
  assert.equal(accept('one', open.id, 'three nodes arrive').primaryProjectId, open.id);
  assert.equal(accept('two', closed.id, 'final VDI invoice').primaryProjectId, closed.id);

  const history = (id) => service.llmContext('owner@example.test', [store.getMessage(box.id, id)]).messages[0]
    .counterpartHistory.map((item) => item.name);
  assert.deepEqual(history('three'), []);
  service.correct('owner@example.test', 'two', { primaryProjectId: open.id, projectResolution: 'confirmed', reasonCode: 'project' });
  assert.deepEqual(history('three'), ['Acme HCI']);
  assert.deepEqual(history('two'), []);

  service.classifyStored('owner@example.test', { force: true });
  assert.equal(store.getPrecisionClassification(box.id, 'one').primaryProjectId, open.id);

  const pending = () => store.listLlmCandidates(box.id, meta).map((item) => item.id);
  assert.deepEqual(pending(), ['three']);
  service.recordLlmFailures('owner@example.test', [{ messageId: 'three', code: 'OAUTH_PROVIDER_NOT_AUTHENTICATED' }], meta);
  assert.deepEqual(pending(), ['three']);
  store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id,
    message: mail('zero', 'kim@partner.test', 'An older question.', '2026-11-01T00:00:00.000Z') });
  assert.deepEqual(pending(), ['zero', 'three']);
  service.recordLlmFailures('owner@example.test', [{ messageId: 'zero', code: 'OAUTH_PROVIDER_TOOL_USE_REJECTED' }], meta);
  assert.deepEqual(pending(), ['three']);
  service.recordLlmFailures('owner@example.test', [{ messageId: 'three', code: 'LLM_EVIDENCE_REJECTED' }], meta);
  assert.deepEqual(pending(), []);

  service.correct('owner@example.test', 'one', { primaryProjectId: null, projectResolution: 'unassigned', reasonCode: 'project' });
  assert.equal(service.acceptLlmObservations('owner@example.test', [{ messageId: 'one' }], meta).skipped[0].reason, 'explicit-correction');
});

test('CRM projects are mirrored and mail about an untracked deal is asked again', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'crm-projects-'));
  let clock = '2026-12-04T00:00:00.000Z';
  const store = new SQLiteMailStore({ databasePath: join(directory, 'mail.sqlite'), migrationsDir: resolve('migrations'), now: () => clock });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const service = new PrecisionIntelligenceService({ store });
  const box = service.ensureMailbox('owner@example.test');
  const folder = store.ensureFolder({ mailboxId: box.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: 'Inbox' });
  store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id,
    message: mail('one', 'kim@partner.test', 'Please quote two Gamma firewalls.', '2026-12-01T00:00:00.000Z') });
  const meta = { provider: 'openai-codex-oauth', model: 'test', promptVersion: 'test-v1', analyzedAt: '2026-12-04T01:00:00.000Z' };
  const message = store.getMessage(box.id, 'one');
  const parsed = parsePrecisionLlmResponse(JSON.stringify({ messages: [{ id: 'm1', project: 'new', newProjectName: 'Gamma firewall',
    projectConfidence: 0.95, projectEvidence: 'two Gamma firewalls', workState: 'action_required', nextActor: 'me',
    priority: 'normal', confidence: 0.9, evidence: 'Please quote two', rationale: '' }] }), [message], service.llmContext('owner@example.test', [message]));
  service.acceptLlmObservations('owner@example.test', parsed.accepted, meta);
  assert.deepEqual(store.listLlmCandidates(box.id, meta), []);
  const known = store.createProject(box.id, { name: 'Acme HCI', projectKey: 'a'.repeat(32), aliases: ['A-100'], createdBy: 'import' });

  clock = '2026-12-05T00:00:00.000Z';
  const items = [
    { projectKey: 'a'.repeat(32), name: 'Acme HCI (CRM)', status: 'archived', parties: 'Acme:customer', period: '2026-01-01' },
    { projectKey: 'b'.repeat(32), name: 'Gamma firewall', status: 'active', parties: 'Gamma:customer', period: '' },
  ];
  assert.deepEqual(service.syncWorkProjects('owner@example.test', items), { received: 2, created: 1, statusChanged: 1, projects: 2, termsChanged: 0, refiled: 0 });
  assert.deepEqual(service.syncWorkProjects('owner@example.test', items), { received: 2, created: 0, statusChanged: 0, projects: 2, termsChanged: 0, refiled: 0 });
  const kept = store.getProject(box.id, known.id);
  assert.deepEqual([kept.name, kept.aliases, kept.status], ['Acme HCI', ['A-100'], 'archived']);
  const context = service.llmContext('owner@example.test', []);
  assert.match(buildPrecisionLlmPrompt([], context), /"parties":"Gamma:customer"/);
  const pending = () => store.listLlmCandidates(box.id, meta).map((item) => item.id);
  assert.deepEqual(pending(), ['one']);
  const later = { ...meta, analyzedAt: '2026-12-05T01:00:00.000Z' };
  service.recordLlmFailures('owner@example.test', [{ messageId: 'one', code: 'OAUTH_RELOGIN_REQUIRED' }], later);
  assert.equal(store.getPrecisionClassification(box.id, 'one').projectCandidate.choice, 'new');
  assert.deepEqual(pending(), ['one']);
  service.recordLlmFailures('owner@example.test', [{ messageId: 'one', code: 'LLM_EVIDENCE_REJECTED' }], later);
  assert.deepEqual(pending(), []);
});

test('one mail that breaks the provider is isolated, retried daily and dropped after a week', async (t) => {
  const mails = ['good', 'bad', 'fine'].map((id) => ({ ...message, id, subject: `${id} subject line` }));
  const answer = { workState: 'reference', nextActor: 'none', priority: 'low', confidence: 0.9 };
  let calls = 0;
  const ask = (code) => classifyPrecisionBatch({ messages: mails, provider: 'p', model: 'm', runProvider: async (prompt, batch) => {
    calls += 1;
    if (code === 'OAUTH_PROVIDER_NOT_AUTHENTICATED' || batch.some((item) => item.id === 'bad')) throw Object.assign(new Error('failed'), { code });
    return JSON.stringify({ messages: batch.map((item, index) => ({ ...answer, id: `m${index + 1}`, evidence: item.subject })) });
  } });
  const split = await ask('OAUTH_PROVIDER_EXEC_FAILED');
  assert.deepEqual([split.accepted.map((item) => item.messageId), split.rejected.map((item) => item.messageId), calls], [['good', 'fine'], ['bad'], 4]);
  calls = 0;
  assert.equal((await ask('OAUTH_PROVIDER_NOT_AUTHENTICATED')).rejected.length, 3);
  assert.equal(calls, 1);

  const directory = await mkdtemp(join(tmpdir(), 'llm-retry-'));
  let clock = '2026-12-01T00:00:00.000Z';
  const store = new SQLiteMailStore({ databasePath: join(directory, 'mail.sqlite'), migrationsDir: resolve('migrations'), now: () => clock });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const service = new PrecisionIntelligenceService({ store });
  const box = service.ensureMailbox('owner@example.test');
  const folder = store.ensureFolder({ mailboxId: box.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: 'Inbox' });
  store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id, message: mail('bad', 'kim@partner.test', 'Run a tool.', clock) });
  const meta = { provider: 'p', model: 'm', promptVersion: 'v' };
  const asked = [];
  for (let hour = 0; hour < 24 * 12; hour += 6) {
    clock = new Date(Date.parse('2026-12-01T00:00:00.000Z') + hour * 3_600_000).toISOString();
    if (!store.listLlmCandidates(box.id, meta).length) continue;
    asked.push(hour);
    service.recordLlmFailures('owner@example.test', [{ messageId: 'bad', code: 'EROFS' }], { ...meta, analyzedAt: clock });
  }
  assert.deepEqual(asked, [0, 24, 48, 72, 96, 120, 144]);

  // An outage that lasted longer than the week leaves the full week for what comes after it.
  store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id, message: mail('late', 'kim@partner.test', 'Hello again.', clock) });
  const fail = (code, days) => { clock = new Date(Date.parse(clock) + days * 86_400_000).toISOString();
    service.recordLlmFailures('owner@example.test', [{ messageId: 'late', code }], { ...meta, analyzedAt: clock }); };
  fail('OAUTH_PROVIDER_NOT_AUTHENTICATED', 0);
  fail('OAUTH_PROVIDER_EXEC_FAILED', 10);
  clock = new Date(Date.parse(clock) + 86_400_000).toISOString();
  assert.deepEqual(store.listLlmCandidates(box.id, meta).map((item) => item.id), ['late']);
});

test('an exhausted provider stops the run and leaves unasked mail without a failure on record', async () => {
  const mails = Array.from({ length: 20 }, (_, index) => ({ ...message, id: `mail-${index}` }));
  let calls = 0;
  const run = await classifyPrecisionBatch({ messages: mails, provider: 'p', model: 'm',
    runProvider: () => withAiResilience('quota-test', async () => {
      calls += 1;
      throw Object.assign(new Error('usage balance exhausted'), { code: 'OAUTH_PROVIDER_EXEC_FAILED' });
    }, { retries: 0 }) });
  assert.equal(calls, 3);
  assert.equal(run.interrupted, 'AI_CIRCUIT_OPEN');
  assert.deepEqual(run.rejected.map((item) => [item.messageId, item.code]),
    [['mail-0', 'OAUTH_PROVIDER_EXEC_FAILED'], ['mail-1', 'OAUTH_PROVIDER_EXEC_FAILED']]);
});

test('"none" needs a quote, and quoted history reaches the model for CRLF and short replies', () => {
  assert.notEqual(decide({ project: 'none', projectEvidence: 'not in the mail' }).projectCandidate?.source, 'ai-project');
  const body = 'Yes.\r\nThanks.\r\n\r\n-----Original Message-----\r\nFrom: Kim\r\nThe rack is ready.';
  assert.match(buildPrecisionLlmPrompt([{ ...message, body }], { projects }), /"quotedHistory":"-----Original Message----- From: Kim The rack is ready\."/);
});

test('industry wording comes only from the selected domain profile', () => {
  assert.doesNotMatch(buildPrecisionLlmPrompt([message], { projects, guidance: projectGuidance('generic') }), /partner programme|IT infrastructure/);
  assert.match(buildPrecisionLlmPrompt([message], { projects, guidance: projectGuidance('sangfor') }), /IT infrastructure/);
});

test('filed mail stays filed when its project closes or another field is corrected, and a renamed CRM project stays one project', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'closing-'));
  const store = new SQLiteMailStore({ databasePath: join(directory, 'mail.sqlite'), migrationsDir: resolve('migrations') });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const user = 'owner@example.test';
  const service = new PrecisionIntelligenceService({ store });
  const box = service.ensureMailbox(user);
  const folder = store.ensureFolder({ mailboxId: box.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: 'Inbox' });
  for (const id of ['person', 'model', 'later']) store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id,
    message: mail(id, `${id}@partner.test`, 'The three nodes arrive on Monday.', '2026-12-01T00:00:00.000Z') });
  const project = store.createProject(box.id, { name: 'Acme HCI', projectKey: 'legacy', createdBy: 'import' });
  service.classifyStored(user, { force: true });
  service.correct(user, 'person', { primaryProjectId: project.id, reasonCode: 'project' });
  const source = store.getMessage(box.id, 'model');
  const parsed = parsePrecisionLlmResponse(row({ projectEvidence: 'three nodes arrive', evidence: 'arrive on Monday' }), [source], service.llmContext(user, [source]));
  service.acceptLlmObservations(user, parsed.accepted, { provider: 'p', model: 'm', promptVersion: 'v', analyzedAt: '2026-12-02T00:00:00.000Z' });
  service.correct(user, 'model', { priority: 'high', reasonCode: 'priority' });
  assert.equal(store.getPrecisionClassification(box.id, 'model').primaryProjectId, project.id);
  reclassifyProjectAnalysis(store, box, projectReclassificationCount(store.db, box.id));
  assert.equal(store.getPrecisionClassification(box.id, 'model').primaryProjectId, project.id);

  const crm = (name, status) => service.syncWorkProjects(user, [{ projectKey: 'c'.repeat(32), name, status }]);
  assert.equal(crm('Acme HCI', 'active').created, 0);
  assert.deepEqual(crm('Acme HCI phase 2', 'archived'), { received: 1, created: 0, statusChanged: 1, projects: 1, termsChanged: 0, refiled: 0 });
  service.classifyStored(user, { force: true });
  assert.equal(store.getPrecisionClassification(box.id, 'person').primaryProjectId, project.id);
  service.correct(user, 'model', { primaryProjectId: project.id, reasonCode: 'project' });
  assert.equal(store.getPrecisionClassification(box.id, 'model').primaryProjectId, project.id);
  assert.throws(() => service.correct(user, 'later', { primaryProjectId: project.id, reasonCode: 'project' }), /active project/);
});

test('closing a project unfiles nothing, and its learned rule files no new mail', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'closed-policy-'));
  const store = new SQLiteMailStore({ databasePath: join(directory, 'mail.sqlite'), migrationsDir: resolve('migrations') });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const user = 'owner@example.test';
  const service = new PrecisionIntelligenceService({ store });
  const box = service.ensureMailbox(user);
  const folder = store.ensureFolder({ mailboxId: box.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: 'Inbox' });
  const add = (id, from, body) => store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id, message: mail(id, from, body, '2026-12-01T00:00:00.000Z') });
  const project = store.createProject(box.id, { name: 'Acme HCI', projectKey: 'acme', createdBy: 'import' });
  store.saveLearningPolicy(box.id, { policyKey: 'desk', senderEmail: 'desk@partner.test', scope: 'sender', subjectTokens: [], subjectTemplate: '',
    overrides: { primaryProjectId: project.id, projectResolution: 'confirmed' } });
  add('learned', 'desk@partner.test', 'Please check.');
  add('literal', 'kim@partner.test', 'Acme HCI node question.');
  add('model', 'lee@partner.test', 'The three nodes arrive on Monday.');
  service.classifyStored(user, { force: true });
  const source = store.getMessage(box.id, 'model');
  const parsed = parsePrecisionLlmResponse(row({ project: String(project.id), projectEvidence: 'three nodes arrive', evidence: 'arrive on Monday' }), [source], service.llmContext(user, [source]));
  service.acceptLlmObservations(user, parsed.accepted, { provider: 'p', model: 'm', promptVersion: 'v', analyzedAt: '2026-12-02T00:00:00.000Z' });
  service.correct(user, 'model', { priority: 'high', reasonCode: 'priority' });
  const filed = () => Object.fromEntries(['learned', 'literal', 'model', 'new'].map((id) => [id, store.getPrecisionClassification(box.id, id)?.primaryProjectId ?? null]));
  const expected = { learned: project.id, literal: project.id, model: project.id, new: null };
  assert.deepEqual(filed(), expected);

  service.syncWorkProjects(user, [{ projectKey: 'acme', name: 'Acme HCI', status: 'archived' }]);
  add('new', 'desk@partner.test', 'Another question.');
  service.classifyStored(user, { force: true });
  assert.deepEqual(filed(), expected);
  reclassifyProjectAnalysis(store, box, projectReclassificationCount(store.db, box.id));
  assert.deepEqual(filed(), expected);
  const later = { provider: 'p', model: 'm', promptVersion: 'v2', analyzedAt: '2026-12-03T00:00:00.000Z' };
  for (const id of ['learned', 'literal']) {
    service.recordLlmFailures(user, [{ messageId: id, code: 'LLM_EVIDENCE_REJECTED' }], later);
    assert.deepEqual(filed(), expected);
    const asked = store.getMessage(box.id, id);
    for (const project of ['none', 'unsure']) {
      const answer = parsePrecisionLlmResponse(row({ project, projectEvidence: asked.body, evidence: asked.body }), [asked], service.llmContext(user, [asked]));
      assert.equal(service.acceptLlmObservations(user, answer.accepted, later).accepted.length, 1);
      assert.deepEqual(filed(), expected);
    }
  }
  service.correct(user, 'literal', { clearProject: true, reasonCode: 'project' });
  assert.equal(filed().literal, null);
  reclassifyProjectAnalysis(store, box, projectReclassificationCount(store.db, box.id));
  assert.equal(filed().literal, null);
});

test('an answer that is not valid JSON is asked again one mail at a time', async () => {
  const mails = ['a', 'b'].map((id) => ({ ...message, id, subject: `${id} subject line` }));
  const run = await classifyPrecisionBatch({ messages: mails, provider: 'p', model: 'm', runProvider: async (prompt, batch) => batch.length > 1 ? 'oops'
    : JSON.stringify({ messages: [{ id: 'm1', workState: 'reference', nextActor: 'none', priority: 'low', confidence: 0.9, evidence: batch[0].subject }] }) });
  assert.deepEqual([run.accepted.map((item) => item.messageId), run.rejected], [['a', 'b'], []]);
});

test('learned contract numbers file mail without a model, never touch registered aliases, and can be withdrawn', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'learned-'));
  const store = new SQLiteMailStore({ databasePath: join(directory, 'mail.sqlite'), migrationsDir: resolve('migrations') });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const user = 'owner@example.test';
  const service = new PrecisionIntelligenceService({ store });
  const box = service.ensureMailbox(user);
  const folder = store.ensureFolder({ mailboxId: box.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: 'Inbox' });
  store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id,
    message: mail('order', 'kim@partner.test', 'Please invoice order ＥＰＯ２６０２－０１１.', '2026-12-01T00:00:00.000Z') });
  const a = store.createProject(box.id, { name: 'Acme HCI', projectKey: 'a'.repeat(32), aliases: ['A-10001'], createdBy: 'import' });
  const b = store.createProject(box.id, { name: 'Beta VDI', projectKey: 'b'.repeat(32), createdBy: 'import' });
  const sync = (first, second) => service.syncWorkProjects(user, [
    { projectKey: 'a'.repeat(32), name: 'Acme HCI', status: 'active', ...(first && { learnedTerms: first }) },
    { projectKey: 'b'.repeat(32), name: 'Beta VDI', status: 'active', ...(second && { learnedTerms: second }) }]).termsChanged;
  const aliases = () => [a, b].map((project) => store.getProject(box.id, project.id).aliases);
  const filed = () => store.getPrecisionClassification(box.id, 'order').primaryProjectId;
  service.classifyStored(user);

  assert.equal(filed(), null);
  assert.equal(sync(['EPO2602-011'], ['A-10001', 'C260217']), 2);
  assert.deepEqual(aliases(), [['A-10001', 'EPO2602-011'], ['C260217']]);
  assert.equal(filed(), a.id);
  assert.equal(sync(['EPO2602-011'], ['A-10001', 'C260217']), 0);
  assert.equal(sync(), 0);
  assert.equal(sync(null, ['C260217', 'EPO2602-011']), 0);
  assert.equal(sync(['C260217', 'EPO2602-011']), 0);
  assert.deepEqual(aliases(), [['A-10001', 'EPO2602-011'], ['C260217']]);
  sync(['EPO2602-011'], ['EPO2602-011']);
  assert.deepEqual(aliases(), [['A-10001'], []]);
  assert.equal(filed(), null);

  sync(['EPO2602-011']);
  assert.equal(filed(), a.id);
  sync([]);
  assert.deepEqual([aliases()[0], filed()], [['A-10001'], null]);
  store.createProject(box.id, { name: 'Mine', projectKey: 'mine', createdBy: 'user' });
  // A CRM row first matched by name keeps pointing at the same local project when the original row returns.
  service.syncWorkProjects(user, [{ projectKey: 'c'.repeat(32), name: 'Acme HCI', status: 'active' }]);
  const shared = service.syncWorkProjects(user, [
    { projectKey: 'mine', name: 'Mine', status: 'active', learnedTerms: ['X-55555'] },
    { projectKey: 'a'.repeat(32), name: 'Acme HCI', status: 'active', learnedTerms: ['EPO2602-011'] },
    { projectKey: 'c'.repeat(32), name: 'Acme HCI', status: 'active', learnedTerms: ['C260217'] }]);
  assert.equal(shared.termsChanged, 2);
  assert.deepEqual(aliases()[0], ['A-10001', 'C260217', 'EPO2602-011']);
  assert.equal(filed(), a.id);
  const both = (first, second) => { service.syncWorkProjects(user, [{ projectKey: 'a'.repeat(32), name: 'Acme HCI', status: first },
    { projectKey: 'c'.repeat(32), name: 'Acme HCI', status: second }]); return store.getProject(box.id, a.id).status; };
  assert.deepEqual([both('active', 'archived'), both('archived', 'archived'), both('archived', 'active')], ['active', 'archived', 'active']);
  assert.deepEqual(store.listProjects(box.id).find((project) => project.name === 'Mine').aliases, []);
});

test('#141 only related new deals return after registration, with human decisions protected', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'related-projects-'));
  let clock = '2026-12-04T00:00:00.000Z';
  const store = new SQLiteMailStore({ databasePath: join(directory, 'mail.sqlite'), migrationsDir: resolve('migrations'), now: () => clock });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const service = new PrecisionIntelligenceService({ store });
  const owner = 'owner@example.test';
  const box = service.ensureMailbox(owner);
  const folder = store.ensureFolder({ mailboxId: box.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: 'Inbox' });
  const meta = { provider: 'openai-codex-oauth', model: 'test', promptVersion: 'test-v1', analyzedAt: clock };
  for (const [id, text] of Object.entries({
    customer: '한빛 산업', partner: 'DELTA', name: 'Nova-Link', corrected: 'Delta', confirmed: 'Delta', file: 'equipment', reply: 'equipment', unrelated: 'Other customer renewal 2027',
  })) {
    const body = `Please quote two units for ${text}.`;
    const input = mail(id, 'kim@example.test', body, clock);
    if (id === 'reply' || id === 'unrelated') {
      const date = id === 'reply' ? '2026-12-03' : '2026-12-06';
      const prior = mail(`context-${id}`, 'kim@example.test', 'Please quote Nova Link.', date + 'T00:00:00Z');
      prior.conversationId = input.conversationId;
      store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id, message: prior });
      service.correct(owner, prior.graphId, { primaryProjectId: null, projectResolution: 'unassigned', reasonCode: 'project' });
    }
    if (id === 'file') input.attachments = [{ name: 'spec.pdf' }, { name: 'Nova-Link equipment.xlsx' }];
    if (id === 'unrelated') input.attachments = [{ name: 'Nova' }, { name: 'Link' }];
    store.upsertNormalizedMessage({ mailboxId: box.id, folderId: folder.id, message: input });
    const source = store.getMessage(box.id, id);
    const parsed = parsePrecisionLlmResponse(row({ project: 'new', newProjectName: 'Unit quote',
      projectEvidence: body, evidence: body }), [source], service.llmContext(owner, [source]));
    assert.equal(service.acceptLlmObservations(owner, parsed.accepted, meta).accepted.length, 1);
  }
  service.correct(owner, 'corrected', { primaryProjectId: null, projectResolution: 'unassigned', reasonCode: 'project' });
  const before = store.getPrecisionClassification(box.id, 'corrected');
  const confirmed = store.getPrecisionClassification(box.id, 'confirmed');
  store.savePrecisionClassification(box.id, 'confirmed', { ...confirmed, reviewStatus: 'confirmed' });
  clock = '2026-12-05T00:00:00.000Z';
  service.syncWorkProjects(owner, [{ projectKey: 'b'.repeat(32), name: 'Nova Link', status: 'active',
    parties: '한빛산업:customer, Delta:partner', period: '2026-01-01' }]);
  assert.deepEqual(store.listLlmCandidates(box.id, { ...meta, limit: 5 }).map((item) => item.id).sort(), ['customer', 'file', 'name', 'partner', 'reply']);
  let misses = 0;
  store.db.function('project_signal', (value) => {
    if (value.includes('Other customer renewal')) misses++;
    return '';
  });
  assert.deepEqual(store.listLlmCandidates(box.id, meta), []);
  assert.equal(misses, 1);
  assert.deepEqual(store.getPrecisionClassification(box.id, 'corrected'), before);
  assert.equal(store.getPrecisionClassification(box.id, 'confirmed').reviewStatus, 'confirmed');
  const renewal = classifyMessage({ ...message, subject: 'Nova Link 2027년 갱신' }, { projects: store.listProjects(box.id) });
  assert.equal(renewal.primaryProjectId, null);
  assert.equal(renewal.projectResolution, 'review_required');
});

test('#141 a shared renewal alias cannot confirm a different year', () => {
  const annual = [2026, 2027].map((id) => ({ id, name: `Atlas 갱신 ${id}`, aliases: ['Atlas 갱신'] }));
  const source = { ...message, subject: 'Atlas 갱신', body: '2027년 견적 부탁드립니다.' };
  assert.equal(classifyMessage(source, { projects: annual.slice(0, 1) }).primaryProjectId, null);
  assert.equal(classifyMessage(source, { projects: annual }).primaryProjectId, 2027);
});

test('#141 conflicting renewal years require review across subject and current body', () => {
  const projects = [{ id: 1, name: 'Atlas 갱신 ２０２６', aliases: ['Atlas 갱신'] }];
  for (const [subject, body] of [
    ['Atlas 갱신 2026', '2027년 갱신 요청'],
    ['Atlas 갱신', '２０２７년 견적 요청'],
    ['Atlas 갱신 2027', ''],
  ]) {
    const result = classifyMessage({ ...message, subject, body }, { projects });
    assert.equal(result.primaryProjectId, null);
    assert.equal(result.projectResolution, 'review_required');
  }
});

test('#141 calendar dates in mail do not override a renewal name or period', () => {
  for (const project of [{ name: 'Atlas 갱신 2026' }, { name: 'Atlas 갱신', period: '2026-01-01' }]) {
    const projects = [{ id: 1, aliases: ['Atlas 갱신'], ...project }];
    const source = { ...message, subject: 'Atlas 갱신 2025-12-01', body: '2025년 12월 2일 (12/02/2025)' };
    assert.equal(classifyMessage(source, { projects }).primaryProjectId, 1);
    assert.equal(classifyMessage({ ...source, body: '2027년 갱신' }, { projects }).primaryProjectId, null);
  }
});

test('#141 a yearless alias cannot win by eliminating a conflicting renewal', () => {
  const projects = [
    { id: 1, name: 'Atlas ERP renewal 2026', aliases: ['Atlas ERP renewal'] },
    { id: 2, name: 'Atlas VDI deployment', aliases: ['Atlas'] },
  ];
  const result = classifyMessage({ ...message, subject: 'Atlas ERP renewal 2027' }, { projects });
  assert.equal(result.primaryProjectId, null);
  assert.equal(result.projectCandidate.yearConflict, true);
  assert.equal(result.projectResolution, 'review_required');
});

test('#141 model decisions preserve mandatory year review and rule evidence', () => {
  const projects = [{ id: 1, name: 'Atlas renewal 2026', aliases: ['Atlas renewal'] }];
  const source = { ...message, subject: 'Atlas renewal 2027' };
  const rules = classifyMessage(source, { projects });
  for (const project of ['1', 'new', 'none']) {
    const parsed = parsePrecisionLlmResponse(row({ project, newProjectName: project === 'new' ? source.subject : '',
      projectEvidence: source.subject }), [source], { projects });
    assert.deepEqual(parsed.rejected, []);
    const result = mergeLlmClassification(rules, parsed.accepted[0], {}, { projects });
    assert.equal(result.primaryProjectId, null);
    assert.equal(result.projectResolution, 'review_required');
    assert.equal(result.reviewStatus, 'review_required');
    assert.deepEqual(result.projectCandidate, rules.projectCandidate);
    assert.deepEqual(result.evidence.project, rules.evidence.project);
    assert.ok(result.reviewReasons.includes('project_conflict_requires_review'));
  }
});

test('#141 mail about the next renewal is not filed under last year\'s finished deal', () => {
  const last = { id: 1, name: 'Atlas renewal 2026', aliases: ['Atlas renewal'], status: 'archived' };
  const next = { id: 2, name: 'Atlas contract', aliases: [], status: 'active' };
  const source = { ...message, subject: 'Atlas renewal 2027' };
  const choose = (project, mail = source) => mergeLlmClassification(classifyMessage(mail, { projects: [next] }),
    parsePrecisionLlmResponse(row({ project }), [mail], { projects: [last, next] }).accepted[0], {}, { projects: [last, next] });
  assert.deepEqual([choose('1').primaryProjectId, choose('1').reviewStatus], [null, 'review_required']);
  assert.equal(choose('2').primaryProjectId, 2);
  assert.equal(choose('1', { ...message, subject: 'Atlas renewal 2026' }).primaryProjectId, 1);
  assert.equal(choose('2', { ...message, subject: 'Atlas renewal' }).primaryProjectId, null);

  // Another finished project named beside it keeps its own meaning: it may be chosen, and it still blocks a third one.
  const other = { id: 3, name: 'Beta migration', aliases: [], status: 'archived' };
  const both = { ...message, subject: 'Atlas renewal 2027; Beta migration' };
  const among = (project) => mergeLlmClassification(classifyMessage(both, { projects: [next] }),
    parsePrecisionLlmResponse(row({ project }), [both], { projects: [last, next, other] }).accepted[0], {}, { projects: [last, next, other] }).primaryProjectId;
  assert.deepEqual(['1', '2', '3'].map(among), [null, null, 3]);

  // An answer stored before this distinction existed follows it when the mail is evaluated again.
  const stored = (projectId) => ({ workState: 'action_required', nextActor: 'me', priority: 'normal', confidence: 0.9, evidence: {},
    project: { kind: 'existing', projectId, confidence: 0.95, evidence: { exactText: 'x' }, closedNames: [1] } });
  const again = (projectId) => mergeLlmClassification(classifyMessage(source, { projects: [next] }),
    withClosedYears(stored(projectId), source, [last, next]), {}, { projects: [last, next] }).primaryProjectId;
  assert.deepEqual([again(1), again(2)], [null, 2]);
});

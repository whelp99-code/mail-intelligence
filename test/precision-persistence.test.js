import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createNotionWorkSystem } from '../src/adapters/notion-work-system.js';
import { PrecisionIntelligenceService } from '../src/application/precision-intelligence.js';
import { WorkLinkService } from '../src/application/work-links.js';
import { subjectTokens } from '../src/domain/correction-generalization.js';
import { normalizeGraphMessage } from '../src/domain/mail-normalizer.js';
import {
  classificationFingerprint,
  classifyMessage,
  EVIDENCE_NORMALIZATION_VERSION,
  PROJECT_REVIEW_REASONS,
  reconcileStoredAiProjectDecision,
  validateClassificationEvidence,
} from '../src/domain/precision-classifier.js';
import { parsePrecisionLlmResponse } from '../src/domain/precision-llm.js';
import { SQLiteMailStore } from '../src/storage/sqlite-store.js';

function graphMessage({
  id,
  subject,
  body,
  receivedDateTime = '2026-08-30T00:00:00.000Z',
  from = 'customer@example.com',
  name = '고객 담당자',
  conversationId = `conversation-${id}`,
} = {}) {
  return normalizeGraphMessage({
    id,
    changeKey: `change-${id}`,
    conversationId,
    internetMessageId: `<${id}@example.com>`,
    subject,
    from: { emailAddress: { address: from, name } },
    toRecipients: [{ emailAddress: { address: 'jm@example.com', name: '박재민' } }],
    receivedDateTime,
    sentDateTime: receivedDateTime,
    createdDateTime: receivedDateTime,
    lastModifiedDateTime: receivedDateTime,
    importance: 'normal',
    isRead: false,
    isDraft: false,
    hasAttachments: false,
    bodyPreview: body,
    body: { contentType: 'text', content: body },
    webLink: `https://outlook.office.com/mail/${id}`,
    parentFolderId: 'inbox',
  });
}

function openStore(databasePath, now = '2026-08-30T01:00:00.000Z') {
  return new SQLiteMailStore({
    databasePath,
    migrationsDir: resolve('migrations'),
    now: () => now,
  });
}

const syntheticAiMeta = {
  provider: 'synthetic-ai',
  model: 'synthetic-model',
  promptVersion: 'synthetic-prompt-v1',
  analyzedAt: '2026-08-30T00:30:00.000Z',
};

function seedAcceptedAi(store, service, mailbox, folder, item, confidence = 0.48) {
  store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message: item });
  const message = store.getMessage(mailbox.id, item.graphId);
  const raw = JSON.stringify({ messages: [{
    id: message.id,
    workState: 'waiting',
    nextActor: 'external_party',
    priority: 'high',
    confidence,
    evidence: item.subject,
    rationale: 'Synthetic AI observation.',
  }] });
  const { accepted, rejected } = parsePrecisionLlmResponse(raw, [message]);
  assert.deepEqual(rejected, []);
  store.saveObservation(mailbox.id, message.id, {
    ...syntheticAiMeta,
    observationType: 'synthetic-raw-ai-response',
    value: { raw },
    createdAt: syntheticAiMeta.analyzedAt,
  });
  const result = service.acceptLlmObservations(mailbox.mailbox_key, accepted, syntheticAiMeta);
  assert.equal(result.accepted.length, 1);
  assert.deepEqual(result.skipped, []);
  return accepted[0];
}

async function storedAiFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-reconcile-'));
  const databasePath = join(directory, 'mail.sqlite');
  const fixture = {
    reopen(now) {
      this.store?.close();
      this.store = openStore(databasePath, now);
      this.service = new PrecisionIntelligenceService({ store: this.store, now: () => new Date(syntheticAiMeta.analyzedAt) });
    },
    addAi(fields, confidence) {
      return seedAcceptedAi(this.store, this.service, this.mailbox, this.folder, graphMessage(fields), confidence);
    },
    read(id) {
      return this.service.getClassification(this.mailbox.mailbox_key, id).classification;
    },
    reconcile(id) {
      return this.service.reconcileStoredAiProject(this.mailbox.mailbox_key, id);
    },
    register(project) {
      return this.service.createProject(this.mailbox.mailbox_key, project, { reclassify: false }).project;
    },
  };
  fixture.reopen();
  t.after(async () => {
    fixture.store.close();
    await rm(directory, { recursive: true, force: true });
  });
  fixture.mailbox = fixture.store.ensureMailbox({ key: 'synthetic@example.com', address: 'synthetic@example.com' });
  fixture.folder = fixture.store.ensureFolder({ mailboxId: fixture.mailbox.id, graphId: 'inbox', displayName: 'Inbox' });
  return fixture;
}

function frozenAiArtifacts(store) {
  return {
    observations: store.db.prepare('SELECT * FROM observations ORDER BY id').all(),
    analysis: store.db.prepare('SELECT * FROM message_analysis ORDER BY id').all(),
  };
}

function totalChanges(store) {
  return store.db.prepare('SELECT total_changes() AS count').get().count;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function replayInputs({ store, mailbox }, id) {
  return deepFreeze({
    message: store.getMessage(mailbox.id, id),
    classification: store.getPrecisionClassification(mailbox.id, id),
    projects: store.listProjects(mailbox.id, { includeArchived: true }),
    correction: store.getPrecisionCorrection(mailbox.id, id),
  });
}

function assertSameNonProjectFields(before, after) {
  function nonProjectFields({ evidence, confidence, reviewReasons, ...rest }) {
    for (const field of ['primaryProjectId', 'projectName', 'projectKey', 'projectResolution',
      'projectCandidate', 'fingerprint', 'updatedAt', 'operational', 'reviewStatus']) delete rest[field];
    const { project: _projectEvidence, ...otherEvidence } = evidence;
    const { project: _projectConfidence, ...otherConfidence } = confidence;
    return { ...rest, evidence: otherEvidence, confidence: otherConfidence,
      reviewReasons: reviewReasons.filter((reason) => !PROJECT_REVIEW_REASONS.includes(reason)) };
  }
  assert.deepEqual(nonProjectFields(after), nonProjectFields(before));
}

function seed(store) {
  const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
  const folder = store.ensureFolder({
    mailboxId: mailbox.id,
    graphId: 'inbox',
    wellKnownName: 'inbox',
    displayName: 'Inbox',
  });
  store.upsertNormalizedMessage({
    mailboxId: mailbox.id,
    folderId: folder.id,
    message: graphMessage({
      id: 'action-1',
      subject: '[선진 HCI] 수정 견적서 요청',
      body: '오늘 오후 3시까지 수정 견적서를 보내주세요.',
    }),
  });
  store.upsertNormalizedMessage({
    mailboxId: mailbox.id,
    folderId: folder.id,
    message: graphMessage({
      id: 'waiting-1',
      subject: '방화벽 정책표',
      body: '방화벽 정책표는 고객 보안팀 승인 대기 상태입니다.',
    }),
  });
  store.upsertNormalizedMessage({
    mailboxId: mailbox.id,
    folderId: folder.id,
    message: graphMessage({
      id: 'reference-1',
      subject: '월간 뉴스레터',
      body: '이번 달 주요 소식입니다. 별도 회신은 필요 없습니다.',
    }),
  });
  return { mailbox, folder };
}

test('v1.2.0 SQLite data migrates to schema v4 without losing messages', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-migration-'));
  const databasePath = join(directory, 'mail.sqlite');
  const store = openStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { mailbox } = seed(store);
  const status = store.storageStatus();
  assert.equal(status.schemaVersion, 9);
  assert.equal(status.ready, true);
  assert.equal(store.countMessages(mailbox.id), 3);
  assert.equal(status.counts.precision_classifications, 0);
});

test('precision classification persists, is idempotent, and appends history only on change', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-persist-'));
  const databasePath = join(directory, 'mail.sqlite');
  const store = openStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  seed(store);
  const service = new PrecisionIntelligenceService({
    store,
    now: () => new Date('2026-08-30T01:00:00.000Z'),
  });

  const first = service.classifyStored('jm@example.com');
  assert.equal(first.processed, 3);
  assert.equal(first.changed, 3);
  assert.equal(store.counts().precision_classification_events, 3);

  const second = service.classifyStored('jm@example.com', { force: true });
  assert.equal(second.processed, 3);
  assert.equal(second.changed, 0);
  assert.equal(store.counts().precision_classification_events, 3);

  const action = service.getClassification('jm@example.com', 'action-1').classification;
  assert.equal(action.workState, 'action_required');
  assert.equal(action.nextActor, 'me');
  assert.equal(action.projectResolution, 'unassigned');
  assert.deepEqual(action.projectCandidate, {});
});

test('explicit project registration is duplicate-safe and reclassifies exact aliases', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-project-'));
  const databasePath = join(directory, 'mail.sqlite');
  const store = openStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  seed(store);
  const service = new PrecisionIntelligenceService({ store });
  service.classifyStored('jm@example.com');

  const created = service.createProject('jm@example.com', {
    name: '선진엔지니어링 HCI 구축',
    projectKey: 'sunjin-hci',
    aliases: ['선진 HCI'],
  });
  assert.equal(created.project.projectKey, 'sunjin-hci');
  const linked = service.getClassification('jm@example.com', 'action-1').classification;
  assert.equal(linked.projectResolution, 'confirmed');
  assert.equal(linked.primaryProjectId, created.project.id);
  assert.equal(linked.projectName, '선진엔지니어링 HCI 구축');

  assert.throws(() => service.createProject('jm@example.com', {
    name: '중복 프로젝트',
    aliases: ['선진 HCI'],
  }), /already belongs/i);
  assert.equal(service.listProjects('jm@example.com').length, 1);
});

test('selected stored AI reconciliation persists an exact registry link that default classification leaves unlinked', async (t) => {
  const fixture = await storedAiFixture(t);
  const { mailbox } = fixture;
  const id = 'synthetic-atlas';
  const exactText = 'Atlas\tRenewal';
  fixture.addAi({
    id,
    subject: '[Sample Vendor] Follow-up',
    body: `Please send the ${exactText} quote today.`,
  });
  const project = fixture.register({
    name: 'Atlas Systems', projectKey: 'syn-atlas', aliases: ['Atlas Renewal'],
  });
  fixture.register({ name: 'Boreal Systems', projectKey: 'syn-boreal', aliases: ['Boreal Renewal'] });
  const storedMessage = fixture.store.getMessage(mailbox.id, id);
  const rules = classifyMessage(storedMessage, { projects: fixture.store.listProjects(mailbox.id) });
  assert.equal(rules.primaryProjectId, project.id, 'real registry evidence resolves independently of AI');
  assert.equal(rules.evidence.project.exactText, exactText);
  assert.equal(fixture.service.classifyStored(mailbox.mailbox_key, { force: true }).changed, 0);

  fixture.reopen('2026-08-30T02:00:00.000Z');
  const before = fixture.read(id);
  assert.equal(before.source, 'ai');
  assert.equal(before.provider, syntheticAiMeta.provider);
  assert.equal(before.model, syntheticAiMeta.model);
  assert.equal(before.promptVersion, syntheticAiMeta.promptVersion);
  assert.equal(before.analyzedAt, syntheticAiMeta.analyzedAt);
  assert.equal(before.reviewStatus, 'review_required', 'low-confidence AI review is independent of the project');
  assert.equal(before.primaryProjectId, null);
  assert.equal(before.projectResolution, 'unassigned', 'default save and reopen still has no project');
  const observations = frozenAiArtifacts(fixture.store);
  assert.deepEqual(observations.observations.map((row) => [row.observation_type, row.review_status]), [
    ['synthetic-raw-ai-response', 'candidate'], ['precision-classification', 'accepted'],
  ]);
  assert.equal(observations.analysis.length, 1);
  const inputs = replayInputs(fixture, id);
  const oldEvents = fixture.store.getPrecisionEvents(mailbox.id, id);
  const initialChanges = totalChanges(fixture.store);
  const replay = reconcileStoredAiProjectDecision(inputs);
  assert.deepEqual(reconcileStoredAiProjectDecision(inputs), replay);
  assert.deepEqual(reconcileStoredAiProjectDecision({ ...inputs, projects: [...inputs.projects].reverse() }), replay);
  const dottedName = 'İonia Renewal';
  assert.throws(() => reconcileStoredAiProjectDecision({
    ...inputs,
    message: { ...inputs.message, body: `${dottedName} quote.` },
    projects: [{ ...project, aliases: [dottedName.toLowerCase()] }],
  }), /exact source evidence/, 'a normalized match without an exact span cannot be confirmed');
  assert.equal(totalChanges(fixture.store), initialChanges, 'pure frozen replay does not write');
  assert.equal(typeof fixture.service.reconcileStoredAiProject, 'function', 'the explicit selected-row boundary must exist');
  const result = fixture.reconcile(id);
  assert.equal(result.changed, true);
  assert.equal(totalChanges(fixture.store) - initialChanges, 2, 'only the current classification and its history are written');
  assert.deepEqual(frozenAiArtifacts(fixture.store), observations);

  fixture.reopen('2026-08-30T03:00:00.000Z');
  const after = fixture.read(id);
  assert.deepEqual(after, result.classification);
  assert.equal(after.updatedAt, '2026-08-30T02:00:00.000Z');
  assert.deepEqual({ ...after, updatedAt: before.updatedAt }, replay);
  assert.equal(after.primaryProjectId, project.id);
  assert.equal(after.projectKey, 'syn-atlas');
  assert.equal(after.projectName, 'Atlas Systems');
  assert.equal(after.projectResolution, 'confirmed');
  assert.equal(after.reviewStatus, before.reviewStatus);
  assert.deepEqual(after.evidence.project, rules.evidence.project);
  const evidence = after.evidence.project;
  assert.equal(evidence.sourceField, 'body');
  assert.equal(evidence.sourceMessageId, id);
  assert.equal(storedMessage.body.slice(evidence.startOffset, evidence.endOffset), exactText);
  assert.equal(evidence.sourceHash, createHash('sha256').update(storedMessage.body).digest('hex'));
  assert.equal(evidence.normalizationVersion, EVIDENCE_NORMALIZATION_VERSION);
  assert.equal(validateClassificationEvidence(after, storedMessage).ok, true);
  assertSameNonProjectFields(before, after);
  const [newEvent, ...unchangedEvents] = fixture.store.getPrecisionEvents(mailbox.id, id);
  assert.equal(newEvent.primaryProjectId, project.id);
  assert.equal(newEvent.snapshot.analyzedAt, before.analyzedAt);
  assert.deepEqual(unchangedEvents, oldEvents);
  assert.deepEqual(frozenAiArtifacts(fixture.store), observations);

  const stableChanges = totalChanges(fixture.store);
  assert.deepEqual(fixture.reconcile(id), { classification: after, changed: false });
  assert.equal(totalChanges(fixture.store), stableChanges, 'unchanged decisions do not rewrite the row or history');
});

test('unchanged stored AI project preserves its original fingerprint and history', async (t) => {
  const fixture = await storedAiFixture(t);
  const id = 'already-unassigned';
  fixture.addAi({ id, subject: 'Follow-up', body: 'Thank you for the update.' });
  const saved = fixture.read(id);
  assert.equal(saved.projectResolution, 'unassigned');
  assert.notEqual(saved.fingerprint, classificationFingerprint(saved));
  const initialWrites = totalChanges(fixture.store);
  assert.deepEqual(fixture.reconcile(id), { classification: saved, changed: false });
  assert.equal(totalChanges(fixture.store), initialWrites);

  // Older rows can encode a missing candidate as JSON null instead of {}.
  fixture.store.db.prepare('UPDATE precision_classifications SET project_candidate_json = ? WHERE message_id = ?')
    .run(JSON.stringify(null), saved.databaseMessageId);
  fixture.reopen('2026-08-31T01:00:00.000Z');

  const inputs = replayInputs(fixture, id);
  assert.equal(inputs.classification.projectCandidate, null);
  const history = fixture.store.getPrecisionEvents(fixture.mailbox.id, id);
  const writes = totalChanges(fixture.store);
  assert.strictEqual(reconcileStoredAiProjectDecision(inputs), inputs.classification);
  assert.deepEqual(fixture.reconcile(id), { classification: inputs.classification, changed: false });
  assert.equal(totalChanges(fixture.store), writes);
  assert.deepEqual(fixture.store.getPrecisionEvents(fixture.mailbox.id, id), history);
});

test('selected reconciliation abstains on conflicting, weak, archived and quoted-only project signals', async (t) => {
  const fixture = await storedAiFixture(t);
  const { mailbox } = fixture;
  const cases = [
    { id: 'same-target', subject: '[Atlas Renewal] Follow-up', body: 'Atlas Renewal details.', resolution: 'confirmed' },
    { id: 'conflict', subject: '[Boreal Renewal] Follow-up', body: 'Atlas Renewal details.', resolution: 'review_required' },
    { id: 'weak', subject: '[Sample Vendor] Follow-up', body: 'The Atlas RenewalsOnly note is ready.', resolution: 'unassigned' },
    { id: 'quoted', subject: 'Follow-up', body: 'Noted.\n\n-----Original Message-----\nAtlas Renewal details.', resolution: 'unassigned' },
    { id: 'archived', subject: 'Retired Renewal follow-up', body: 'Noted.', resolution: 'unassigned' },
    { id: 'unregistered', subject: '[Sample Vendor] Follow-up', body: 'Sample PoC.', resolution: 'candidate' },
  ];
  for (const { id, subject, body } of cases) fixture.addAi({ id, subject, body }, 0.92);
  const atlas = fixture.register({ name: 'Atlas Systems', aliases: ['Atlas Renewal'] });
  const boreal = fixture.register({ name: 'Boreal Systems', aliases: ['Boreal Renewal'] });
  fixture.register({ name: 'Retired Systems', aliases: ['Retired Renewal'], status: 'archived' });
  const observations = frozenAiArtifacts(fixture.store);
  const expected = new Map();
  for (const { id, resolution } of cases) {
    const inputs = replayInputs(fixture, id);
    const replay = reconcileStoredAiProjectDecision(inputs);
    assert.deepEqual(reconcileStoredAiProjectDecision({ ...inputs, projects: [...inputs.projects].reverse() }), replay, id);
    if (id === 'same-target') {
      assert.throws(() => reconcileStoredAiProjectDecision({ ...inputs, projects: [atlas, atlas] }), /unique registry IDs/);
      assert.throws(() => reconcileStoredAiProjectDecision({ ...inputs, message: null }), /active stored message/);
      assert.equal(replay.evidence.project.exactText, 'Atlas Renewal');
      assert.equal(replay.evidence.project.sourceField, 'subject');
    }
    if (id === 'conflict') {
      assert.equal(inputs.classification.reviewStatus, 'auto');
      assert.equal(replay.reviewStatus, 'review_required');
      assert.ok(replay.reviewReasons.includes('multiple_project_matches'));
      assert.deepEqual(replay.projectCandidate.matches.map(({ projectId, source }) => [projectId, source]), [
        [atlas.id, 'body'], [boreal.id, 'subject'],
      ]);
      const collidingAlias = { ...boreal, aliases: ['Atlas Renewal'] };
      const collision = reconcileStoredAiProjectDecision({ ...inputs, projects: [atlas, collidingAlias] });
      assert.equal(collision.projectResolution, 'review_required');
      assert.equal(collision.primaryProjectId, null);

      const resolvedOnce = reconcileStoredAiProjectDecision({
        ...inputs,
        classification: collision,
        projects: [atlas, { ...boreal, status: 'archived' }],
      });
      assert.equal(resolvedOnce.projectResolution, 'confirmed');
      assert.equal(resolvedOnce.primaryProjectId, atlas.id);
      assert.equal(resolvedOnce.reviewStatus, 'auto', 'resolving a project-only conflict clears review_required');
      assert.deepEqual(resolvedOnce.reviewReasons, inputs.classification.reviewReasons);

      const lowConf = {
        ...collision,
        confidence: { ...collision.confidence, workState: 0.48 },
      };
      const resolvedLowConf = reconcileStoredAiProjectDecision({
        ...inputs,
        classification: lowConf,
        projects: [atlas, { ...boreal, status: 'archived' }],
      });
      assert.equal(resolvedLowConf.projectResolution, 'confirmed');
      assert.equal(resolvedLowConf.reviewStatus, 'review_required', 'low-confidence AI still requires review after conflict clears');
    }
    assert.equal(replay.projectResolution, resolution, id);
    assert.equal(replay.primaryProjectId, resolution === 'confirmed' ? atlas.id : null, id);
    if (resolution === 'unassigned') {
      assert.deepEqual(replay.projectCandidate, {}, id);
      assert.equal(replay.evidence.project, null, id);
    }
    if (resolution === 'candidate') assert.equal(replay.evidence.project.exactText, 'Sample PoC');
    assert.deepEqual(fixture.reconcile(id), {
      classification: replay, changed: replay !== inputs.classification,
    });
    assertSameNonProjectFields(inputs.classification, replay);
    expected.set(id, replay);
  }
  fixture.reopen();
  assert.deepEqual(fixture.store.getPrecisionClassificationMap(mailbox.id), Object.fromEntries(expected));
  assert.deepEqual(frozenAiArtifacts(fixture.store), observations);
});

test('explicit set and clear preserve AI provenance against reconciliation, late AI and WorkLink candidates', async (t) => {
  const fixture = await storedAiFixture(t);
  const { mailbox } = fixture;
  const ids = ['explicit-set', 'explicit-clear', 'conflict', 'unprotected'];
  const late = [];
  for (const id of ids) {
    const accepted = fixture.addAi({ id, from: `${id}@example.com`, subject: '[Atlas Renewal] Follow-up',
      body: id === 'conflict' ? 'Boreal Renewal details.' : 'Atlas Renewal details.' }, 0.92);
    if (id.startsWith('explicit-')) late.push({ ...accepted, rationale: 'Synthetic late AI attempt.' });
  }
  const atlas = fixture.register({ name: 'Atlas Systems', aliases: ['Atlas Renewal'] });
  const boreal = fixture.register({ name: 'Boreal Systems', aliases: ['Boreal Renewal'] });
  const archived = fixture.register({ name: 'Retired Systems', status: 'archived' });
  const other = fixture.store.ensureMailbox({ key: 'other@example.com' });
  const foreign = fixture.store.createProject(other.id, { name: 'Other project' });
  for (const primaryProjectId of [archived.id, foreign.id, 999]) {
    assert.throws(() => fixture.service.correct(mailbox.mailbox_key, 'explicit-set', { primaryProjectId }), /active project in the same mailbox/);
  }

  const clearBefore = fixture.reconcile('explicit-clear').classification;
  assert.equal(clearBefore.primaryProjectId, atlas.id);
  assert.equal(fixture.reconcile('conflict').classification.projectResolution, 'review_required');
  const aiBefore = frozenAiArtifacts(fixture.store);
  const expected = {};
  for (const [id, input, primaryProjectId] of [
    ['explicit-set', { primaryProjectId: boreal.id }, boreal.id],
    ['explicit-clear', { clearProject: true }, null],
  ]) {
    const before = replayInputs(fixture, id);
    const { correction, classification } = fixture.service.correct(mailbox.mailbox_key, id, {
      ...input, reasonCode: `synthetic-${id}`, note: 'Human project decision.', savedAt: '2026-08-30T00:50:00.000Z',
    });
    assert.equal(classification.primaryProjectId, primaryProjectId);
    assert.equal(classification.projectResolution, primaryProjectId ? 'confirmed' : 'unassigned');
    if (!primaryProjectId) assert.deepEqual(classification.projectCandidate, {});
    assert.equal(classification.source, 'user-corrected');
    assert.equal(classification.reviewStatus, 'corrected');
    assert.equal(classification.correctedAt, correction.savedAt);
    assert.equal(classification.confidence.project, 1);
    assert.equal(classification.evidence.project.sourceField, 'user_correction');
    assert.equal(classification.evidence.project.exactText, correction.note);
    assertSameNonProjectFields({ ...before.classification, source: 'user-corrected', correctedAt: correction.savedAt,
      reviewReasons: [...before.classification.reviewReasons, `user:${correction.reasonCode}`] }, classification);
    const modelReplay = reconcileStoredAiProjectDecision({ ...before, correction });
    assert.equal(modelReplay.primaryProjectId, primaryProjectId);
    assert.deepEqual(modelReplay.evidence.project, classification.evidence.project);

    const policy = fixture.store.saveLearningPolicy(mailbox.id, {
      policyKey: `synthetic-competing-${id}`, senderEmail: before.message.from,
      conversationId: before.message.conversationId, subjectTokens: subjectTokens(before.message.subject),
      overrides: { primaryProjectId: atlas.id, projectResolution: 'confirmed' },
    });
    assert.equal(fixture.service.matchingPolicy(mailbox.id, before.message).id, policy.id);
    assert.deepEqual(reconcileStoredAiProjectDecision(replayInputs(fixture, id)), classification);
    assert.deepEqual(fixture.reconcile(id), { classification, changed: false });
    expected[id] = fixture.service.getClassification(mailbox.mailbox_key, id);
  }

  assert.deepEqual(fixture.service.acceptLlmObservations(mailbox.mailbox_key, late, {
    ...syntheticAiMeta, analyzedAt: '2026-08-30T01:15:00.000Z',
  }), { accepted: [], skipped: ids.slice(0, 2).map((messageId) => ({ messageId, reason: 'explicit-correction' })) });
  assert.deepEqual(frozenAiArtifacts(fixture.store), aiBefore);

  const snapshot = {
    workspaceId: 'synthetic-workspace', snapshotId: 'synthetic-snapshot', snapshotHash: 'sha256:synthetic',
    capturedAt: '2026-08-30T01:00:00.000Z', readOnlySource: true, accounts: [], activities: [], finance: [],
    projects: [{ sourceId: 'synthetic-external-id', properties: {
      '프로젝트명(Title)': 'Atlas Renewal', 프로젝트ID: 'SYN-001',
    } }],
  };
  const workLinks = new WorkLinkService({ store: fixture.store, workSystem: createNotionWorkSystem({ snapshot }) });
  const conflict = fixture.read('conflict');
  const refresh = await workLinks.refresh(mailbox.mailbox_key);
  assert.equal(refresh.completeness, 'complete');
  assert.equal(refresh.links.length, ids.length);
  assert.ok(refresh.links.every((link) => link.status === 'candidate' && link.externalId === 'synthetic-external-id'));

  fixture.reopen('2026-08-30T03:00:00.000Z');
  for (const id of ids.slice(0, 2)) {
    assert.deepEqual(fixture.service.getClassification(mailbox.mailbox_key, id), expected[id]);
    assert.deepEqual(fixture.reconcile(id), { classification: expected[id].classification, changed: false });
  }
  assert.deepEqual(fixture.read('conflict'), conflict);
  const candidate = fixture.read('unprotected');
  assert.equal(candidate.primaryProjectId, null);
  assert.equal(candidate.projectResolution, 'candidate');
  assert.equal(candidate.projectCandidate.externalId, 'synthetic-external-id');
  assert.throws(() => fixture.reconcile('unprotected'), /AI-backed classification/);
  assert.deepEqual(fixture.read('unprotected'), candidate);
  assert.deepEqual(frozenAiArtifacts(fixture.store), aiBefore);
});

test('late LLM rejections preserve explicit set and clear while retaining the uncorrected fallback', async (t) => {
  const fixture = await storedAiFixture(t);
  const { mailbox } = fixture;
  const mailboxUser = mailbox.mailbox_key;
  const [set, clear, control] = ['rejected-set', 'rejected-clear', 'rejected-control'];
  const ids = [set, clear, control];
  const atlas = fixture.register({ name: 'Atlas Systems', aliases: ['Atlas Renewal'] });
  const boreal = fixture.register({ name: 'Boreal Systems' });
  for (const id of ids) {
    fixture.addAi({ id, from: `${id}@example.com`, subject: '[Atlas Renewal] Follow-up', body: 'Atlas Renewal details.' }, 0.92);
  }
  assert.equal(fixture.read(clear).primaryProjectId, atlas.id, 'clear removes an existing link');
  for (const [id, input] of [[set, { primaryProjectId: boreal.id }], [clear, { clearProject: true }]]) {
    const { learningPolicy } = fixture.service.correct(mailboxUser, id, { ...input, savedAt: '2026-08-30T00:50:00.000Z' });
    // A policy learned later must not mask or override the stored explicit decision.
    fixture.store.saveLearningPolicy(mailbox.id, {
      ...learningPolicy, savedAt: '2026-08-30T01:30:00.000Z',
      overrides: { primaryProjectId: atlas.id, projectResolution: 'confirmed' },
    });
  }
  const read = (id) => fixture.service.getClassification(mailboxUser, id);
  const correctedBefore = [read(set), read(clear)];
  const controlBefore = read(control);
  assert.equal(controlBefore.classification.source, 'ai');
  assert.equal(controlBefore.correction, null);
  const aiBefore = frozenAiArtifacts(fixture.store);

  fixture.reopen('2026-08-30T02:00:00.000Z');
  const messages = ids.map((id) => fixture.store.getMessage(mailbox.id, id));
  for (const message of messages) {
    assert.equal(fixture.service.rulesClassification(mailboxUser, message).primaryProjectId, atlas.id);
  }
  const rules = t.mock.method(fixture.service, 'rulesClassification');
  const policy = t.mock.method(fixture.service, 'matchingPolicy');
  const { rejected } = parsePrecisionLlmResponse('{"messages":[]}', messages);
  const meta = { ...syntheticAiMeta, analyzedAt: '2026-08-30T02:00:00.000Z' };
  const recorded = fixture.service.recordLlmFailures(mailboxUser, rejected, meta);
  assert.equal(recorded.length, ids.length, 'corrected rows still count as recorded rejections');

  fixture.reopen('2026-08-30T03:00:00.000Z');
  const correctedAfter = [read(set), read(clear)];
  assert.deepEqual(correctedAfter.map(({ classification }) => classification.primaryProjectId), [boreal.id, null],
    'late rejection must not replace the explicit set or clear with the rules project');
  assert.deepEqual(correctedAfter, correctedBefore, 'current classification, provenance and event history are unchanged');
  assert.deepEqual(rules.mock.calls.map(({ arguments: args }) => args[1].id), [control]);
  assert.deepEqual(policy.mock.calls.map(({ arguments: args }) => args[1].id), [control]);

  const controlAfter = read(control);
  assert.equal(controlAfter.classification.primaryProjectId, atlas.id);
  assert.equal(controlAfter.classification.source, 'rules');
  assert.ok(controlAfter.classification.reviewReasons.includes(`llm-failed:${rejected[2].code}`));
  const [fallbackEvent, ...previousEvents] = controlAfter.events;
  assert.equal(fallbackEvent.fingerprint, controlAfter.classification.fingerprint);
  assert.deepEqual(previousEvents, controlBefore.events);
  assert.deepEqual(recorded, [...correctedAfter, controlAfter].map(({ classification }) => classification));

  const { analysis, observations } = frozenAiArtifacts(fixture.store);
  const errorReceipts = analysis.filter((row) => row.cache_key.endsWith('::failed'));
  assert.deepEqual(analysis.filter((row) => !row.cache_key.endsWith('::failed')), aiBefore.analysis);
  assert.deepEqual(observations.filter((row) => row.review_status !== 'rejected'), aiBefore.observations);
  assert.deepEqual(errorReceipts.map((row) => [row.message_id, row.cache_key, row.source, row.error_code, row.error_message]),
    aiBefore.analysis.map((row, i) => [row.message_id, `${row.cache_key}::failed`,
      i === 2 ? 'rules-fallback' : 'ai', rejected[i].code, rejected[i].message]));
  assert.deepEqual(observations.filter((row) => row.review_status === 'rejected').map((row) => [
    row.message_id, row.observation_type, row.source, row.provider, row.model, row.prompt_version,
    JSON.parse(row.value_json), row.created_at,
  ]), aiBefore.analysis.map((row, i) => [row.message_id, 'precision-classification', 'ai',
    meta.provider, meta.model, meta.promptVersion, { code: rejected[i].code }, meta.analyzedAt]));
});

test('selected reconciliation rejects missing, out-of-mailbox, absent classification, rules and deleted rows without writes', async (t) => {
  const fixture = await storedAiFixture(t);
  const { store, service, mailbox, folder } = fixture;
  for (const id of ['no-classification', 'rules-only']) {
    store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id,
      message: graphMessage({ id, subject: 'Follow-up', body: 'Noted.' }) });
  }
  service.classifyOne(mailbox.mailbox_key, 'rules-only');
  fixture.addAi({ id: 'deleted', subject: 'Follow-up', body: 'Noted.' });
  store.markMessageRemoved({ mailboxId: mailbox.id, folderId: folder.id,
    item: normalizeGraphMessage({ id: 'deleted', '@removed': { reason: 'deleted' } }) });
  assert.ok(store.getMessage(mailbox.id, 'deleted').deletedAt);

  const other = store.ensureMailbox({ key: 'other@example.com' });
  const otherFolder = store.ensureFolder({ mailboxId: other.id, graphId: 'inbox', displayName: 'Inbox' });
  seedAcceptedAi(store, service, other, otherFolder, graphMessage({ id: 'other-only', subject: 'Follow-up', body: 'Noted.' }));
  const changes = totalChanges(store);
  const classifications = store.getPrecisionClassificationMap(mailbox.id);
  const otherClassifications = store.getPrecisionClassificationMap(other.id);
  assert.throws(() => service.reconcileStoredAiProject('', 'rules-only'), /explicit mailbox and message ID/);
  assert.throws(() => service.reconcileStoredAiProject(mailbox.mailbox_key, ''), /explicit mailbox and message ID/);
  assert.throws(() => service.reconcileStoredAiProject('unknown@example.com', 'rules-only'), /existing mailbox/);
  for (const id of ['unknown', 'other-only', 'deleted']) {
    assert.throws(() => fixture.reconcile(id), /active stored message/);
  }
  for (const id of ['no-classification', 'rules-only']) {
    assert.throws(() => fixture.reconcile(id), /AI-backed classification/);
  }
  assert.equal(store.getMailbox('unknown@example.com'), null);
  assert.equal(store.getMailbox('me'), null);
  assert.equal(totalChanges(store), changes);
  assert.deepEqual(store.getPrecisionClassificationMap(mailbox.id), classifications);
  assert.deepEqual(store.getPrecisionClassificationMap(other.id), otherClassifications);
});

test('user precision correction survives automated reclassification and restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-correction-'));
  const databasePath = join(directory, 'mail.sqlite');
  try {
    let store = openStore(databasePath);
    seed(store);
    let service = new PrecisionIntelligenceService({ store });
    service.classifyStored('jm@example.com');
    const corrected = service.correct('jm@example.com', 'action-1', {
      workState: 'reference',
      nextActor: 'none',
      priority: 'low',
      clearProject: true,
      reasonCode: 'not-work',
      note: '이 메일은 업무가 아닌 참고용으로 확인함',
    });
    assert.equal(corrected.classification.workState, 'reference');
    assert.equal(corrected.classification.reviewStatus, 'corrected');

    const forced = service.classifyStored('jm@example.com', { force: true });
    assert.equal(forced.processed, 3);
    assert.equal(service.getClassification('jm@example.com', 'action-1').classification.workState, 'reference');
    store.close();

    store = openStore(databasePath);
    service = new PrecisionIntelligenceService({ store });
    const afterRestart = service.getClassification('jm@example.com', 'action-1');
    assert.equal(afterRestart.classification.workState, 'reference');
    assert.equal(afterRestart.correction.reasonCode, 'not-work');
    assert.ok(afterRestart.events.length >= 2);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('intelligent search combines structured filters, FTS evidence, explanation, and deleted exclusion', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-search-'));
  const databasePath = join(directory, 'mail.sqlite');
  const store = openStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { mailbox, folder } = seed(store);
  for (const item of [
    graphMessage({
      id: 'promo-1',
      subject: '견적 계약 웨비나 이벤트',
      body: '이번 주 웨비나 등록 안내입니다. 할인 혜택을 확인하세요. unsubscribe 수신거부',
      from: 'noreply@marketing.example.com',
    }),
    graphMessage({
      id: 'invoice-1',
      subject: '보안 서비스 세금계산서 발행 안내',
      body: '세금계산서가 발행되었습니다. 별도 회신은 필요 없습니다.',
      from: 'billing@example.com',
    }),
    graphMessage({
      id: 'forwarded-1',
      subject: 'Fwd: 오늘까지 제출 요청',
      body: '아래 내용 참고 바랍니다.\n\n---------- Forwarded message ----------\nFrom: old@example.com\nDate: 2026-08-01\nSubject: 제출 요청\n오늘까지 제출 바랍니다.',
    }),
  ]) {
    store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message: item });
  }
  const service = new PrecisionIntelligenceService({
    store,
    now: () => new Date('2026-08-30T01:00:00.000Z'),
  });
  service.classifyStored('jm@example.com');

  const actionSearch = service.search('jm@example.com', '오늘 내가 처리할 견적', { now: new Date('2026-08-30T01:00:00.000Z') });
  assert.equal(actionSearch.results.length, 1);
  assert.equal(actionSearch.results[0].message.id, 'action-1');
  assert.ok(actionSearch.results[0].matchedBecause.length >= 3);

  const waitingSearch = service.search('jm@example.com', '고객 회신 대기');
  assert.equal(waitingSearch.results.length, 1);
  assert.equal(waitingSearch.results[0].message.id, 'waiting-1');

  const commercialSearch = service.search('jm@example.com', '견적 또는 계약');
  assert.equal(commercialSearch.results.some((item) => item.message.id === 'promo-1'), false);
  const securitySearch = service.search('jm@example.com', '보안 관련');
  assert.equal(securitySearch.results.some((item) => item.message.id === 'invoice-1'), false);
  const dueSearch = service.search('jm@example.com', '이번 주 마감');
  assert.equal(dueSearch.results.some((item) => ['promo-1', 'forwarded-1'].includes(item.message.id)), false);
  const forwarded = service.getClassification('jm@example.com', 'forwarded-1').classification;
  assert.equal(forwarded.workState, 'reference');
  assert.equal(forwarded.dueAt, null);

  store.markMessageRemoved({
    mailboxId: mailbox.id,
    folderId: folder.id,
    item: normalizeGraphMessage({ id: 'waiting-1', '@removed': { reason: 'deleted' } }),
  });
  assert.equal(service.search('jm@example.com', '고객 회신 대기').results.length, 0);
});

test('sent folder learns mailbox sender alias and applies it to custom folders', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-alias-'));
  const databasePath = join(directory, 'mail.sqlite');
  const store = openStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const mailbox = store.ensureMailbox({ key: 'me', address: 'me' });
  const sent = store.ensureFolder({ mailboxId: mailbox.id, graphId: 'sent', wellKnownName: 'sentitems', displayName: '보낸 편지함' });
  const custom = store.ensureFolder({ mailboxId: mailbox.id, graphId: 'custom', wellKnownName: '', displayName: '발주 to 파트너' });
  store.upsertNormalizedMessage({
    mailboxId: mailbox.id,
    folderId: sent.id,
    message: graphMessage({ id: 'sent-seed', subject: '보낸 메일', body: '자료 전달드립니다.', from: 'owner@example.com' }),
  });
  store.upsertNormalizedMessage({
    mailboxId: mailbox.id,
    folderId: custom.id,
    message: graphMessage({ id: 'custom-outgoing', subject: '발주 요청', body: '라이선스 발주 부탁드립니다.', from: 'owner@example.com' }),
  });
  assert.deepEqual(store.getMailboxSenderAliases(mailbox.id), ['owner@example.com']);
  const service = new PrecisionIntelligenceService({ store, now: () => new Date('2026-08-30T01:00:00.000Z') });
  const result = service.classifyOne('me', 'custom-outgoing').classification;
  assert.equal(result.workState, 'waiting');
  assert.equal(result.nextActor, 'external_party');
});

test('incident and security search returns strong current-context matches without insurance or generic VPN contracts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-incident-search-'));
  const databasePath = join(directory, 'mail.sqlite');
  const store = openStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
  const inbox = store.ensureFolder({ mailboxId: mailbox.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: '받은 편지함' });
  for (const item of [
    graphMessage({
      id: 'incident-strong',
      subject: '[장애] VPN 서버 접속 오류',
      body: 'VPN 서버 접속 오류 원인을 확인해 주세요.',
      from: 'support@example.com',
    }),
    graphMessage({
      id: 'security-strong',
      subject: '3rd Party Security Consulting / Incident handling 협의',
      body: '보안 관제 범위와 incident handling 지원 방안을 검토해 주세요.',
      from: 'security@example.com',
    }),
    graphMessage({
      id: 'insurance-noise',
      subject: '[KB손해보험] 청약서 송부',
      body: '보안메일 안내와 VPN 관련 보험 약관입니다. 참고 바랍니다.',
      from: 'insurance@example.com',
    }),
    graphMessage({
      id: 'vpn-contract-noise',
      subject: 'VPN 임대 계약 완료',
      body: '계약이 완료되었습니다. 구매시스템에 접속 후 검수 프로세스를 진행해 주시기 바랍니다.',
      from: 'contract@example.com',
    }),
  ]) store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: inbox.id, message: item });
  const service = new PrecisionIntelligenceService({ store, now: () => new Date('2026-08-30T01:00:00.000Z') });
  service.classifyStored('jm@example.com', { force: true });

  const incidentIds = service.search('jm@example.com', '장애', { limit: 5 }).results.map((item) => item.message.id);
  assert.deepEqual(incidentIds, ['incident-strong', 'security-strong']);
  const securityIds = service.search('jm@example.com', '보안', { limit: 5 }).results.map((item) => item.message.id);
  assert.deepEqual(securityIds, ['security-strong', 'incident-strong']);
  assert.equal(securityIds.includes('insurance-noise'), false);
  assert.equal(securityIds.includes('vpn-contract-noise'), false);
});


test('qa-fix7 semantic search finds completed patch tickets and HCI license incidents', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-precision-semantic-search-'));
  const databasePath = join(directory, 'mail.sqlite');
  const store = openStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
  const inbox = store.ensureFolder({ mailboxId: mailbox.id, graphId: 'inbox', wellKnownName: 'inbox', displayName: '받은 편지함' });
  for (const item of [
    graphMessage({
      id: 'patch-ticket-completed',
      subject: 'RE: Request to kernel patch file [Ticket#20260001]',
      body: 'The kernel patch issue has been resolved, so we will proceed to close this ticket.',
      from: 'support@example.com',
    }),
    graphMessage({
      id: 'hci-license-incident',
      subject: '[ITAC] License issue [Ticket#20260002]',
      body: 'The HCI license failed and the virtual machines cannot start. Please check this issue.',
      from: 'support@example.com',
    }),
    graphMessage({
      id: 'hci-license-quotation',
      subject: 'HCI 라이선스 견적',
      body: '내년도 HCI 라이선스 견적서를 전달드립니다.',
      from: 'sales@example.com',
    }),
  ]) store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: inbox.id, message: item });

  const service = new PrecisionIntelligenceService({ store, now: () => new Date('2026-08-30T01:00:00.000Z') });
  service.classifyStored('jm@example.com', { force: true });

  const completed = service.search('jm@example.com', '완료된 패치 티켓', { limit: 5 });
  assert.deepEqual(completed.results.map((item) => item.message.id), ['patch-ticket-completed']);

  const incident = service.search('jm@example.com', 'HCI 라이선스 장애', { limit: 5 });
  assert.deepEqual(incident.results.map((item) => item.message.id), ['hci-license-incident']);
});

test('#99: seven synthetic stored AI missing-link shapes preserve AI and reconcile deterministically', async (t) => {
  const fixture = await storedAiFixture(t);
  const { store, mailbox, service } = fixture;
  const bracketCases = [
    [19, '[North Alias] Update', 'confirmed'],
    [20, 'RE: ［  NORTH   ALIAS ］ Update', 'confirmed'],
    [28, '[North Alias invoice] Update', 'unassigned'],
    [29, '[North Alias] [South Alias] Update', 'review_required'],
  ];
  for (const [row, subject] of bracketCases) {
    const id = `shape-${row}`;
    fixture.addAi({ id, subject, body: 'Details attached.' }, 0.92);
    const previous = fixture.read(id);
    const legacy = { ...previous, projectResolution: 'candidate', projectCandidate: {
      source: 'subject-bracket', label: 'Synthetic legacy tag', confidence: 0.72,
    } };
    store.savePrecisionClassification(mailbox.id, id, { ...legacy, fingerprint: classificationFingerprint(legacy) });
  }
  fixture.addAi({ id: 'shape-21', subject: 'Synthetic status update', body: 'Details attached.', conversationId: 'north-thread' }, 0.92);
  fixture.addAi({ id: 'shape-22', subject: 'Synthetic status update', body: 'S/N: XZ-123456' }, 0.92);
  fixture.addAi({ id: 'shape-23', subject: 'Synthetic status update', body: 'Details attached.', conversationId: 'mixed-thread' }, 0.92);
  for (const row of [21, 22, 23]) assert.equal(fixture.read(`shape-${row}`).projectResolution, 'unassigned');

  const north = fixture.register({ name: 'North Platform', aliases: ['North Alias'] });
  const south = fixture.register({ name: 'South Platform', aliases: ['South Alias'] });
  for (const [id, alias, conversationId] of [
    ['north-anchor', 'North Alias', 'north-thread'],
    ['mixed-north', 'North Alias', 'mixed-thread'],
    ['mixed-south', 'South Alias', 'mixed-thread'],
  ]) fixture.addAi({ id, subject: `[${alias}] Update`, body: 'Serial number: XZ-123456', conversationId }, 0.92);
  const artifacts = frozenAiArtifacts(store);

  for (const [row, , resolution] of bracketCases) {
    const id = `shape-${row}`;
    const before = fixture.read(id);
    assert.equal(before.primaryProjectId, null);
    assert.equal(before.projectCandidate.source, 'subject-bracket');
    assert.deepEqual(service.classifyOne(mailbox.mailbox_key, id).classification, before);
    const { classification } = fixture.reconcile(id);
    assert.equal(classification.projectResolution, resolution);
    assert.equal(classification.primaryProjectId, resolution === 'confirmed' ? north.id : null);
    assertSameNonProjectFields(before, classification);
    if (resolution === 'confirmed') assert.equal(validateClassificationEvidence(
      classification, store.getMessage(mailbox.id, id)).ok, true);
    assert.equal(fixture.reconcile(id).changed, false);
  }

  for (const [row, resolution, source] of [
    [21, 'candidate', 'thread'], [22, 'candidate', 'serial'], [23, 'review_required', undefined],
  ]) {
    const id = `shape-${row}`;
    const before = fixture.read(id);
    assert.equal(before.primaryProjectId, null);
    const options = { propagate: true, serialPeerIds: row === 22 ? ['north-anchor'] : [] };
    const { classification } = service.reconcileStoredAiProject(mailbox.mailbox_key, id, options);
    assert.equal(classification.projectResolution, resolution);
    assert.equal(classification.primaryProjectId, null);
    assert.equal(classification.projectCandidate.source, source);
    if (source) {
      assert.equal(classification.projectCandidate.sourceEvidence.sourceMessageId, 'north-anchor');
      assert.equal(classification.projectCandidate.projectId, north.id);
    } else {
      assert.deepEqual(classification.projectCandidate.matches.map(({ projectId }) => projectId), [north.id, south.id]);
    }
    assertSameNonProjectFields(before, classification);
    assert.equal(service.reconcileStoredAiProject(mailbox.mailbox_key, id, options).changed, false);
  }
  const manual = service.correct(mailbox.mailbox_key, 'shape-21', {
    clearProject: true, reasonCode: 'synthetic-manual-clear', savedAt: '2026-08-30T00:50:00.000Z',
  }).classification;
  assert.deepEqual(service.reconcileStoredAiProject(mailbox.mailbox_key, 'shape-21', { propagate: true }),
    { classification: manual, changed: false });
  assert.deepEqual(frozenAiArtifacts(store), artifacts);
});

test('#97: sync previews, registers missing Notion keys and keeps bindings through key drift', async (t) => {
  const fixture = await storedAiFixture(t);
  const { mailbox, store } = fixture;
  const existing = fixture.register({ name: 'Existing Project', projectKey: '11111111222233334444555555555555',
    aliases: ['Existing Alias'], createdBy: 'import' });
  const snapshot = [
    { sourceId: '11111111-2222-3333-4444-555555555555', projectKey: 'SYN-001', name: 'External Name' },
    { sourceId: '22222222-2222-3333-4444-555555555555', projectKey: 'SYN-002', name: 'New Project' },
  ];
  const sync = (rows, options) => fixture.service.syncNotionProjectKeys(mailbox.mailbox_key, rows, options);
  const before = totalChanges(store);
  assert.deepEqual(sync(snapshot).projects.map(({ action }) => action), ['update_key', 'create']);
  assert.equal(totalChanges(store), before);
  assert.equal(sync(snapshot, { apply: true }).applied, true);
  assert.deepEqual(store.getProject(mailbox.id, existing.id).aliases, ['Existing Alias']);
  assert.equal(store.getProject(mailbox.id, existing.id).name, 'Existing Project');
  assert.equal(store.getProject(mailbox.id, existing.id).projectKey, 'syn-001');
  fixture.reopen();
  assert.deepEqual(sync(snapshot).projects.map(({ action }) => action), ['bind', 'bind']);
  const drift = [{ ...snapshot[0], projectKey: 'SYN-003' }, snapshot[1]];
  assert.equal(sync(drift, { apply: true }).projects[0].projectId, existing.id);
  assert.equal(fixture.store.getProject(mailbox.id, existing.id).projectKey, 'syn-003');
  assert.throws(() => sync([{ ...snapshot[0], projectKey: 'SYN-002' }], { apply: true }), /Conflicting/);
  assert.throws(() => sync([snapshot[0], { ...snapshot[1], projectKey: 'syn-001' }], { apply: true }), /Ambiguous/);
  assert.equal(fixture.store.getProject(mailbox.id, existing.id).projectKey, 'syn-003');
  const manual = fixture.register({ name: 'Manual Project', projectKey: 'manual-key' });
  const manualPage = { sourceId: '33333333-2222-3333-4444-555555555555', projectKey: 'MANUAL-KEY',
    name: 'External Name for Manual Project' };
  assert.equal(sync([manualPage], { apply: true }).projects[0].projectId, manual.id);
  assert.throws(() => sync([{ ...manualPage, projectKey: 'new-manual-key' }], { apply: true }), /user-owned/);
  assert.equal(fixture.store.getProject(mailbox.id, manual.id).projectKey, 'manual-key');
  assert.throws(() => sync([{ ...snapshot[0], projectKey: snapshot[1].sourceId }, snapshot[1]]), /Ambiguous/);
  const uuidKey = '44444444-2222-3333-4444-555555555555';
  const compactUuidKey = uuidKey.replace(/-/g, '');
  const changesBeforeUuid = totalChanges(fixture.store);
  const countBeforeUuid = fixture.store.listProjects(mailbox.id, { includeArchived: true }).length;
  assert.throws(() => sync([
    { sourceId: '55555555-2222-3333-4444-555555555555', projectKey: uuidKey, name: 'UUID Hyphen' },
    { sourceId: '66666666-2222-3333-4444-555555555555', projectKey: compactUuidKey, name: 'UUID Compact' },
  ], { apply: true }), /Ambiguous/);
  assert.equal(totalChanges(fixture.store), changesBeforeUuid);
  assert.equal(fixture.store.listProjects(mailbox.id, { includeArchived: true }).length, countBeforeUuid);
  fixture.register({ name: 'Existing UUID Form', projectKey: uuidKey, createdBy: 'import' });
  assert.throws(() => sync([
    { sourceId: '66666666-2222-3333-4444-555555555555', projectKey: compactUuidKey, name: 'Dup Compact' },
  ], { apply: true }), /Ambiguous/);
});

test('#97: propagation rejects cross-mailbox and quoted serials and abstains on a conflicting thread', async (t) => {
  const fixture = await storedAiFixture(t);
  const { service, mailbox, store } = fixture;
  fixture.register({ name: 'North Platform' });
  fixture.register({ name: 'South Platform' });
  fixture.addAi({ id: 'anchor', subject: '[North Platform] Shipment update',
    body: 'Serial number: XJ-123456', conversationId: 'shared-thread' }, 0.92);
  fixture.addAi({ id: 'direct-conflict', subject: '[South Platform] Shipment update',
    body: 'Shipment is ready.', conversationId: 'shared-thread' }, 0.92);
  const foreign = store.ensureMailbox({ key: 'foreign@example.com' });
  const folder = store.ensureFolder({ mailboxId: foreign.id, graphId: 'inbox', displayName: 'Inbox' });
  service.createProject(foreign.mailbox_key, { name: 'North Platform' }, { reclassify: false });
  seedAcceptedAi(store, service, foreign, folder, graphMessage({
    id: 'foreign-anchor', subject: '[North Platform] Shipment update', body: 'S/N: XJ-123456',
  }), 0.92);
  fixture.addAi({ id: 'target', subject: 'Shipment status update', body: 'S/N: XJ-123456' }, 0.92);
  fixture.addAi({ id: 'quoted-target', subject: 'Shipment status update',
    body: 'Received.\n\n-----Original Message-----\nS/N: XJ-123456' }, 0.92);
  const decisions = [
    ['target', ['foreign-anchor'], 'unassigned'],
    ['quoted-target', ['anchor'], 'unassigned'],
    ['direct-conflict', [], 'review_required'],
  ];
  for (const [id, serialPeerIds, resolution] of decisions) {
    const { classification } = service.reconcileStoredAiProject(mailbox.mailbox_key, id, {
      propagate: true, serialPeerIds,
    });
    assert.equal(classification.primaryProjectId, null);
    assert.equal(classification.projectResolution, resolution);
  }
});

test('G-03: SQLite preserves a structured deadline without a primary due date', async (t) => {
  const fixture = await storedAiFixture(t);
  const { mailbox, folder, store } = fixture;
  const item = graphMessage({
    id: 'supplier-quote-validity',
    body: '공급견적 유효기간: 2026-12-28\n견적서를 보내주세요.',
  });
  store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message: item });
  const message = store.getMessage(mailbox.id, item.graphId);
  const classification = classifyMessage(message, { now: syntheticAiMeta.analyzedAt });

  assert.equal(classification.dueAt, null);
  assert.equal(classification.deadlines.length, 1);
  assert.equal(classification.deadlines[0].kind, 'supplier_quote_validity');
  assert.equal(validateClassificationEvidence(classification, message).ok, true);

  store.savePrecisionClassification(mailbox.id, item.graphId, classification);
  fixture.reopen();
  const saved = fixture.store.getPrecisionClassification(mailbox.id, item.graphId);
  assert.equal(saved.dueAt, null);
  assert.deepEqual(saved.deadlines, classification.deadlines);
  assert.equal(validateClassificationEvidence(saved, message).ok, true);
});

test('G-03: corrected primary due fields retain extracted deadlines across SQLite reopen', async (t) => {
  const fixture = await storedAiFixture(t);
  const { mailbox, folder, store, service } = fixture;
  const item = graphMessage({
    id: 'due-correction',
    body: '견적서를 보내주세요.\n공급견적 유효기간: 2026-12-28\n기존 계약 만료일: 2027-01-31',
  });
  store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message: item });
  const original = service.classifyOne(mailbox.mailbox_key, item.graphId).classification;
  assert.equal(original.deadlines.length, 2);

  const overrides = { dueText: '2026-12-23', dueAt: '2026-12-23T09:00:00.000Z', duePrecision: 'date' };
  const { classification } = service.correct(mailbox.mailbox_key, item.graphId, overrides);
  assert.deepEqual(classification.deadlines, original.deadlines);
  fixture.reopen();
  const saved = fixture.store.getPrecisionClassification(mailbox.id, item.graphId);
  assert.deepEqual(saved.deadlines, original.deadlines);
  for (const [field, value] of Object.entries(overrides)) assert.equal(saved[field], value);
  assert.equal(saved.evidence.due.sourceField, 'user_correction');
});

test('#135 retries provider errors and keeps AI projects through rule and work-link refresh', async t => {
  const f = await storedAiFixture(t);
  const { store, service, mailbox, folder } = f;
  const project = f.register({ name: 'Meridian Migration' });
  const subject = 'Meridian cutover checklist';
  for (const id of ['early', 'target', 'later']) {
    const receivedDateTime = { early: '2026-08-10', target: '2026-08-11', later: '2026-08-12' }[id] + 'T00:00:00Z';
    const message = graphMessage({ id, subject, body: subject, conversationId: 'thread', receivedDateTime });
    store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message });
  }
  const message = store.getMessage(mailbox.id, 'target');
  assert.deepEqual(store.earlierForClassification(mailbox.id, message).map(m => m.id), ['early']);
  service.recordLlmFailures(mailbox.mailbox_key, [{ messageId: 'target', code: 'OAUTH_PROVIDER_NOT_AUTHENTICATED' }], syntheticAiMeta);
  const pending = () => store.listLlmCandidates(mailbox.id, syntheticAiMeta).some(m => m.id === 'target');
  assert.equal(pending(), true);
  const raw = JSON.stringify({ messages: [{
    id: 'target', workState: 'reference', nextActor: 'none', priority: 'low', confidence: 0.95,
    evidence: subject, project: { decision: 'existing', id: project.id, confidence: 0.96, evidence: subject },
  }] });
  const { accepted } = parsePrecisionLlmResponse(raw, [message], [project]);
  service.acceptLlmObservations(mailbox.mailbox_key, accepted, syntheticAiMeta);
  assert.equal(pending(), false);
  service.classifyOne(mailbox.mailbox_key, 'target', { refreshProjects: true });
  f.reconcile('target');
  assert.equal(f.read('target').primaryProjectId, project.id);
  assert.ok(store.isProtectedWorkLinkProjection(f.read('target')));
  assert.ok(validateClassificationEvidence(f.read('target'), message).ok);
});

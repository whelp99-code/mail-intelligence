import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { PrecisionIntelligenceService } from '../src/application/precision-intelligence.js';
import {
  LEARNING_MATCH_THRESHOLD,
  MAX_GENERALIZED_MESSAGES,
  learningScore,
  policyFromCorrection,
} from '../src/domain/correction-generalization.js';
import { normalizeGraphMessage } from '../src/domain/mail-normalizer.js';
import { SQLiteMailStore } from '../src/storage/sqlite-store.js';

const SENDER = 'desk@vendor.example';

function address(value) {
  return { emailAddress: { address: value, name: value } };
}

function graphMessage({
  id,
  subject,
  from = SENDER,
  conversationId = `conversation-${id}`,
  to = ['jm@example.com'],
  cc = [],
  bcc = [],
  replyTo = [],
} = {}) {
  return normalizeGraphMessage({
    id,
    changeKey: `change-${id}`,
    conversationId,
    internetMessageId: `<${id}@example.com>`,
    subject,
    from: { emailAddress: { address: from, name: '발신자' } },
    toRecipients: to.map(address),
    ccRecipients: cc.map(address),
    bccRecipients: bcc.map(address),
    replyTo: replyTo.map(address),
    receivedDateTime: '2026-09-27T00:00:00.000Z',
    sentDateTime: '2026-09-27T00:00:00.000Z',
    createdDateTime: '2026-09-27T00:00:00.000Z',
    lastModifiedDateTime: '2026-09-27T00:00:00.000Z',
    importance: 'normal',
    isRead: false,
    isDraft: false,
    hasAttachments: false,
    bodyPreview: '본문',
    body: { contentType: 'text', content: '본문' },
    webLink: `https://outlook.office.com/mail/${id}`,
    parentFolderId: 'inbox',
  });
}

function openStore(databasePath) {
  return new SQLiteMailStore({
    databasePath,
    migrationsDir: resolve('migrations'),
    now: () => '2026-09-28T01:00:00.000Z',
  });
}

test('sender-scope policy matches every subject from that sender only', () => {
  const policy = {
    active: true,
    scope: 'sender',
    senderEmail: SENDER,
    subjectTokens: [],
    conversationId: '',
  };
  const subjects = ['추석 인사', '전혀 다른 제목', ''];
  for (const subject of subjects) {
    const score = learningScore({
      from: SENDER,
      subject,
      conversationId: `thread-${subject}`,
    }, policy);
    assert.equal(score, 6);
    assert.ok(score >= LEARNING_MATCH_THRESHOLD);
  }
  assert.equal(learningScore({
    from: 'other@example.com',
    subject: '추석 인사',
    conversationId: 'thread-other',
  }, policy), 0);
});

test('subject-scope overlap score is unchanged when scope is subject or omitted', () => {
  const policy = {
    active: true,
    scope: 'subject',
    senderEmail: 'vendor@example.com',
    conversationId: 'thread-a',
    subjectTokens: ['gs인증', '기능정리'],
  };
  const similar = {
    from: 'vendor@example.com',
    conversationId: 'thread-b',
    subject: '재송부 GS인증 기능정리 요청',
  };
  assert.equal(learningScore(similar, policy), 4);
  assert.equal(learningScore(similar, { ...policy, scope: undefined }), 4);
  assert.equal(learningScore({
    from: 'vendor@example.com',
    conversationId: 'thread-a',
    subject: '다른 제목',
  }, policy), 20);
  assert.equal(learningScore({
    from: 'vendor@example.com',
    conversationId: 'thread-c',
    subject: '추석 인사',
  }, policy), 0);
});

test('policyFromCorrection always emits subject scope', () => {
  const built = policyFromCorrection({
    id: 'source-mail',
    from: SENDER,
    subject: 'GS인증 기능정리 요청',
    conversationId: 'thread-source',
  }, {
    overrides: { priority: 'high' },
    reasonCode: 'mine',
  });
  assert.equal(built.scope, 'subject');
  assert.deepEqual(built.subjectTokens, ['gs인증', '기능정리', '요청']);
});

test('migrations 019 and 020 default existing policies and revisions to subject scope', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(readFileSync(new URL('../migrations/014_precision_learning_policies.sql', import.meta.url), 'utf8'));
    db.prepare(`
      INSERT INTO precision_learning_policies(
        mailbox_id, policy_key, sender_email, overrides_json, source_graph_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(1, 'legacy-key', SENDER, '{"priority":"low"}', 'legacy-mail', 't0', 't0');
    db.exec(readFileSync(new URL('../migrations/019_learning_policy_scope.sql', import.meta.url), 'utf8'));
    db.exec(`INSERT INTO precision_learning_policy_events
      (policy_id, mailbox_id, policy_version, overrides_json, source_graph_id, saved_at)
      VALUES (1, 1, 1, '{}', 'legacy-mail', 't0')`);
    db.exec(readFileSync(new URL('../migrations/020_learning_policy_event_scope.sql', import.meta.url), 'utf8'));
    assert.equal(db.prepare('SELECT scope FROM precision_learning_policy_events').get().scope, 'subject');
    assert.equal(db.prepare('SELECT scope FROM precision_learning_policies').get().scope, 'subject');
  } finally {
    db.close();
  }
});

test('changing scope preserves each policy revision and audit payload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-policy-history-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const policy = { policyKey: 'same-key', senderEmail: SENDER, overrides: { priority: 'low' }, sourceGraphId: 'mail' };
    store.saveLearningPolicy(mailbox.id, policy);
    store.saveLearningPolicy(mailbox.id, { ...policy, scope: 'sender' });
    const expected = [[1, 'subject'], [2, 'sender']];
    const events = store.db.prepare('SELECT policy_version, scope FROM precision_learning_policy_events ORDER BY id').all();
    assert.deepEqual(events.map(row => [row.policy_version, row.scope]), expected);
    const audits = store.db.prepare('SELECT payload_json FROM audit_events WHERE event_type = \'precision.learning_policy.saved\' ORDER BY id').all();
    assert.deepEqual(audits.map(row => {
      const { version, scope } = JSON.parse(row.payload_json);
      return [version, scope];
    }), expected);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('saveLearningPolicy rejects sender scope that carries subject tokens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    assert.throws(() => store.saveLearningPolicy(mailbox.id, {
      policyKey: `${SENDER}|scope:sender`,
      senderEmail: SENDER,
      scope: 'sender',
      subjectTokens: ['ticket'],
      overrides: { priority: 'low' },
      sourceGraphId: 'source-mail',
    }), /cannot carry subject tokens/);
    assert.equal(store.listLearningPolicies(mailbox.id).length, 0);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('saveLearningPolicy persists sender scope and defaults omitted scope to subject', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const senderPolicy = store.saveLearningPolicy(mailbox.id, {
      policyKey: `${SENDER}|scope:sender`,
      senderEmail: SENDER,
      scope: 'sender',
      subjectTokens: [],
      overrides: { priority: 'low' },
      sourceGraphId: 'source-mail',
    });
    const subjectPolicy = store.saveLearningPolicy(mailbox.id, {
      policyKey: 'other@example.com|alpha',
      senderEmail: 'other@example.com',
      subjectTokens: ['alpha', 'beta'],
      overrides: { priority: 'high' },
      sourceGraphId: 'other-mail',
    });
    assert.equal(senderPolicy.scope, 'sender');
    assert.deepEqual(senderPolicy.subjectTokens, []);
    assert.equal(subjectPolicy.scope, 'subject');
    const listed = store.listLearningPolicies(mailbox.id);
    assert.equal(listed.find((item) => item.policyKey === senderPolicy.policyKey).scope, 'sender');
    assert.equal(listed.find((item) => item.policyKey === subjectPolicy.policyKey).scope, 'subject');
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('sender-scope policy reclassifies every sender and recipient mail except explicit corrections', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const folder = store.ensureFolder({
      mailboxId: mailbox.id,
      graphId: 'inbox',
      wellKnownName: 'inbox',
      displayName: 'Inbox',
    });
    const project = store.createProject(mailbox.id, { name: '기술지원' });
    const candidate = {
      projectId: project.id,
      projectKey: project.projectKey,
      name: project.name,
      source: 'sender-scope',
      confidence: 1,
    };
    const sourceId = 'source-mail';
    const correctedId = 'explicit-mail';
    const otherId = 'other-sender';
    const addressedId = 'addressed-past-cap';
    const bulkIds = Array.from({ length: MAX_GENERALIZED_MESSAGES + 1 }, (_, index) => (
      `bulk-${String(index).padStart(2, '0')}`
    ));
    const rows = [
      graphMessage({ id: sourceId, subject: '원본 문의' }),
      graphMessage({ id: correctedId, subject: '직접 보정된 메일' }),
      ...bulkIds.map((id, index) => graphMessage({
        id,
        subject: `무관 제목 ${index}`,
        conversationId: `bulk-thread-${index}`,
      })),
      graphMessage({
        id: otherId,
        subject: '무관 제목 0',
        from: 'other@example.com',
      }),
      graphMessage({
        id: addressedId,
        from: 'owner@example.com',
        subject: '상한 뒤의 수신 메일',
        to: [SENDER],
        conversationId: 'addressed-past-cap',
      }),
    ];
    for (const message of rows) {
      store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message });
    }
    store.savePrecisionCorrection(mailbox.id, correctedId, {
      overrides: { priority: 'low' },
      reasonCode: 'explicit',
      savedAt: '2026-09-28T01:00:00.000Z',
    });
    const policy = store.saveLearningPolicy(mailbox.id, {
      policyKey: `${SENDER}|scope:sender`,
      senderEmail: SENDER,
      scope: 'sender',
      subjectTokens: [],
      overrides: {
        primaryProjectId: project.id,
        projectResolution: 'confirmed',
        projectCandidate: candidate,
      },
      reasonCode: 'sender-scope',
      sourceGraphId: sourceId,
    });
    const service = new PrecisionIntelligenceService({
      store,
      now: () => new Date('2026-09-28T01:00:00.000Z'),
    });
    const source = store.getMessage(mailbox.id, sourceId);
    const generalized = service.applyPolicyToSimilar('jm@example.com', mailbox.id, source, policy, null);
    assert.equal(generalized.applied.length, bulkIds.length + 1);
    assert.ok(generalized.applied.length > MAX_GENERALIZED_MESSAGES);
    assert.equal(generalized.applied.includes(addressedId), true);
    assert.equal(generalized.applied.includes(sourceId), false);
    assert.equal(generalized.applied.includes(correctedId), false);
    assert.equal(generalized.applied.includes(otherId), false);
    assert.deepEqual(generalized.skippedExplicit, [correctedId]);
    assert.equal(generalized.truncated, false);

    const applied = store.getPrecisionClassification(mailbox.id, generalized.applied[0]);
    assert.equal(applied.primaryProjectId, project.id);
    assert.equal(applied.projectResolution, 'confirmed');
    assert.deepEqual(applied.projectCandidate, candidate);
    assert.equal(applied.source, 'hybrid');
    assert.equal(bulkIds.every((id) => generalized.applied.includes(id)), true);
    assert.equal(store.getPrecisionClassification(mailbox.id, addressedId).primaryProjectId, project.id);
    assert.equal(store.getPrecisionClassification(mailbox.id, correctedId), null);
    assert.equal(store.getPrecisionClassification(mailbox.id, otherId), null);

    store.upsertNormalizedMessage({
      mailboxId: mailbox.id,
      folderId: folder.id,
      message: graphMessage({ id: 'future-mail', subject: '나중 메일', conversationId: 'future-thread' }),
    });
    const future = service.classifyOne('jm@example.com', 'future-mail').classification;
    assert.equal(future.primaryProjectId, project.id);
    assert.equal(future.projectResolution, 'confirmed');
    assert.deepEqual(future.projectCandidate, candidate);
    assert.equal(future.source, 'hybrid');
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function participant(addressValue) {
  return { emailAddress: { address: addressValue, name: '상대' } };
}

test('sender-scope policy matches mail addressed to that sender, including cc and bcc', () => {
  const policy = {
    active: true,
    scope: 'sender',
    senderEmail: 'Desk@Vendor.example',
    subjectTokens: [],
  };
  const addressed = {
    from: 'owner@example.com',
    subject: '전혀 다른 제목',
    toRecipients: [participant(SENDER)],
  };
  const copied = {
    from: 'owner@example.com',
    subject: '참조만 있는 메일',
    toRecipients: [participant('owner@example.com')],
    ccRecipients: [participant('Desk@Vendor.example')],
  };
  const hidden = {
    from: 'third@example.com',
    subject: '숨은 참조',
    bccRecipients: [participant(SENDER)],
  };
  assert.equal(learningScore(addressed, policy), 6);
  assert.ok(learningScore(addressed, policy) >= LEARNING_MATCH_THRESHOLD);
  assert.equal(learningScore(copied, policy), 6);
  assert.equal(learningScore(hidden, policy), 6);
  assert.equal(learningScore({
    from: 'owner@example.com',
    subject: '회신 주소만',
    replyTo: [participant(SENDER)],
    toRecipients: [participant('owner@example.com')],
  }, policy), 0);
  assert.equal(learningScore({
    from: 'other@example.com',
    subject: '다른 주소',
    toRecipients: [participant('notdesk@vendor.example')],
    ccRecipients: [participant('elsewhere@example.com')],
  }, policy), 0);
  assert.equal(learningScore(copied, {
    ...policy,
    scope: 'subject',
    subjectTokens: ['없는토큰', '또다른토큰'],
  }), 0);
});

test('listMessageIdsByRecipientEmail returns to, cc, and bcc but not reply-to or other addresses', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const folder = store.ensureFolder({
      mailboxId: mailbox.id,
      graphId: 'inbox',
      wellKnownName: 'inbox',
      displayName: 'Inbox',
    });
    const rows = [
      graphMessage({ id: 'to-mail', from: 'owner@example.com', subject: '받는 사람', to: [SENDER] }),
      graphMessage({
        id: 'cc-mail', from: 'owner@example.com', subject: '참조', to: ['owner@example.com'], cc: [SENDER],
      }),
      graphMessage({
        id: 'bcc-mail', from: 'third@example.com', subject: '숨은 참조', to: ['owner@example.com'], bcc: [SENDER],
      }),
      graphMessage({
        id: 'reply-mail',
        from: 'owner@example.com',
        subject: '회신 주소',
        to: ['owner@example.com'],
        replyTo: [SENDER],
      }),
      graphMessage({
        id: 'other-mail', from: 'other@example.com', subject: '무관', to: ['elsewhere@example.com'],
      }),
    ];
    for (const message of rows) {
      store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message });
    }
    assert.deepEqual(
      store.listMessageIdsByRecipientEmail(mailbox.id, 'Desk@Vendor.example').sort(),
      ['bcc-mail', 'cc-mail', 'to-mail'],
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('sender-scope generalization reclassifies mail addressed to the policy address', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const folder = store.ensureFolder({
      mailboxId: mailbox.id,
      graphId: 'sent',
      wellKnownName: 'sentitems',
      displayName: 'Sent Items',
    });
    const project = store.createProject(mailbox.id, { name: '기술지원' });
    const candidate = {
      projectId: project.id,
      projectKey: project.projectKey,
      name: project.name,
      source: 'sender-scope',
      confidence: 1,
    };
    const rows = [
      graphMessage({ id: 'source-mail', subject: '보낸 원본', to: ['owner@example.com'] }),
      graphMessage({ id: 'to-mail', from: 'owner@example.com', subject: '문의 회신', to: [SENDER] }),
      graphMessage({
        id: 'cc-mail',
        from: 'third@example.com',
        subject: '참조 논의',
        to: ['owner@example.com'],
        cc: [SENDER],
      }),
      graphMessage({
        id: 'bcc-mail',
        from: 'fourth@example.com',
        subject: '숨은 참조 논의',
        to: ['owner@example.com'],
        bcc: [SENDER],
      }),
      graphMessage({
        id: 'corrected-mail',
        from: 'owner@example.com',
        subject: '직접 보정',
        to: [SENDER],
      }),
      graphMessage({
        id: 'other-mail', from: 'other@example.com', subject: '무관', to: ['elsewhere@example.com'],
      }),
    ];
    for (const message of rows) {
      store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message });
    }
    store.savePrecisionCorrection(mailbox.id, 'corrected-mail', {
      overrides: { priority: 'low' },
      reasonCode: 'explicit',
      savedAt: '2026-09-28T01:00:00.000Z',
    });
    const policy = store.saveLearningPolicy(mailbox.id, {
      policyKey: `${SENDER}|scope:sender`,
      senderEmail: SENDER,
      scope: 'sender',
      subjectTokens: [],
      overrides: {
        primaryProjectId: project.id,
        projectResolution: 'confirmed',
        projectCandidate: candidate,
      },
      reasonCode: 'sender-scope',
      sourceGraphId: 'source-mail',
    });
    const service = new PrecisionIntelligenceService({
      store,
      now: () => new Date('2026-09-28T01:00:00.000Z'),
    });
    const generalized = service.applyPolicyToSimilar(
      'jm@example.com',
      mailbox.id,
      store.getMessage(mailbox.id, 'source-mail'),
      policy,
      null,
    );
    assert.deepEqual(generalized.applied.sort(), ['bcc-mail', 'cc-mail', 'to-mail']);
    assert.deepEqual(generalized.skippedExplicit, ['corrected-mail']);
    assert.equal(generalized.truncated, false);
    const copied = store.getPrecisionClassification(mailbox.id, 'cc-mail');
    assert.equal(copied.primaryProjectId, project.id);
    assert.equal(copied.projectResolution, 'confirmed');
    assert.deepEqual(copied.projectCandidate, candidate);
    assert.equal(copied.source, 'hybrid');
    assert.equal(store.getPrecisionClassification(mailbox.id, 'corrected-mail'), null);
    assert.equal(store.getPrecisionClassification(mailbox.id, 'other-mail'), null);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a correction keeps an existing sender-scope policy, and only an explicit save narrows it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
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
      message: graphMessage({ id: 'source-mail', subject: 'GS인증 기능정리 요청', conversationId: 'thread-source' }),
    });
    const stored = store.getMessage(mailbox.id, 'source-mail');
    const built = policyFromCorrection(stored, { overrides: { priority: 'high' }, reasonCode: 'later' });
    store.saveLearningPolicy(mailbox.id, {
      ...built,
      scope: 'sender',
      subjectTokens: [],
      subjectTemplate: '',
      overrides: { priority: 'low' },
    });
    const service = new PrecisionIntelligenceService({
      store,
      now: () => new Date('2026-09-28T01:00:00.000Z'),
    });
    const corrected = service.correct('jm@example.com', 'source-mail', {
      priority: 'high',
      reasonCode: 'later',
      savedAt: '2026-09-28T01:02:00.000Z',
    });
    assert.equal(corrected.learningPolicy.scope, 'sender');
    assert.deepEqual(corrected.learningPolicy.subjectTokens, []);
    assert.equal(corrected.learningPolicy.overrides.priority, 'high');
    assert.equal(corrected.learningPolicy.policyVersion, 2);
    const narrowed = store.saveLearningPolicy(mailbox.id, built);
    assert.equal(narrowed.scope, 'subject');
    assert.deepEqual(narrowed.subjectTokens, built.subjectTokens);
    assert.equal(narrowed.policyVersion, 3);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('narrowing a sender-scope policy reclassifies recipient mail under the new scope', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const folder = store.ensureFolder({
      mailboxId: mailbox.id,
      graphId: 'inbox',
      wellKnownName: 'inbox',
      displayName: 'Inbox',
    });
    const project = store.createProject(mailbox.id, { name: '기술지원' });
    const rows = [
      graphMessage({ id: 'source-mail', subject: '보낸 원본', to: ['owner@example.com'] }),
      graphMessage({
        id: 'cc-mail',
        from: 'owner@example.com',
        subject: '전혀 다른 수신 제목',
        to: ['owner@example.com'],
        cc: [SENDER],
      }),
    ];
    for (const message of rows) {
      store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message });
    }
    const wide = store.saveLearningPolicy(mailbox.id, {
      policyKey: `${SENDER}|scope:sender`,
      senderEmail: SENDER,
      scope: 'sender',
      subjectTokens: [],
      overrides: {
        primaryProjectId: project.id,
        projectResolution: 'confirmed',
        projectCandidate: {
          projectId: project.id,
          projectKey: project.projectKey,
          name: project.name,
          source: 'sender-scope',
          confidence: 1,
        },
      },
      sourceGraphId: 'source-mail',
    });
    const service = new PrecisionIntelligenceService({
      store,
      now: () => new Date('2026-09-28T01:00:00.000Z'),
    });
    assert.equal(service.classifyOne('jm@example.com', 'cc-mail').classification.primaryProjectId, project.id);
    const narrow = store.saveLearningPolicy(mailbox.id, {
      policyKey: wide.policyKey,
      senderEmail: SENDER,
      scope: 'subject',
      subjectTokens: ['없는토큰', '다른토큰'],
      overrides: { priority: 'low' },
      sourceGraphId: 'source-mail',
    });
    const generalized = service.applyPolicyToSimilar(
      'jm@example.com',
      mailbox.id,
      store.getMessage(mailbox.id, 'source-mail'),
      narrow,
      wide,
    );
    assert.equal(generalized.applied.includes('cc-mail'), true);
    assert.equal(store.getPrecisionClassification(mailbox.id, 'cc-mail').primaryProjectId, null);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('narrowing a sender-scope policy reclassifies every previously matched mail', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const folder = store.ensureFolder({
      mailboxId: mailbox.id,
      graphId: 'inbox',
      wellKnownName: 'inbox',
      displayName: 'Inbox',
    });
    const project = store.createProject(mailbox.id, { name: '\uAE30\uC220\uC9C0\uC6D0' });
    const fromIds = Array.from({ length: 160 }, (_, index) => `from-${index}`);
    const addressedIds = Array.from({ length: 50 }, (_, index) => `addressed-${index}`);
    const rows = [
      graphMessage({ id: 'source-mail', subject: '\uBCF4\uB0B8 \uC6D0\uBCF8', to: ['owner@example.com'] }),
      ...fromIds.map((id) => graphMessage({
        id,
        subject: `\uBC1C\uC2E0 ${id}`,
        to: ['owner@example.com'],
        conversationId: `from-${id}`,
      })),
      ...addressedIds.map((id) => graphMessage({
        id,
        from: 'owner@example.com',
        subject: `\uC218\uC2E0 ${id}`,
        to: [SENDER],
        conversationId: `addressed-${id}`,
      })),
    ];
    for (const message of rows) {
      store.upsertNormalizedMessage({ mailboxId: mailbox.id, folderId: folder.id, message });
    }
    const wide = store.saveLearningPolicy(mailbox.id, {
      policyKey: `${SENDER}|scope:sender`,
      senderEmail: SENDER,
      scope: 'sender',
      subjectTokens: [],
      overrides: {
        primaryProjectId: project.id,
        projectResolution: 'confirmed',
        projectCandidate: {
          projectId: project.id,
          projectKey: project.projectKey,
          name: project.name,
          source: 'sender-scope',
          confidence: 1,
        },
      },
      sourceGraphId: 'source-mail',
    });
    const service = new PrecisionIntelligenceService({
      store,
      now: () => new Date('2026-09-28T01:00:00.000Z'),
    });
    const widened = service.applyPolicyToSimilar(
      'jm@example.com',
      mailbox.id,
      store.getMessage(mailbox.id, 'source-mail'),
      wide,
      null,
    );
    const expected = [...fromIds, ...addressedIds].sort();
    assert.deepEqual(widened.applied.sort(), expected);
    const narrow = store.saveLearningPolicy(mailbox.id, {
      policyKey: wide.policyKey,
      senderEmail: SENDER,
      scope: 'subject',
      subjectTokens: ['\uC5C6\uB294\uD1A0\uD070', '\uB2E4\uB978\uD1A0\uD070'],
      overrides: { priority: 'low' },
      sourceGraphId: 'source-mail',
    });
    const narrowed = service.applyPolicyToSimilar(
      'jm@example.com',
      mailbox.id,
      store.getMessage(mailbox.id, 'source-mail'),
      narrow,
      wide,
    );
    assert.deepEqual(narrowed.applied.sort(), expected);
    assert.equal(narrowed.truncated, false);
    assert.ok(expected.length > MAX_GENERALIZED_MESSAGES);
    assert.ok(expected.length > 200);
    for (const id of expected) {
      assert.equal(store.getPrecisionClassification(mailbox.id, id).primaryProjectId, null);
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('subject-scope generalization still stops at the generalization limit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-intelligence-sender-scope-'));
  const store = openStore(join(directory, 'mail.sqlite'));
  try {
    const mailbox = store.ensureMailbox({ key: 'jm@example.com', address: 'jm@example.com' });
    const folder = store.ensureFolder({
      mailboxId: mailbox.id,
      graphId: 'inbox',
      wellKnownName: 'inbox',
      displayName: 'Inbox',
    });
    const ids = Array.from({ length: MAX_GENERALIZED_MESSAGES + 2 }, (_, index) => `subject-${index}`);
    for (const id of ids) {
      store.upsertNormalizedMessage({
        mailboxId: mailbox.id,
        folderId: folder.id,
        message: graphMessage({
          id,
          subject: 'GS인증 기능정리 요청',
          conversationId: `subject-thread-${id}`,
        }),
      });
    }
    const policy = store.saveLearningPolicy(mailbox.id, {
      policyKey: `${SENDER}|gs인증 기능정리 요청`,
      senderEmail: SENDER,
      scope: 'subject',
      subjectTokens: ['gs인증', '기능정리', '요청'],
      overrides: { priority: 'high' },
      sourceGraphId: ids[0],
    });
    const service = new PrecisionIntelligenceService({
      store,
      now: () => new Date('2026-09-28T01:00:00.000Z'),
    });
    const generalized = service.applyPolicyToSimilar(
      'jm@example.com',
      mailbox.id,
      store.getMessage(mailbox.id, ids[0]),
      policy,
      null,
    );
    assert.equal(generalized.applied.length, MAX_GENERALIZED_MESSAGES);
    assert.equal(generalized.truncated, true);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

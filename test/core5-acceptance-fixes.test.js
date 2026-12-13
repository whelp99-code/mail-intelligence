import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyMessage, extractDeadlines, extractDue, resolveProject } from '../src/domain/precision-classifier.js';
import { matchMessageToMasters } from '../src/application/work-links.js';
import { CwosMailCandidateWriter } from '../src/adapters/cwos-mail-candidate-writer.js';

const RENEWAL_BODY = [
  '안녕하세요, (주)합성한빛테크 IT인프라팀 김도현 과장입니다.',
  '당사 성수 본사(SITE-A-SEONGSU)에 운영 중인 Sangfor NGAF-M5400 2식 연간 유지보수 리뉴얼([BLRO-SYNTH-2026-S1]) 견적서 및 서비스레터 회신을 요청드립니다.',
  '- 고객사: (주)합성한빛테크',
  '- 대상 현장: 성수 본사 (판교 R&D센터 건과는 별도 계약)',
  '- 기존 계약 만료일: 2027-01-31',
  '- 라이선스 만료일: 2027-02-15',
  '- 공급견적 유효기간: 2026-12-28',
  '- 입찰 마감: 2026-12-22 15:00까지 견적서 및 서비스레터 회신 부탁드립니다.',
].join('\n');

test('G-03: multi-deadline email never merges date from one line with time from another line', () => {
  const ref = '2026-12-13T01:00:00Z';
  const deadlines = extractDeadlines(RENEWAL_BODY, ref);
  assert.equal(deadlines.length, 4);
  assert.deepEqual(
    deadlines.map((d) => [d.kind, d.dueText]),
    [
      ['contract_expiry', '2027-01-31'],
      ['license_expiry', '2027-02-15'],
      ['supplier_quote_validity', '2026-12-28'],
      ['bid_deadline', '2026-12-22 15:00'],
    ],
  );
  const due = extractDue(RENEWAL_BODY, ref);
  assert.equal(due.dueText, '2026-12-22 15:00');
  assert.equal(due.duePrecision, 'exact');
  assert.notEqual(due.dueText, '2027-01-31 15:00');
});

test('G-03: negation clause does not mis-match excluded site in resolveProject or matchMessageToMasters', () => {
  const projects = [
    { id: 1, projectKey: 'blro-synth-2026-s1', name: '(주)합성한빛테크 성수 본사 NGAF-M5400 리뉴얼', aliases: ['BLRO-SYNTH-2026-S1', '성수 본사'], status: 'active' },
    { id: 2, projectKey: 'blro-synth-2026-s2', name: '(주)합성한빛테크 판교 R&D센터 NGAF-M5400 리뉴얼', aliases: ['BLRO-SYNTH-2026-S2', '판교 R&D센터'], status: 'active' },
  ];
  const msg = {
    id: 'msg-synth-blro-s1-001',
    subject: '[BLRO-SYNTH-2026-S1] (주)합성한빛테크 성수 본사 NGAF-M5400 리뉴얼 견적 및 서비스레터 요청',
    body: RENEWAL_BODY,
    receivedAt: '2026-12-13T01:00:00Z',
    from: 'kim.dh@hanbit-synth.example',
  };
  const resolved = resolveProject(msg, projects);
  assert.equal(resolved.projectResolution, 'confirmed');
  assert.equal(resolved.primaryProjectId, 1);

  const cls = classifyMessage(msg, { projects, now: '2026-12-13T02:00:00Z', mailboxAddress: 'ops@blro-synth.example' });
  assert.equal(cls.dueText, '2026-12-22 15:00');
  assert.equal(cls.deadlines.length, 4);
  assert.equal(cls.projectResolution, 'confirmed');
  assert.equal(cls.primaryProjectId, 1);

  // Unregistered renewal email produces a project candidate instead of unassigned
  const unreg = resolveProject(msg, []);
  assert.equal(unreg.projectResolution, 'candidate');
  assert.match(unreg.projectCandidate.label, /리뉴얼/);

  // Work-links master matching excludes negated site
  const hits = matchMessageToMasters(msg, [
    { objectType: 'engagement', system: 'cwos', externalId: 'eng-blro-synth-s2', name: '판교 R&D센터 NGAF-M5400 리뉴얼', aliases: ['판교 R&D센터'] },
  ]);
  assert.equal(hits.length, 0);
});

test('G-01: CwosMailCandidateWriter forwards optional non-sensitive metadata when provided', async () => {
  const calls = [];
  const writer = new CwosMailCandidateWriter({
    baseUrl: 'http://127.0.0.1:4315',
    apiKey: 'fixture-writer-key-0123456789abcdef',
    workspaceId: '11111111-2222-4333-8444-555555555555',
    principalId: 'mail-writer-01',
    mailbox: 'ops@blro-synth.example',
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      return Response.json({
        runtimeVersion: 10,
        candidate: {
          id: `mail-candidate-${'b'.repeat(64)}`,
          ...body,
          status: 'CANDIDATE',
          confirmed: false,
          freshness: 'producer_unverified',
          createdByPrincipalId: 'mail-writer-01',
          createdAt: '2026-12-13T01:00:00Z',
          version: 1,
        },
      }, { status: 201 });
    },
  });
  await writer.create({
    workspaceId: '11111111-2222-4333-8444-555555555555',
    source: { messageId: 'msg-1', revision: 'v1', receivedAt: '2026-12-13T01:00:00Z', observedAt: '2026-12-13T02:00:00Z' },
    message: { id: 'msg-1', subject: '리뉴얼 요청', body: '본문' },
    expectedVersion: 9,
    assertCurrent() {},
    metadata: {
      senderCompany: '(주)합성한빛테크',
      summary: '성수 본사 NGAF-M5400 리뉴얼 견적 요청',
      receivedAt: '2026-12-13T01:00:00Z',
      evidenceUrl: 'https://outlook.office.com/mail/id/msg-1',
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].senderCompany, '(주)합성한빛테크');
  assert.equal(calls[0].summary, '성수 본사 NGAF-M5400 리뉴얼 견적 요청');
  assert.equal(calls[0].receivedAt, '2026-12-13T01:00:00Z');
  assert.equal(calls[0].evidenceUrl, 'https://outlook.office.com/mail/id/msg-1');
  assert.equal(calls[0].body, undefined);
});

test('G-03: an exclusion on the next line does not negate a project mention', () => {
  const projects = [{ id: 1, name: '성수 본사' }];
  const positive = '성수 본사 유지보수 요청입니다';
  const exclusion = '다른 제품은 제외해 주세요';
  assert.equal(resolveProject({ body: `${positive}\r\n${exclusion}` }, projects).primaryProjectId, 1);
  assert.equal(resolveProject({ body: '성수 본사 건과는 별도 계약' }, projects).primaryProjectId, null);
});

test('G-03: a dotted email domain remains matchable within its body clause', () => {
  const masters = [{ objectType: 'account', externalId: 'vendor', name: '공급업체', primaryEmail: 'ops@vendor.example' }];
  const hits = matchMessageToMasters({ body: '담당자는 ops@vendor.example 입니다. 다른 업체는 제외합니다.' }, masters);
  assert.deepEqual(hits.map((hit) => hit.evidence), [[{ kind: 'term', term: 'vendor.example', field: 'body' }]]);
  assert.deepEqual(matchMessageToMasters({ body: 'ops@vendor.example 건과는 별도 계약입니다.' }, masters), []);
});

test('G-03: explicit response deadline takes precedence over expiry metadata', () => {
  const reference = '2026-12-13T01:00:00Z';
  for (const [request, expected] of [
    ['2026-12-22까지 견적서를 보내주세요.', '2026-12-22'],
    ['내일까지 견적서를 보내주세요.', '내일'],
  ]) {
    const body = [request, '기존 계약 만료일: 2027-01-31', '라이선스 만료일: 2027-02-15'].join('\n');
    assert.equal(extractDue(body, reference).dueText, expected);
    const classification = classifyMessage({ id: 'response-due', body, receivedAt: reference });
    assert.equal(classification.dueText, expected);
    assert.deepEqual(classification.deadlines.map(({ dueText }) => dueText), [expected, '2027-01-31', '2027-02-15']);
  }
});

test('G-03: comma-separated exclusions only apply to their own work-link clause', () => {
  const masters = [{ objectType: 'engagement', externalId: 'hq', name: '성수 본사' }];
  for (const name of ['성수 본사', '성수본사']) {
    const hits = matchMessageToMasters({ body: `${name} 건은 진행하고, 판교 센터는 제외합니다.` }, masters);
    assert.deepEqual(hits.map(({ externalId }) => externalId), ['hq']);
    assert.deepEqual(matchMessageToMasters({ body: `${name} 건은 제외합니다, 판교 센터 건은 진행합니다.` }, masters), []);
  }
});

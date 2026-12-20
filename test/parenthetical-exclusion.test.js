import assert from 'node:assert/strict';
import test from 'node:test';
import { matchMessageToMasters } from '../src/application/work-links.js';
import { hideExcludedMentions } from '../src/domain/parenthetical-exclusion.js';
import { resolveProject } from '../src/domain/precision-classifier.js';

const projects = [
  { id: 11, name: '성수 본사', status: 'active', aliases: [] },
  { id: 22, name: '판교 센터', status: 'active', aliases: [] },
];
const masters = [
  { objectType: 'engagement', externalId: 'pangyo', name: '판교 센터' },
  { objectType: 'engagement', externalId: 'seongsu', name: '성수 본사' },
];
const aliasProjects = [
  { id: 11, name: '성수 본사', status: 'active', aliases: ['성수HQ'] },
  { id: 22, name: '판교 센터', status: 'active', aliases: [] },
];
const aliasMasters = [
  { objectType: 'engagement', externalId: 'pangyo', name: '판교 센터' },
  { objectType: 'engagement', externalId: 'seongsu', name: '성수 본사', aliases: ['성수HQ'] },
];

function decision(message, projectList, masterList) {
  const resolved = resolveProject(message, projectList);
  const hits = matchMessageToMasters(message, masterList);
  return {
    primary: resolved.primaryProjectId,
    resolution: resolved.projectResolution,
    link: hits[0]?.externalId || null,
  };
}

test('a different registered project inside the parenthesis is hidden and the one before stays', () => {
  const message = { subject: '견적', body: '성수 본사 (판교 센터 건과는 별도 계약) 견적서를 보내주세요.' };
  assert.deepEqual(decision(message, projects, masters), {
    primary: 11,
    resolution: 'confirmed',
    link: 'seongsu',
  });
});

test('an attached particle still hides only the different project inside the parenthesis', () => {
  const message = { body: '성수 본사 (판교 센터는 제외) 견적서를 보내주세요.' };
  assert.deepEqual(decision(message, projects, masters), {
    primary: 11,
    resolution: 'confirmed',
    link: 'seongsu',
  });
});

test('origin/main outcome stays when a word sits before a bare exclusion parenthesis', () => {
  const message = { body: '대상 성수 본사 (제외) 견적서를 보내주세요.' };
  assert.deepEqual(decision(message, aliasProjects, aliasMasters), {
    primary: null,
    resolution: 'unassigned',
    link: null,
  });
});

test('origin/main outcome stays when the parenthesis excludes the same project by alias', () => {
  const message = { body: '성수 본사 (성수HQ 제외) 견적서를 보내주세요.' };
  assert.deepEqual(decision(message, aliasProjects, aliasMasters), {
    primary: null,
    resolution: 'unassigned',
    link: null,
  });
});

test('origin/main outcome stays when the parenthesis excludes the same project by name', () => {
  const message = { body: '성수 본사 (성수 본사 건과는 별도) 관련 문의 아닙니다.' };
  assert.deepEqual(decision(message, aliasProjects, aliasMasters), {
    primary: null,
    resolution: 'unassigned',
    link: null,
  });
});

test('origin/main outcome stays for a bare self-exclusion parenthesis', () => {
  for (const body of ['성수 본사 (제외)', '성수 본사 (건과는 별도 계약)', '성수 본사 (성수 본사 제외)']) {
    assert.deepEqual(decision({ body }, projects, masters), {
      primary: null,
      resolution: 'unassigned',
      link: null,
    }, body);
  }
});

test('origin/main outcome stays when the other project is not registered for that call', () => {
  const body = '성수 본사 (판교 센터 건과는 별도 계약) 견적서를 보내주세요.';
  assert.deepEqual(decision({ body }, [projects[0]], [masters[1]]), {
    primary: null,
    resolution: 'unassigned',
    link: null,
  });
});

test('origin/main outcome stays for negation without a different-project parenthesis', () => {
  assert.equal(resolveProject({ body: '성수 본사 건과는 별도 계약' }, projects).primaryProjectId, null);
  assert.equal(resolveProject({ body: '판교 센터는 제외합니다.' }, [projects[1]]).primaryProjectId, null);
  assert.equal(decision({ body: '성수 본사 건과는 별도 계약입니다.' }, projects, masters).link, null);
  assert.equal(decision({ body: '성수본사 건은 제외합니다.' }, [projects[0]], [masters[1]]).link, null);
});

test('origin/main outcome stays for a note that names no project', () => {
  assert.deepEqual(decision({ body: '성수 본사 견적 회신 부탁 (별도 첨부 참고)' }, projects, masters), {
    primary: null,
    resolution: 'unassigned',
    link: null,
  });
  assert.deepEqual(decision({ body: '성수 본사 및 판교 센터 (별도 참고 없음) 둘 다 회신 부탁드립니다.' }, projects, masters), {
    primary: null,
    resolution: 'unassigned',
    link: null,
  });
});

test('origin/main outcome stays when the mark is inside a person name', () => {
  assert.deepEqual(decision({ body: '회신 부탁드립니다. (김별도 경유, 성수 본사 견적)' }, projects, masters), {
    primary: 11,
    resolution: 'confirmed',
    link: 'seongsu',
  });
});

test('a packed different project inside the parenthesis is hidden', () => {
  const message = { body: '성수 본사 (판교센터 건과는 별도 계약) 견적서를 보내주세요.' };
  assert.deepEqual(decision(message, projects, masters), {
    primary: 11,
    resolution: 'confirmed',
    link: 'seongsu',
  });
});

test('a parenthesis that lists several sites or starts with other words is left as written', () => {
  const identities = [{ id: 11, names: ['성수 본사'] }, { id: 22, names: ['판교 센터'] }, { id: 33, names: ['부산 지점'] }];
  for (const text of ['성수 본사 (판교 센터, 부산 지점 제외) 견적', '성수 본사 (판교 센터와 부산 지점은 별도) 견적', '성수 본사 (이번 판교 센터 제외) 견적']) {
    assert.equal(hideExcludedMentions(text, identities), text);
  }
});

test('a packed name outside an excluding parenthesis keeps the origin/main outcome', () => {
  const message = { body: '성수본사 견적서를 보내주세요.' };
  assert.deepEqual(decision(message, projects, masters), { primary: null, resolution: 'unassigned', link: 'seongsu' });
});

test('a subject parenthesis hides the different project and keeps the one before it', () => {
  const message = {
    subject: '성수 본사 (판교 센터 건과는 별도 계약) 견적',
    body: '회신 부탁드립니다.',
  };
  assert.deepEqual(decision(message, projects, masters), {
    primary: 11,
    resolution: 'confirmed',
    link: 'seongsu',
  });
});

test('an emoji before a different-project parenthesis does not shift the hidden span', () => {
  const message = { body: '🔥 성수 본사 (판교 센터 건과는 별도 계약) 견적서를 보내주세요.' };
  assert.deepEqual(decision(message, projects, masters), {
    primary: 11,
    resolution: 'confirmed',
    link: 'seongsu',
  });
});

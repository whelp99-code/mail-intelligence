import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertMutationAllowed,
  delegatedScopesForSafety,
  getSafetyPolicy,
  MutationDisabledError,
  normalizeLoopbackHost,
  normalizePort,
  UnsafeListenHostError
} from '../src/safety.js';

test('v1.2.2 safety policy is strictly read-only', () => {
  const policy = getSafetyPolicy();
  assert.equal(policy.mode, 'read-only');
  assert.equal(policy.policyVersion, 'read-only-v1.2.2');
  for (const [capability, enabled] of Object.entries(policy.capabilities)) {
    assert.equal(enabled, false, `${capability} must be disabled`);
  }
});

test('live safety policy requires the exact external AI opt-in', () => {
  for (const flag of [undefined, '0', 'true', 'yes', 'on', ' 1 ']) {
    const policy = getSafetyPolicy({ MAIL_INTELLIGENCE_ALLOW_EXTERNAL_AI: flag });
    assert.equal(policy.allowExternalAi, false);
  }

  const policy = getSafetyPolicy({ MAIL_INTELLIGENCE_ALLOW_EXTERNAL_AI: '1' });
  assert.equal(policy.allowExternalAi, true);
  assert.equal(policy.mode, 'read-only');
  assert.equal(Object.values(policy.capabilities).some(Boolean), false);
});

test('Graph delegated consent contains read scope and excludes mutation scopes', () => {
  const scopes = delegatedScopesForSafety(getSafetyPolicy({}), {}).split(/\s+/);
  assert.ok(scopes.includes('Mail.Read'));
  assert.ok(!scopes.includes('Mail.Send'));
  assert.ok(!scopes.includes('Mail.ReadWrite'));
  assert.equal(scopes.includes('Calendars.ReadBasic'), false);
  assert.ok(scopes.includes('Calendars.Read'));
  assert.ok(!scopes.includes('Calendars.ReadWrite'));
});

test('calendar reader flag adds delegated Calendars.ReadBasic without write scopes', () => {
  const policy = getSafetyPolicy({});
  const enabled = delegatedScopesForSafety(policy, { MAIL_INTELLIGENCE_JARVIS_CALENDAR_READER_ENABLED: '1' }).split(/\s+/);
  assert.ok(enabled.includes('Calendars.ReadBasic'));
  assert.ok(enabled.includes('Calendars.Read'));
  assert.equal(enabled.includes('Calendars.ReadWrite'), false);
  assert.equal(enabled.includes('Calendars.ReadBasic.All'), false);
  const ignored = delegatedScopesForSafety(policy, { MAIL_INTELLIGENCE_JARVIS_CALENDAR_READER_ENABLED: 'true' });
  assert.equal(ignored.includes('Calendars.ReadBasic'), false);
  assert.ok(ignored.includes('Calendars.Read'));
  assert.equal(
    delegatedScopesForSafety(policy).includes('Calendars.ReadBasic'),
    String(process.env.MAIL_INTELLIGENCE_JARVIS_CALENDAR_READER_ENABLED || '') === '1',
    'omitted env must follow process.env, matching the server authorize/token/refresh/graphConsent call',
  );
});

test('mutation assertion fails closed with a stable error contract', () => {
  assert.throws(
    () => assertMutationAllowed('mailSend'),
    (error) => {
      assert.ok(error instanceof MutationDisabledError);
      assert.equal(error.statusCode, 403);
      assert.equal(error.code, 'MUTATION_DISABLED');
      assert.equal(error.capability, 'mailSend');
      return true;
    }
  );
});

test('listen host and port fail closed outside the local boundary', () => {
  assert.equal(normalizeLoopbackHost('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeLoopbackHost('LOCALHOST'), 'localhost');
  assert.equal(normalizeLoopbackHost('::1'), '::1');
  assert.throws(
    () => normalizeLoopbackHost('0.0.0.0'),
    (error) => error instanceof UnsafeListenHostError && error.code === 'LISTEN_HOST_NOT_LOOPBACK'
  );
  assert.equal(normalizePort('3010'), 3010);
  assert.equal(normalizePort('0'), 0);
  assert.throws(() => normalizePort('70000'), (error) => error.code === 'PORT_INVALID');
});

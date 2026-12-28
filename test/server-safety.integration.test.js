import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

let port;
let baseUrl;
const accessKey = 'integration-access-key-0123456789abcdef';
let server;
let output = '';
let dataDir;

async function availablePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const selectedPort = typeof address === 'object' && address ? address.port : 0;
      probe.close((error) => {
        if (error) reject(error);
        else resolve(selectedPort);
      });
    });
  });
}

async function stopServer() {
  if (!server || server.exitCode != null || server.signalCode != null) return;
  const exited = new Promise((resolve) => server.once('exit', resolve));
  server.kill('SIGTERM');
  const graceful = await Promise.race([
    exited.then(() => true),
    delay(2_000).then(() => false),
  ]);
  if (!graceful && server.exitCode == null && server.signalCode == null) {
    server.kill('SIGKILL');
    await Promise.race([exited, delay(1_000)]);
  }
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await delay(100);
  }
  throw new Error(`Server did not become healthy. Output: ${output}`);
}

async function json(response) {
  return response.json().catch(() => ({}));
}

function basicAuthorization(key = accessKey) {
  return `Basic ${Buffer.from(`mailintelligence:${key}`, 'utf8').toString('base64')}`;
}

async function authenticatedCookie() {
  const response = await fetch(`${baseUrl}/`, {
    headers: { Authorization: basicAuthorization() }
  });
  assert.equal(response.status, 200);
  const cookie = (response.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /^mi_session=/);
  return cookie;
}

async function startServer(key = accessKey) {
  output = '';
  server = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      MAIL_INTELLIGENCE_HOST: '127.0.0.1',
      MAIL_INTELLIGENCE_DATA_DIR: dataDir,
      MAIL_INTELLIGENCE_ACCESS_KEY: key,
      MAIL_INTELLIGENCE_ALLOW_SEND: '0',
      MAIL_INTELLIGENCE_ALLOW_MAIL_MUTATIONS: '0',
      MAIL_INTELLIGENCE_ALLOW_DATA_PLANE: '0',
      MAIL_INTELLIGENCE_ALLOW_EXTERNAL_AI: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (chunk) => { output += chunk.toString(); });
  server.stderr.on('data', (chunk) => { output += chunk.toString(); });
  await waitForHealth();
}

test.before(async () => {
  port = await availablePort();
  baseUrl = `http://127.0.0.1:${port}`;
  dataDir = await mkdtemp(join(tmpdir(), 'mail-intelligence-test-'));
  await startServer();
});

test.after(async () => {
  await stopServer();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test('공개 health에는 비밀 설정을 노출하지 않는다', async () => {
  const response = await fetch(`${baseUrl}/api/health`);
  const body = await json(response);

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.capabilities.send, false);
  assert.equal('tenantId' in body, false);
  assert.equal('clientId' in body, false);
});

test('the disabled external AI gate rejects classification even with provider consent', async () => {
  const cookie = await authenticatedCookie();
  const session = await json(await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } }));
  const headers = {
    Cookie: cookie,
    Origin: baseUrl,
    'Content-Type': 'application/json',
    'X-CSRF-Token': session.csrfToken,
    'X-Mail-Intelligence-Request': '1',
  };
  const config = await fetch(`${baseUrl}/api/outlook/config`, {
    method: 'POST', headers,
    body: JSON.stringify({ aiProvider: 'xai-grok-oauth', aiDataPolicyAccepted: true, persist: false }),
  });
  assert.equal(config.status, 200);
  const response = await fetch(`${baseUrl}/api/intelligence/classify-llm`, {
    method: 'POST', headers, body: '{}',
  });
  assert.equal(response.status, 403);
  assert.equal((await json(response)).code, 'EXTERNAL_AI_DISABLED');
  assert.equal((await json(await fetch(`${baseUrl}/api/health`))).capabilities.externalAi, false);
});

test('OAuth 오류 설명은 HTML로 실행되지 않도록 이스케이프한다', async () => {
  const response = await fetch(`${baseUrl}/auth/callback?error_description=${encodeURIComponent('<script>alert(1)</script>')}`);
  const body = await response.text();

  assert.equal(response.status, 400);
  assert.doesNotMatch(body, /<script>/i);
  assert.match(body, /&lt;script&gt;/i);
});

test('업무 API는 브라우저 세션 없이 접근할 수 없다', async () => {
  const response = await fetch(`${baseUrl}/api/outlook/config`);
  const body = await json(response);

  assert.equal(response.status, 401);
  assert.equal(body.code, 'ACCESS_REQUIRED');
});

test('루트 화면은 접근키가 없으면 Basic 인증을 요구한다', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate') || '', /Basic realm="Mail Intelligence"/);
});

test('올바른 접근키로만 HttpOnly SameSite 세션을 발급한다', async () => {
  const invalid = await fetch(`${baseUrl}/`, {
    headers: { Authorization: basicAuthorization('wrong-access-key') }
  });
  assert.equal(invalid.status, 401);

  const response = await fetch(`${baseUrl}/`, {
    headers: { Authorization: basicAuthorization() }
  });
  const cookie = response.headers.get('set-cookie') || '';

  assert.equal(response.status, 200);
  assert.match(cookie, /mi_session=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.match(cookie, /Max-Age=2592000/);
});

function sessionRows() {
  const db = new DatabaseSync(join(dataDir, 'mail-intelligence.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT token_hash, csrf_token, created_at, access_key_binding FROM browser_sessions').all();
  } finally {
    db.close();
  }
}

test('접근키 세션은 SQLite에 해시만 저장되고 재시작 후에도 유지되며 접근키를 바꾸면 무효화된다', async () => {
  const cookie = await authenticatedCookie();
  const token = decodeURIComponent(cookie.slice('mi_session='.length));
  await assert.rejects(access(join(dataDir, '.mail-intelligence-sessions.json')), { code: 'ENOENT' });
  const stored = JSON.stringify(sessionRows());
  assert.equal(stored.includes(token), false);
  assert.match(stored, /token_hash/);

  await stopServer();
  await startServer();
  const restored = await fetch(`${baseUrl}/api/outlook/config`, { headers: { Cookie: cookie } });
  assert.equal(restored.status, 200);

  await stopServer();
  await startServer('rotated-access-key-0123456789abcdefghij');
  const rotated = await fetch(`${baseUrl}/api/outlook/config`, { headers: { Cookie: cookie } });
  assert.equal(rotated.status, 401);

  await stopServer();
  await startServer();
});

test('HTTPS 프록시 요청의 세션 쿠키만 Secure를 가진다', async () => {
  const plain = await fetch(`${baseUrl}/`, { headers: { Authorization: basicAuthorization() } });
  assert.doesNotMatch(plain.headers.get('set-cookie') || '', /Secure/i);

  const secure = await fetch(`${baseUrl}/`, {
    headers: { Authorization: basicAuthorization(), 'X-Forwarded-Proto': 'https' },
  });
  const cookie = secure.headers.get('set-cookie') || '';
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.match(cookie, /Max-Age=2592000/);
});

test('루프백 HTTPS 프록시의 https Origin만 변경을 통과한다', async () => {
  const cookie = await authenticatedCookie();
  const host = new URL(baseUrl).host;
  const common = {
    Cookie: cookie,
    'X-Mail-Intelligence-Request': '1',
    'Content-Type': 'application/json',
  };
  const allowed = await fetch(`${baseUrl}/api/outlook/config`, {
    method: 'POST',
    headers: { ...common, Origin: `https://${host}`, 'X-Forwarded-Proto': 'https' },
    body: '{}',
  });
  const allowedBody = await allowed.json();
  assert.notEqual(allowedBody.code, 'ORIGIN_REJECTED');

  const missingProto = await fetch(`${baseUrl}/api/outlook/config`, {
    method: 'POST',
    headers: { ...common, Origin: `https://${host}` },
    body: '{}',
  });
  const missingBody = await missingProto.json();
  assert.equal(missingProto.status, 403);
  assert.equal(missingBody.code, 'ORIGIN_REJECTED');

  const otherHost = await fetch(`${baseUrl}/api/outlook/config`, {
    method: 'POST',
    headers: { ...common, Origin: 'https://attacker.invalid', 'X-Forwarded-Proto': 'https' },
    body: '{}',
  });
  const otherBody = await otherHost.json();
  assert.equal(otherHost.status, 403);
  assert.equal(otherBody.code, 'ORIGIN_REJECTED');

  const session = await json(await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } }));
  const mutation = {
    ...common,
    Origin: `https://${host}`,
    'X-Forwarded-Proto': 'https',
    'X-CSRF-Token': session.csrfToken,
  };
  const handled = await fetch(`${baseUrl}/api/messages/handled-elsewhere`, {
    method: 'POST',
    headers: mutation,
    body: JSON.stringify({ messageId: 'missing-message', channel: 'phone' }),
  });
  const handledBody = await json(handled);
  assert.notEqual(handledBody.code, 'ORIGIN_REJECTED');

  const created = await fetch(`${baseUrl}/api/mail/send-drafts`, {
    method: 'POST',
    headers: mutation,
    body: JSON.stringify({
      request_id: 'https-origin-draft',
      to: ['self@example.invalid'],
      subject: 'HTTPS origin fixture',
      body_text: 'Synthetic draft. This test must not send it.',
    }),
  });
  const createdBody = await json(created);
  assert.equal(created.status, 201);
  const approved = await fetch(`${baseUrl}/api/mail/send-drafts/${createdBody.draft.draft_id}/approve`, {
    method: 'POST',
    headers: mutation,
    body: JSON.stringify({ confirm: true, payload_digest: createdBody.draft.payload_digest }),
  });
  const approvedBody = await json(approved);
  assert.notEqual(approvedBody.code, 'ORIGIN_REJECTED');
  assert.notEqual(approvedBody.draft?.status, 'sent');

  const foreignHandled = await fetch(`${baseUrl}/api/messages/handled-elsewhere`, {
    method: 'POST',
    headers: { ...mutation, Origin: 'https://attacker.invalid' },
    body: JSON.stringify({ messageId: 'missing-message', channel: 'phone' }),
  });
  assert.equal((await json(foreignHandled)).code, 'ORIGIN_REJECTED');
  const foreignDraft = await fetch(`${baseUrl}/api/mail/send-drafts/${createdBody.draft.draft_id}/approve`, {
    method: 'POST',
    headers: { ...mutation, Origin: 'https://attacker.invalid' },
    body: JSON.stringify({ confirm: true, payload_digest: createdBody.draft.payload_digest }),
  });
  assert.equal((await json(foreignDraft)).code, 'ORIGIN_REJECTED');
});

test('로그아웃하면 그 세션은 바로 무효가 된다', async () => {
  const cookie = await authenticatedCookie();
  const response = await fetch(`${baseUrl}/api/session`, {
    method: 'DELETE',
    headers: {
      Cookie: cookie,
      Origin: baseUrl,
      'X-Mail-Intelligence-Request': '1',
    },
  });
  assert.equal(response.status, 200);
  const cleared = response.headers.get('set-cookie') || '';
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /HttpOnly/i);
  assert.match(cleared, /SameSite=Strict/i);
  const again = await fetch(`${baseUrl}/api/outlook/config`, { headers: { Cookie: cookie } });
  assert.equal(again.status, 401);
});

test('30일이 지난 세션은 재시작 후 거절한다', async () => {
  const cookie = await authenticatedCookie();
  const token = decodeURIComponent(cookie.slice('mi_session='.length));
  const tokenHash = createHash('sha256').update(token).digest('hex');
  await stopServer();
  const db = new DatabaseSync(join(dataDir, 'mail-intelligence.sqlite'));
  try {
    const updated = db.prepare('UPDATE browser_sessions SET created_at = ? WHERE token_hash = ?')
      .run(Date.now() - (31 * 24 * 60 * 60 * 1000), tokenHash);
    assert.equal(updated.changes, 1);
  } finally {
    db.close();
  }
  await startServer();
  const expired = await fetch(`${baseUrl}/api/outlook/config`, { headers: { Cookie: cookie } });
  assert.equal(expired.status, 401);
});

test('기존 JSON 세션은 SQLite로 옮긴 뒤 파일을 지운다', async () => {
  const token = 'legacy-session-token-0123456789abcdef';
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const binding = createHash('sha256').update(`mail-intelligence-session-store:${accessKey}`).digest('hex');
  await writeFile(join(dataDir, '.mail-intelligence-sessions.json'), `${JSON.stringify({
    binding,
    sessions: [{ tokenHash, csrfToken: 'legacy-csrf-token', createdAt: Date.now() }],
  })}\n`, { mode: 0o600 });
  await stopServer();
  await startServer();
  const restored = await fetch(`${baseUrl}/api/outlook/config`, { headers: { Cookie: `mi_session=${token}` } });
  assert.equal(restored.status, 200);
  await assert.rejects(access(join(dataDir, '.mail-intelligence-sessions.json')), { code: 'ENOENT' });
  assert.equal(sessionRows().some((row) => row.token_hash === tokenHash), true);
});

test('세션과 mutation header가 있어도 외부 행동 Kill Switch가 우선 차단한다', async () => {
  const cookie = await authenticatedCookie();
  const headers = {
    Cookie: cookie,
    'Content-Type': 'application/json',
    'X-Mail-Intelligence-Request': '1'
  };

  for (const [pathname, payload] of [
    ['/api/outlook/send', { to: 'recipient@example.com', subject: 'test', body: 'test' }],
    ['/api/outlook/read', { messageId: 'demo-1', isRead: true }],
    ['/api/hooks/data-plane', { messageId: 'demo-1', subject: 'test' }]
  ]) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const body = await json(response);
    assert.equal(response.status, 403, `${pathname}: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'EXTERNAL_ACTION_DISABLED');
  }
});

test('레거시 로컬 AI provider 설정은 명시적으로 거부한다', async () => {
  const cookie = await authenticatedCookie();
  const response = await fetch(`${baseUrl}/api/outlook/config`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-Mail-Intelligence-Request': '1'
    },
    body: JSON.stringify({
      aiProvider: 'rules',
      faiosServerUrl: 'http://example.com:3201',
      domainProfile: 'generic',
      persist: false
    })
  });
  const body = await json(response);

  assert.equal(response.status, 400);
  assert.equal(body.code, 'LEGACY_AI_PROVIDER_UNSUPPORTED');
});

test('민감 설정은 공개 설정 JSON에 평문으로 저장하지 않는다', async () => {
  const cookie = await authenticatedCookie();
  const sentinels = {
    accessToken: 'plain-access-token-sentinel',
    clientSecret: 'plain-client-secret-sentinel'
  };
  const response = await fetch(`${baseUrl}/api/outlook/config`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-Mail-Intelligence-Request': '1'
    },
    body: JSON.stringify({
      ...sentinels,
      tenantId: 'tenant-test',
      clientId: 'client-test',
      aiProvider: 'rules',
      domainProfile: 'generic',
      persist: true
    })
  });
  assert.equal(response.status, 200, JSON.stringify(await json(response)));

  const publicConfig = await readFile(join(dataDir, '.outlook-config.json'), 'utf8');
  const encryptedSecrets = await readFile(join(dataDir, '.outlook-secrets.enc.json'), 'utf8');
  for (const value of Object.values(sentinels)) {
    assert.doesNotMatch(publicConfig, new RegExp(value));
    assert.doesNotMatch(encryptedSecrets, new RegExp(value));
  }
  assert.doesNotMatch(publicConfig, /accessToken|clientSecret|geminiApiKey|refreshToken/);
  assert.match(encryptedSecrets, /aes-256-gcm/);
});

test('mutation header가 없으면 외부 행동 함수에 도달하기 전에 차단한다', async () => {
  const cookie = await authenticatedCookie();
  const response = await fetch(`${baseUrl}/api/outlook/send`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: 'recipient@example.com', subject: 'test', body: 'test' })
  });
  const body = await json(response);

  assert.equal(response.status, 403);
  assert.equal(body.code, 'MUTATION_PROTECTION_REQUIRED');
});

test('메일 선택 함수에는 자동 읽음 호출이 없다', async () => {
  const source = await readFile('src/app.js', 'utf8');
  const selectMessage = source.match(/function selectMessage\(messageId\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.doesNotMatch(selectMessage, /markMessageRead\(messageId\)/);
});

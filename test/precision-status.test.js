import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('#135 analysis waits for delayed failure and an empty retry clears it', async () => {
  // Exercise the server handlers without starting the listener or accessing Outlook.
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const functions = server.slice(server.indexOf('let llmClassificationInFlight'), server.indexOf('async function handleApi'));
  const response = server.slice(server.indexOf('      let result = baseResult;', server.indexOf('const data = await fetchOutlookMessages(top)')),
    server.indexOf("    if (url.pathname === '/api/hooks/data-plane'")).trim().replace(/}$/, '');
  let rejectBatch;
  const delayed = new Promise((_, reject) => { rejectBatch = reject; });
  let candidates = [{ id: 'synthetic' }];
  const api = runInNewContext(functions + `({
    scheduleLlmForNewMail, classifyLatestWithLlm, classificationStatus,
    async analyze(data = {}, baseResult = {}, res = {}) { ${response} }
  })`, {
    enrichWithAI: () => ({}), applyFeedbackToResult: result => result, feedback: [],
    json: (_, status, body) => body.classification,
    allowExternalAi: true, AI_OPT_IN_VERSION: 1, PRECISION_LLM_PROMPT_VERSION: 'test',
    runtimeConfig: { aiOptInVersion: 1, aiProvider: 'openai-codex-oauth' },
    assertExternalAiAllowed() {}, currentMailboxUser() {}, providerModel() {},
    requireMailMemory: () => ({ ensureMailbox: () => ({ id: 1 }), listLlmCandidates: () => candidates,
      store: { earlierForClassification: () => [], listProjects: () => [] } }),
    classifyPrecisionBatch: () => delayed,
  });
  api.scheduleLlmForNewMail();
  const analysis = api.analyze();
  assert.equal(api.classificationStatus().running, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.classificationStatus().running, true);
  rejectBatch(new Error('fixture timeout'));
  assert.equal((await analysis).status, 'failed');
  candidates = [];
  assert.equal((await api.classifyLatestWithLlm()).processed, 0);
  assert.equal(api.classificationStatus().status, 'ok');
  assert.equal(api.classificationStatus().code, '');
});

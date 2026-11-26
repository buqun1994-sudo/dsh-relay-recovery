import assert from 'node:assert/strict';
import { setImmediate as immediate } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const runtime = process.env.DSH_TEST_RUNTIME ?? '';
if (!runtime) throw new Error('Set DSH_TEST_RUNTIME to the actual DSH @deepseek-ai package directory.');
const pluginUrl = process.env.DSH_TEST_PLUGIN ? pathToFileURL(process.env.DSH_TEST_PLUGIN).href : new URL('./index-v0.1.8.js', import.meta.url).href;
const [cordis, agents, sessions, projections, goals, llm, system, tools, executor, loop, driver, recovery] = await Promise.all([
  ...['cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-goal', 'dsh-llm', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent-loop', 'dsh-goal-round-driver'].map(name => import(pathToFileURL(`${runtime}/${name}/lib/index.js`).href)),
  import(pluginUrl),
]);
const failure = { code: 'UPSTREAM_TRANSIENT', message: 'Upstream service temporarily unavailable.' };
const screenshotFailure = { code: 'PI_AI_ERROR', message: 'upstream_error: Upstream service temporarily unavailable' };
const authFailure = { code: 'AUTH', message: 'API key invalid.' };

async function scenario({ name, source = 'rk', model = 'gpt-6.1-sol', providers = ['rk', 'tapi', 'nezha'], hasGoal = true, successAt = 0, repeat = false, direct = false, throwUntil = 0, preRequest = false, paused = false, cancelAt = 0, normalRetry = false, selectWhileFailing, selectOnRecovery, failureValue = failure, expectedProviders = ['rk', 'rk'], expectedResumes = 1, expectedLiteralContinues = 0 }) {
  const ctx = new cordis.Context();
  const requests = [];
  const events = [];
  const machineErrors = [];
  let literalContinues = 0;
  let selectedWhileQueueing = false;
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent.id !== name) return;
    const isLiteralContinue = message.content.some(block => block.type === 'text' && block.text === '继续');
    if (isLiteralContinue) literalContinues += 1;
    if (!selectedWhileQueueing && selectOnRecovery && (isLiteralContinue ||
      (message.source.kind === 'goal' && requests.length === 1))) {
      selectedWhileQueueing = true;
      agent.model.select({ provider: source, model: selectOnRecovery, reasoningEffort: 'max' });
    }
  });
  ctx.on('agent/error', ({ error }) => machineErrors.push({ message: error?.message, code: error?.code }));
  await ctx.plugin(sessions.SessionStore);
  await ctx.plugin(projections.SessionProjectionRegistry);
  await ctx.plugin(agents.AgentRegistry);
  await ctx.plugin(llm.LlmRuntime);
  await ctx.plugin(system.SystemPrompt, {});
  await ctx.plugin(tools.default, {});
  await ctx.plugin({ name: executor.name, inject: executor.inject, apply: executor.apply });
  await ctx.plugin(goals.GoalService, { defaultMaxGoalRounds: 6 });
  await ctx.plugin(loop.AgentLoop, { agents: [], maxParallelToolCalls: 10 });
  await ctx.plugin({ name: driver.name, inject: driver.inject, apply: driver.apply });
  let agent;
  let preFailures = 0;
  const throwFailure = () => {
    if (failureValue === 'plain') throw new Error('A previously unseen fatal error.');
    throw new Error('Adapter exception', { cause: new llm.LlmError(failureValue.message, failureValue.code, failureValue) });
  };
  if (preRequest) ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next();
    if (++preFailures <= 2) throwFailure();
    return decision;
  }, { prepend: true });
  class LocalAdapter extends llm.LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, reasoning: { efforts: [{ id: 'max', name: 'max' }], defaultEffort: 'max' } };
    }
    prepareCall(provider, id, signal) {
      if (direct && requests.length < throwUntil) {
        requests.push({ provider, model: id, stage: 'prepare' });
        throwFailure();
      }
      return super.prepareCall(provider, id, signal);
    }
    async *stream(options) {
      requests.push({ provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort });
      if (requests.length === 1 && selectWhileFailing) {
        agent.model.select({ provider: source, model: selectWhileFailing, reasoningEffort: 'max' });
      }
      if (requests.length === cancelAt) agent.cancel({ kind: 'user' });
      if (requests.length === successAt) {
        if (repeat) agent.inject(llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue to the next step in this turn.' }] }));
        else {
          const goal = ctx.goals.get(agent);
          if (goal !== undefined) ctx.goals.complete(agent, { id: goal.id, revision: goal.revision });
        }
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'Recovery verified.' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Recovery verified.' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      yield { type: 'finish', reason: { kind: 'error', failure: failureValue === 'plain' ? { code: 'PI_AI_ERROR', message: 'Fixture failure.' } : failureValue } };
    }
  }
  ctx.llm.registerAdapter(providers, new LocalAdapter());
  let retried = false;
  if (normalRetry) ctx.on('agent/request-error', async (_payload, next) => {
    if (!retried) { retried = true; return { kind: 'retry' }; }
    return next();
  });
  await ctx.plugin({ name: recovery.name, inject: recovery.inject, apply: recovery.apply });
  ctx.on('session/event', (session, event) => { if (session.id === name) events.push(event); });
  const handle = await ctx.agents.create({ sessionId: name, agentOptions: { provider: source, model, reasoningEffort: 'max' } });
  agent = handle.agent;
  if (hasGoal) {
    const goal = ctx.goals.create(agent, { objective: 'Verify same-provider recovery with local fixtures.', maxGoalRounds: 6 });
    if (paused) ctx.goals.pause(agent, { id: goal.id, revision: goal.revision });
  }
  agent.followup(llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run isolated recovery verification.' }] }));
  for (let iteration = 0; iteration < 50; iteration += 1) {
    await agent.whenIdle();
    await immediate();
    if (agent.status === 'idle' && iteration > 4) break;
  }
  assert.deepEqual(requests.map(request => request.provider), expectedProviders, `${name}: provider changed or sequence differs; errors=${JSON.stringify(machineErrors)}`);
  assert(requests.every(request => request.model === model), `${name}: preserve model`);
  assert(requests.filter(request => request.stage !== 'prepare').every(request => request.reasoningEffort === 'max'), `${name}: preserve max reasoning effort`);
  const resumes = events.filter(event => event.type === 'goal/change' && event.data.operation === 'resume').length;
  assert.equal(resumes, expectedResumes, `${name}: bounded goal resumes`);
  assert.equal(literalContinues, expectedLiteralContinues, `${name}: bounded literal continuations`);
  if (hasGoal && successAt && !repeat) assert.equal(ctx.goals.get(agent).phase, 'complete');
  if (paused) assert.equal(ctx.goals.get(agent).phase, 'paused');
  if (selectWhileFailing || selectOnRecovery) {
    assert.equal(agent.model.current().model, selectWhileFailing ?? selectOnRecovery, 'preserve the newer model selection');
    if (hasGoal) {
      assert.equal(ctx.goals.get(agent).phase, 'active');
      assert.equal(ctx.goals.get(agent).activation, 'disarmed');
    }
  }
  if (repeat) {
    const successes = events.filter(event => event.type === 'assistant/message' && !event.data.interrupted);
    assert.equal(successes.length, 1, `${name}: successful request resets the fault chain`);
  }
  assert.equal(agent.status, 'idle', `${name}: stops when attempts are exhausted`);
  const result = { name, providers: requests.map(request => request.provider), resumes, literalContinues, observedErrorCount: machineErrors.length, passed: true };
  await handle.dispose();
  await ctx.fiber.dispose();
  return result;
}

const scenarios = [
  { name: 'rk-never-switches-to-tapi-or-nezha' },
  { name: 'tapi-stays-on-tapi', source: 'tapi', expectedProviders: ['tapi', 'tapi'] },
  { name: 'nezha-stays-on-nezha', source: 'nezha', expectedProviders: ['nezha', 'nezha'] },
  { name: 'legacy-nezha2-stays-on-legacy-source', source: 'nezha2', providers: ['rk', 'tapi', 'nezha', 'nezha2'], expectedProviders: ['nezha2', 'nezha2'] },
  { name: 'auth-error-does-not-change-key', failureValue: authFailure },
  { name: 'unknown-error-does-not-change-key', failureValue: { code: 'PI_AI_ERROR', message: 'Unknown provider failure.' } },
  { name: 'literal-continue-without-goal', hasGoal: false, expectedResumes: 0, expectedLiteralContinues: 1 },
  { name: 'successful-continuation-stops-and-resets', successAt: 2, expectedProviders: ['rk', 'rk'], expectedResumes: 1 },
  { name: 'later-failure-gets-one-fresh-current-provider-continuation', repeat: true, successAt: 2, expectedProviders: ['rk', 'rk', 'rk', 'rk'], expectedResumes: 2 },
  { name: 'direct-pre-request-error-never-switches', direct: true, throwUntil: 2, expectedProviders: ['rk', 'rk'], expectedResumes: 1 },
  { name: 'pre-request-error-never-switches', preRequest: true, expectedProviders: [], expectedResumes: 1 },
  { name: 'paused-goal-stops', paused: true, expectedProviders: ['rk'], expectedResumes: 0 },
  { name: 'cancel-stops', cancelAt: 1, expectedProviders: ['rk'], expectedResumes: 0 },
  { name: 'normal-retry-precedes-one-recovery', normalRetry: true, expectedProviders: ['rk', 'rk', 'rk'], expectedResumes: 1 },
  { name: 'screenshot-pi-ai-error-on-gpt-6.2-sol', model: 'gpt-6.2-sol', failureValue: screenshotFailure, hasGoal: false, successAt: 2, expectedResumes: 0, expectedLiteralContinues: 1 },
  { name: 'continued-gpt-6.2-sol-failure-is-bounded', model: 'gpt-6.2-sol', failureValue: screenshotFailure, hasGoal: false, expectedResumes: 0, expectedLiteralContinues: 1 },
  { name: 'lunora-resumes-goal-on-its-current-model', source: 'lunora', model: 'gpt-6.2-sol', providers: ['rk', 'lunora'], failureValue: screenshotFailure, expectedProviders: ['lunora', 'lunora'] },
  { name: 'new-provider-and-model-require-no-plugin-update', source: 'test-provider', model: 'model-added-later', providers: ['test-provider', 'rk'], failureValue: screenshotFailure, expectedProviders: ['test-provider', 'test-provider'] },
  { name: 'new-model-works-for-a-direct-exception', model: 'model-added-later', direct: true, throwUntil: 2, failureValue: screenshotFailure },
  { name: 'newer-selection-while-request-is-running-wins', model: 'gpt-6.2-sol', selectWhileFailing: 'manually-selected-model', hasGoal: false, expectedProviders: ['rk'], expectedResumes: 0 },
  { name: 'newer-selection-before-literal-step-is-preserved', model: 'gpt-6.2-sol', selectOnRecovery: 'manually-selected-model', hasGoal: false, expectedProviders: ['rk'], expectedResumes: 0, expectedLiteralContinues: 1 },
  { name: 'newer-selection-before-goal-round-is-preserved', model: 'gpt-6.2-sol', selectOnRecovery: 'manually-selected-model', expectedProviders: ['rk'], expectedResumes: 1 },
];
const results = [];
for (const options of scenarios) results.push(await scenario(options));
const output = { version: recovery.VERSION, runtime, pluginUrl, checks: results.length, results, providerSwitches: 0 };
writeFileSync(process.env.DSH_TEST_RESULTS ?? new URL('./integration-results-v018.json', import.meta.url), `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify(output));

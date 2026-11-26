import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const VERSION = '0.1.8';

/**
 * Bounded recovery for error interruptions, independent of error wording.
 * The sequence is:
 *
 * 1. allow the normal retry middleware to finish;
 * 2. after a terminal failure, resume the active goal or enqueue one literal
 *    "继续" using the failed request's provider, model and reasoning choice;
 * 3. stop if that continuation fails.
 *
 * The session retains its last request's selection. If a newer selection
 * supersedes it, leave the next turn to the user.
 */
export const name = 'dsh-relay-recovery';
export const inject = ['agents', 'goals'];

const CONTINUE_TEXT = '继续';

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

function failureRecords(value) {
  const records = [];
  const pending = [value];
  const seen = new Set();
  while (pending.length > 0) {
    const entry = record(pending.shift());
    if (entry === undefined || seen.has(entry)) continue;
    seen.add(entry);
    records.push(entry);
    for (const key of ['failure', 'cause', 'error', 'details']) {
      const child = entry[key];
      if (child !== undefined && child !== entry) pending.push(child);
    }
  }
  return records;
}

function isCancellationFailure(value) {
  return failureRecords(value).some((entry) => {
    const code = String(entry.code ?? '').toUpperCase();
    return ['ABORTED', 'CANCELLED', 'CANCELED', 'ABORT_ERR'].includes(code) ||
      ['AbortError', 'CanceledError', 'CancelledError'].includes(entry.name);
  });
}

function matchingFailure(value) {
  const entries = failureRecords(value);
  return entries.find((entry) => typeof entry.code === 'string' && typeof entry.message === 'string') ??
    entries.find((entry) => typeof entry.message === 'string') ??
    { message: String(value), code: 'UNKNOWN' };
}

function freezeDeep(value) {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

function continueMessage() {
  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: CONTINUE_TEXT }],
    source: { kind: 'user' },
  });
}

function hasQueuedNextTurn(agent) {
  return Array.isArray(agent?.inbox?.nextTurn) && agent.inbox.nextTurn.length > 0;
}

function sameRequest(value, turn, step) {
  return value !== undefined && value.turn === turn && value.step === step;
}

function readSelection(config) {
  if (typeof config?.provider !== 'string' || config.provider.length === 0 ||
    typeof config?.model !== 'string' || config.model.length === 0) return undefined;
  return { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort };
}

function headerSelection(agent) {
  const header = agent.session.requestHeader();
  const selection = readSelection(header?.config);
  if (selection && header.adapterDefaults?.reasoningEffort === true) selection.reasoningEffort = undefined;
  return selection;
}

function nextSelection(agent) {
  if (typeof agent.model?.current === 'function') return readSelection(agent.model.current());
  return headerSelection(agent) ?? readSelection(agent.options);
}

function sameSelection(expected, current) {
  return current !== undefined && expected.provider === current.provider &&
    expected.model === current.model && expected.reasoningEffort === current.reasoningEffort;
}

function safeLogger(ctx) {
  return {
    warn(message) {
      try {
        ctx.logger?.warn(message);
      } catch {
        // Logging must never change recovery behavior.
      }
    },
  };
}

function apply(ctx) {
  const logger = safeLogger(ctx);
  const states = new Map();
  const diagnostics = {
    version: VERSION,
    pid: process.pid,
    moduleUrl: import.meta.url,
    loadedAt: new Date().toISOString(),
    active: true,
    events: [],
  };
  const statusDirectory = join(homedir(), '.dsh', 'relay-recovery');
  const statusPath = join(statusDirectory, `runtime-${process.pid}-${VERSION}.json`);

  function observe(action, details = {}) {
    diagnostics.events.push({ time: new Date().toISOString(), action, ...details });
    if (diagnostics.events.length > 80) diagnostics.events.shift();
    try {
      mkdirSync(statusDirectory, { recursive: true });
      writeFileSync(statusPath, `${JSON.stringify(diagnostics, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      logger.warn(`dsh-relay-recovery: could not record runtime diagnostics: ${String(error)}`);
    }
  }
  observe('loaded');
  ctx.effect(() => () => {
    diagnostics.active = false;
    observe('disposed');
    states.clear();
  }, 'relay recovery diagnostics');

  function resetRecovery(state) {
    state.stage = 0;
    state.queuedRecovery = undefined;
  }

  function stateFor(agent) {
    let state = states.get(agent);
    if (state !== undefined) return state;
    state = {
      // 0 = ordinary request, 1 = one same-provider continuation,
      // 2 = same-provider continuation exhausted.
      stage: 0,
      lastRequest: undefined,
      terminal: undefined,
      queuedRecovery: undefined,
      recovering: false,
    };
    states.set(agent, state);
    return state;
  }

  function currentGoal(agent) {
    return ctx.goals.get(agent);
  }

  function clearAfterSuccessfulIdle(state) {
    if (state.terminal !== undefined) return;
    resetRecovery(state);
  }

  function requestForError(agent, state, turn, step) {
    if (sameRequest(state.lastRequest, turn, step)) return state.lastRequest;
    return {
      turn,
      step,
      selection: nextSelection(agent),
      signal: state.lastRequest?.turn === turn ? state.lastRequest.signal : undefined,
    };
  }

  function setTerminalCandidate(state, { turn, step, selection, signal, errorObserved = false }) {
    state.terminal = { turn, step, selection, signal, errorObserved };
  }

  function stopRecovery(agent, state, reason, selection) {
    resetRecovery(state);
    observe('stopped', { sessionId: agent.id, reason, ...selection });
  }

  function recoverAfterIdle(agent, state, candidate) {
    const { selection } = candidate;
    if (selection === undefined) {
      stopRecovery(agent, state, 'selection-unavailable');
      return;
    }
    if (!sameSelection(selection, nextSelection(agent))) {
      stopRecovery(agent, state, 'selection-changed', selection);
      return;
    }

    if (state.stage >= 1) {
      stopRecovery(agent, state, 'same-provider-exhausted', selection);
      logger.warn(
        `dsh-relay-recovery: ${selection.provider}/${selection.model} failed after one continuation; recovery stops`,
      );
      return;
    }

    if (candidate.signal?.aborted || ctx.agents.get(agent.id) !== agent) {
      resetRecovery(state);
      observe('stopped', { sessionId: agent.id, reason: 'cancelled-or-disposed' });
      return;
    }

    if (hasQueuedNextTurn(agent)) {
      // Preserve a human or another owner already supplying the next turn.
      return;
    }

    const goal = currentGoal(agent);
    if (goal?.phase === 'active') {
      if (goal.roundsStarted >= goal.maxGoalRounds) {
        resetRecovery(state);
        logger.warn(
          `dsh-relay-recovery: goal "${goal.id}" has no remaining rounds; leaving it disarmed`,
        );
        return;
      }
      if (goal.activation === 'armed') {
        // A concurrent resume already won the race. The built-in driver owns
        // the one queued goal round.
        return;
      }
      try {
        state.stage = 1;
        state.queuedRecovery = { selection, goalId: goal.id, revision: goal.revision + 1 };
        ctx.agents.withoutInitiator(() => {
          ctx.goals.resume(agent, { id: goal.id, revision: goal.revision });
        });
        observe('goal-resumed', { sessionId: agent.id, goalId: goal.id, ...selection, stage: state.stage });
        logger.warn(
          `dsh-relay-recovery: resumed active goal "${goal.id}" after the relay error`,
        );
      } catch (error) {
        resetRecovery(state);
        logger.warn(
          `dsh-relay-recovery: could not resume goal "${goal.id}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    if (goal !== undefined) {
      // A paused, blocked, or complete goal represents an explicit lifecycle
      // decision. Do not override it with a synthetic user message.
      resetRecovery(state);
      logger.warn(
        `dsh-relay-recovery: goal "${goal.id}" is ${goal.phase}; automatic continuation stops`,
      );
      return;
    }

    try {
      const message = continueMessage();
      state.stage = 1;
      state.queuedRecovery = { selection, messageId: message.id };
      ctx.agents.withoutInitiator(() => {
        agent.followup(message);
      });
      observe('continuation-queued', { sessionId: agent.id, ...selection, stage: state.stage });
      logger.warn('dsh-relay-recovery: queued one literal continuation after the relay error');
    } catch (error) {
      resetRecovery(state);
      logger.warn(
        `dsh-relay-recovery: could not queue the continuation: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // A goal round is queued asynchronously. Recheck its captured selection at
  // step entry, when DSH has fixed the route for the request.
  ctx.on('agent/pre-step', async ({ agent, messages, modelSelection }, next) => {
    const state = states.get(agent);
    const recovery = state?.queuedRecovery;
    if (!recovery) return next();
    const message = messages.find(({ id, source }) => recovery.messageId === id ||
      (source.kind === 'goal' && source.goalId === recovery.goalId && source.revision === recovery.revision));
    if (!message) return next();
    state.queuedRecovery = undefined;
    if (sameSelection(recovery.selection, modelSelection ?? nextSelection(agent))) return next();

    stopRecovery(agent, state, 'selection-changed', recovery.selection);
    if (recovery.goalId !== undefined) {
      const goal = currentGoal(agent);
      if (goal?.id === recovery.goalId && goal.revision === recovery.revision) ctx.goals.disarm(agent);
      // The goal driver rejects the disarmed round and preserves other input.
      return next();
    }
    if (messages.length === 1) return { kind: 'reject' };
    const decision = await next();
    if (decision.kind === 'reject') return decision;
    return { ...decision, messages: decision.messages.filter(({ id }) => id !== message.id) };
  }, { prepend: true });

  // Observe the frozen selection. Normal request middleware still runs first.
  ctx.on(
    'agent/request',
    async ({ agent, turn, step, signal }, next) => {
      const config = await next();
      const state = stateFor(agent);
      const selection = readSelection(config);
      if (state.lastRequest === undefined || state.stage !== 0) {
        observe('request', { sessionId: agent.id, turn, step, ...selection, stage: state.stage });
      }
      state.lastRequest = { turn, step, selection, signal };
      return config;
    },
    { prepend: true },
  );

  // Normal retry runs first. Any remaining failure can enter bounded recovery.
  ctx.on(
    'agent/request-error',
    async (payload, next) => {
      const action = await next();
      if (action?.kind === 'retry' || payload.signal.aborted || isCancellationFailure(payload.failure)) return action;
      const { agent, provider, turn, step } = payload;
      const state = stateFor(agent);
      const lastRequest = sameRequest(state.lastRequest, turn, step) ? state.lastRequest.selection : undefined;
      const header = headerSelection(agent);
      const selection = header?.provider === provider ? header :
        lastRequest?.provider === provider ? lastRequest : undefined;
      observe('request-error', { sessionId: agent.id, turn, step, provider, ...selection, code: payload.failure?.code });
      setTerminalCandidate(state, { turn, step, selection, signal: payload.signal });
      return action;
    },
    { prepend: true },
  );

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message' || event.data.interrupted === true) return;
    const agent = ctx.agents.get(session.id);
    if (agent === undefined || agent.session !== session) return;
    const state = states.get(agent);
    if (state === undefined || state.stage === 0 ||
      !sameRequest(state.lastRequest, event.data.turn, event.data.step)) return;
    observe('recovery-succeeded', { sessionId: agent.id, turn: event.data.turn, step: event.data.step, ...state.lastRequest.selection });
    state.terminal = undefined;
    resetRecovery(state);
  });

  ctx.on('agent/error', ({ agent, turn, step, error }) => {
    const state = stateFor(agent);
    const request = requestForError(agent, state, turn, step);
    observe('agent-error', { sessionId: agent.id, turn, step, ...request.selection, pending: sameRequest(state.terminal, turn, step), code: matchingFailure(error).code, stage: state.stage });
    if (request.signal?.aborted || isCancellationFailure(error)) {
      state.terminal = undefined;
      resetRecovery(state);
      return;
    }
    if (sameRequest(state.terminal, turn, step)) {
      state.terminal.errorObserved = true;
      return;
    }

    setTerminalCandidate(state, {
      turn,
      step,
      selection: request.selection,
      signal: request.signal,
      errorObserved: true,
    });
  });

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return;
    const state = stateFor(agent);
    const terminal = state.terminal;
    if (terminal !== undefined) observe('idle-recovery', { sessionId: agent.id, stage: state.stage, errorObserved: terminal.errorObserved });

    if (terminal === undefined) {
      clearAfterSuccessfulIdle(state);
      return;
    }

    if (!terminal.errorObserved || state.recovering) {
      // A cancellation or competing owner ended the attempt. Do not replay it.
      if (!state.recovering) state.terminal = undefined;
      return;
    }

    state.terminal = undefined;
    state.recovering = true;
    try {
      recoverAfterIdle(agent, state, terminal);
    } catch (error) {
      resetRecovery(state);
      observe('stopped', { sessionId: agent.id, reason: 'recovery-coordinator-failed' });
      logger.warn(
        `dsh-relay-recovery: recovery coordinator failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      state.recovering = false;
    }
  });

  ctx.on('agent/disposed', ({ agent }) => {
    states.delete(agent);
  });
}

export { apply };

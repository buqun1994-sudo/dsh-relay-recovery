# dsh-relay-recovery

Version `0.1.8` recovers a terminal interruption using the failed request's provider, model and reasoning choice. The plugin observes the session's actual selection and preserves the conversation and its tool state.

## Automatic recovery

1. DSH's built-in retry middleware runs first and has its own retry budget.
2. After a terminal failure, the plugin resumes an active, disarmed goal or queues one `继续` in a session without a goal.
3. If that continuation fails, the plugin stops. A successful assistant response resets the budget so a later independent failure can recover.

An explicit cancellation, pending user turn, newer model selection or inactive goal takes priority. An exhausted goal stays disarmed. The plugin checks the selection again when DSH prepares the first step of the queued continuation. Recovery preserves the user's selection and uses the provider's existing credentials.

Both structured `agent/request-error` failures and direct `agent/error` exceptions are covered. The plugin captures the selection from the recorded request, the request hook or the session's next selection for an exception before the request. An unspecified reasoning effort follows the adapter default.

## Installation and portability

Tested with DSH `0.2.2-rc.5`. The standard DSH bundle loads `dsh-relay-recovery/v0.1.8`. See [installation and sync instructions](./SYNC.md) to set it up on a second machine.

## Runtime evidence

Each process writes `~/.dsh/relay-recovery/runtime-<pid>-0.1.8.json` with its version, PID, module URL, load time and up to 80 decisions. Record contents are limited to request selection, identifiers, event positions and recovery outcomes. `continuation-queued` or `goal-resumed` records a queued attempt, `recovery-succeeded` records a successful response, and `stopped` records a stop reason.

## Integration verification

Run `test-integration-v018.mjs` with the DSH Node runtime. Set `DSH_TEST_RUNTIME` to the runtime's `@deepseek-ai` package directory. `DSH_TEST_PLUGIN` can point to the installed version entry, and `DSH_TEST_RESULTS` can redirect the results file.

The suite mounts real DSH services and uses local model responses. It covers the screenshot's `PI_AI_ERROR`, a newly registered model and provider, goal and prompt recovery, manual selection changes, retry precedence, cancellation and the continuation limit.

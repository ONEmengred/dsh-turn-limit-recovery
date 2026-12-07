import { Recovery, Config, TOOL_NAME, CONTINUE_TOOL_NAME, assistantCount, replyItemEstimate, summaryKeys } from './core.js';
export const name = 'turn-limit-recovery';
export const inject = ['tools', 'systemPrompt', 'agents', 'sessionController'];
const hasHumanInput = messages => (messages ?? []).some(message => message.role === 'user' && (!message.source || message.source.kind === 'user'));

export function apply(ctx, input = {}) {
  const config = Config(input);
  if (!config.enabled) return;
  const recovery = new Recovery(config);
  const agents = new Map();
  const register = agent => {
    if (agents.has(agent)) return;
    const dispose = agent.ctx.effect(() => {
      const disposers = [
        agent.ctx.on('agent/pre-step', async (payload, next) => {
          const decision = await next();
          if (decision.kind !== 'enter' || payload.signal.aborted || hasHumanInput(decision.messages) || hasHumanInput(payload.messages)) return decision;
          try { await recovery.compress(agent, { signal: payload.signal }); }
          catch (error) { recovery.notify(agent, `Checkpoint replacement skipped: ${String(error)}`); }
          return decision;
        }),
        agent.ctx.on('agent/request-error', (payload, next) => recovery.onError(payload, { sessionController: ctx.sessionController, agents: ctx.agents }, next)),
        // AssembleContext contains scope, not agent. A scoped provider closes over its owning Agent.
        agent.ctx.systemPrompt.context({
          name: 'turn-limit-recovery:checkpoint', order: 990, required: true, interpolate: false,
          text: () => {
            const count = assistantCount(agent.session);
            const items = replyItemEstimate(agent.session);
            return count >= config.thresholdAssistantMessages || items >= config.thresholdAssistantMessages ? `Turn limit recovery: this session has ${count} visible assistant messages and an estimated ${items} reply items (conservative warning, not the provider's exact count). Before further task work, call ${TOOL_NAME} now with the current goal, all userRequirements, keyConclusions, completed, pending, files, verification. Save concrete results and exact constraints; empty arrays are allowed. At the next safe pre-step completed history will be replaced by that checkpoint. If the provider reports a turn limit earlier (for example many tool calls), a previously saved fresh checkpoint is useful; compress:true explicitly requests earlier replacement.` : '';
          },
        }),
      ];
      return () => { for (const disposer of disposers.reverse()) disposer(); };
    });
    agents.set(agent, dispose);
  };
  ctx.effect(() => {
    const disposeCreated = ctx.on('agent/created', ({ agent }) => register(agent));
    const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => { agents.get(agent)?.(); agents.delete(agent); });
    for (const agent of ctx.agents.list()) register(agent);
    const disposeTool = ctx.tools.register({
      name: TOOL_NAME,
      description: 'Save a structured task checkpoint and full visible transcript. It can compact completed history at the next safe step. Preserve every user requirement and exact important result. Empty arrays are valid.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          goal: { type: 'string', description: 'Current authorized goal, including any changes of scope.' },
          ...Object.fromEntries(summaryKeys.map(key => [key, { type: 'array', items: { type: 'string' }, description: key === 'userRequirements' ? 'All user constraints and preferences relevant to continuing the task.' : key }])),
          compress: { type: 'boolean', description: 'Request safe replacement at the next step even below the assistant-message threshold.' },
        },
        required: ['goal', ...summaryKeys],
      },
      output: {
        schema: { type: 'object', properties: { checkpoint: { type: 'string' }, transcript: { type: 'string' }, nextStep: { type: 'string' } }, required: ['checkpoint', 'transcript', 'nextStep'], additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        if (!exec.agent) throw new Error('turn_limit_checkpoint requires an Agent');
        const checkpoint = await recovery.checkpoint(exec.agent, args, { callId: exec.callId, signal: exec.signal });
        return { checkpoint: checkpoint.path, transcript: checkpoint.archive.json, nextStep: 'Saved. The next safe pre-step may replace completed history after this tool result is logged.' };
      },
    });
    const disposeContinue = ctx.tools.register({
      name: CONTINUE_TOOL_NAME,
      description: 'Explicitly continue the authorized task in one new Session using a fresh seven-field summary and a full visible transcript archive. Keeps the source Session. Invoke only when continuation is requested; queued does not mean completed or a server limit reset. Duplicate or unknown outcomes are never resent automatically.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          goal: { type: 'string', description: 'Current authorized goal, including any changes of scope.' },
          ...Object.fromEntries(summaryKeys.map(key => [key, { type: 'array', items: { type: 'string' }, description: key }])),
        },
        required: ['goal', ...summaryKeys],
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            ...Object.fromEntries(['status', 'sourceSessionId', 'sessionId', 'statePath', 'transcript', 'handoff', 'summary', 'message'].map(key => [key, { type: 'string' }])),
            ...Object.fromEntries(['queued', 'completed', 'duplicate', 'modelInherited'].map(key => [key, { type: 'boolean' }])),
          },
          required: ['status', 'sourceSessionId', 'sessionId', 'statePath', 'transcript', 'handoff', 'summary', 'message', 'queued', 'completed', 'duplicate', 'modelInherited'],
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        if (!exec.agent) throw new Error('turn_limit_continue requires an Agent');
        return recovery.continueSession(exec.agent, args, { sessionController: ctx.sessionController, agents: ctx.agents }, { signal: exec.signal });
      },
    });
    return () => {
      disposeCreated(); disposeDisposed(); disposeTool(); disposeContinue();
      for (const dispose of agents.values()) dispose();
      agents.clear();
    };
  });
}

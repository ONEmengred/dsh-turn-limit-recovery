import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, open } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';

export const TOOL_NAME = 'turn_limit_checkpoint';
export const CONTINUE_TOOL_NAME = 'turn_limit_continue';
export const MARKER = '[turn-limit-recovery-chain:v1:';
export const summaryKeys = ['userRequirements', 'keyConclusions', 'completed', 'pending', 'files', 'verification'];
export function Config(input = {}) {
  const value = { thresholdAssistantMessages: 80, enabled: true, directory: '.dsh/turn-limit-recovery', ...input };
  if (Object.keys(value).some(key => !['thresholdAssistantMessages', 'enabled', 'directory'].includes(key))) throw new TypeError('Unknown turn-limit-recovery configuration');
  if (!Number.isInteger(value.thresholdAssistantMessages) || value.thresholdAssistantMessages < 1 || value.thresholdAssistantMessages > 99) throw new TypeError('thresholdAssistantMessages must be an integer from 1 to 99');
  if (typeof value.enabled !== 'boolean') throw new TypeError('enabled must be boolean');
  if (typeof value.directory !== 'string' || !value.directory.trim() || isAbsolute(value.directory) || value.directory.split(/[\\/]/).includes('..')) throw new TypeError('directory must stay within cwd');
  return value;
}
export function validateSummary(args) {
  if (!args || typeof args !== 'object' || typeof args.goal !== 'string' || !args.goal.trim()) throw new TypeError('goal must be a non-empty string');
  const value = { goal: args.goal };
  for (const key of summaryKeys) {
    if (!Array.isArray(args[key]) || args[key].some(item => typeof item !== 'string' || !item.trim())) throw new TypeError(`${key} must be an array of non-empty strings (empty array allowed)`);
    value[key] = [...args[key]];
  }
  if (args.compress !== undefined && typeof args.compress !== 'boolean') throw new TypeError('compress must be boolean');
  return { ...value, compress: args.compress === true };
}
export function summaryMarkdown(value) {
  validateSummary(value);
  return ['# Turn limit checkpoint', '', '## Goal', value.goal, ...summaryKeys.flatMap(key => ['', `## ${key}`, ...(value[key].length ? value[key].map(item => `- ${item}`) : ['(empty)'])])].join('\n');
}
export function isTurnLimit(failure) {
  return failure?.code === 'session_turn_limit_exceeded' || (typeof failure?.message === 'string' && /(?:^|[^A-Za-z0-9_])session_turn_limit_exceeded(?:$|[^A-Za-z0-9_])/.test(failure.message));
}
export const assistantCount = session => session.deriveMessages().filter(message => message.role === 'assistant').length;
// Operational warning estimate only; never inspect provider-private replay state.
export const replyItemEstimate = session => session.deriveMessages().filter(message => message.role === 'assistant').reduce((count, message) => count + 1 + (message.content ?? []).filter(block => block.type === 'tool-call' || block.type === 'reasoning').length, 0);
const hasRecoveryHandoff = messages => messages.some(message => message.role === 'user' && (message.content ?? []).some(block => block.type === 'text' && /^\[turn-limit-recovery-chain:v1:[^\]\r\n]+\](?:\r?\n|$)/.test(block.text ?? '')));
const abort = signal => { if (signal?.aborted) throw signal.reason ?? new Error('Aborted'); };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const cloneVisible = value => {
  if (Array.isArray(value)) return value.filter(item => item?.type !== 'reasoning' && item?.type !== 'thinking' && item?.type !== 'redacted_thinking').map(cloneVisible);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !['reasoning', 'reasoningContent', 'reasoning_content', 'thinking', 'reasoningSignature', 'replayState'].includes(key)).map(([key, item]) => [key, cloneVisible(item)]));
  return value;
};
function snapshot(session) {
  const nodes = [...session.surface.nodes];
  const messages = structuredClone(session.deriveMessages());
  return { nodes, messages, generation: session.surface.contentGeneration, replaceGeneration: session.surface.replaceGeneration, digest: hash(messages) };
}
function unchanged(session, snap) {
  return session.surface.contentGeneration === snap.generation && JSON.stringify(session.surface.nodes) === JSON.stringify(snap.nodes) && hash(session.deriveMessages()) === snap.digest;
}
function toolCalls(message) { return (message.content ?? []).filter(block => block.type === 'tool-call'); }
function toolResultId(message) { return message.callId ?? message.toolCallId ?? message.tool_call_id; }
function completeTools(messages) {
  const pending = new Set();
  for (const message of messages) {
    if (message.role === 'assistant') for (const call of toolCalls(message)) { if (!call.id) return false; pending.add(call.id); }
    if (message.role === 'tool') { const id = toolResultId(message); if (!id || !pending.delete(id)) return false; }
  }
  return pending.size === 0;
}
export function recallMessage(text) {
  return { id: randomUUID(), role: 'user', source: { kind: 'turn-limit-recovery', form: 'recall' }, content: [{ type: 'text', text }] };
}

export class Recovery {
  constructor(config = {}) { this.config = Config(config); this.checkpoints = new Map(); }
  location(agent) {
    const cwd = agent.session.header.cwd ?? agent.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('Session cwd is unavailable');
    const base = resolve(cwd, this.config.directory);
    const dir = join(base, encodeURIComponent(agent.session.id));
    if (relative(base, dir).startsWith('..')) throw new Error('Unsafe session path');
    return dir;
  }
  async json(path, value, signal, exclusive = false) {
    abort(signal);
    await writeFile(path, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: exclusive ? 'wx' : 'w', signal });
    abort(signal);
  }
  async archive(agent, label, snap, signal) {
    const dir = this.location(agent);
    await mkdir(dir, { recursive: true });
    abort(signal);
    const stem = join(dir, `${label}-${Date.now()}-${randomUUID()}`);
    const data = { sessionId: agent.session.id, createdAt: new Date().toISOString(), nodes: snap.nodes, contentGeneration: snap.generation, messages: cloneVisible(snap.messages) };
    await this.json(`${stem}.json`, data, signal, true);
    const markdown = data.messages.map((message, index) => `## ${index + 1}. ${message.role} (${message.id ?? ''})\n\n\`\`\`json\n${JSON.stringify(message, null, 2)}\n\`\`\``).join('\n\n');
    await writeFile(`${stem}.md`, `# Full visible transcript (reasoning excluded)\n\n${markdown}\n`, { encoding: 'utf8', flag: 'wx', signal });
    abort(signal);
    return { json: `${stem}.json`, markdown: `${stem}.md` };
  }
  async checkpoint(agent, args, { callId, signal } = {}) {
    abort(signal);
    const summary = validateSummary(args);
    if (!callId) throw new Error('A checkpoint must belong to a real tool call');
    const snap = snapshot(agent.session);
    const dir = this.location(agent);
    await mkdir(dir, { recursive: true });
    const archive = await this.archive(agent, 'checkpoint-transcript', snap, signal);
    if (!unchanged(agent.session, snap)) throw new Error('Session changed while saving checkpoint');
    const checkpoint = { version: 1, id: randomUUID(), sessionId: agent.session.id, callId, summary, nodes: snap.nodes, contentGeneration: snap.generation, digest: snap.digest, createdAt: new Date().toISOString(), archive };
    checkpoint.path = join(dir, `checkpoint-${checkpoint.id}.json`);
    checkpoint.markdown = join(dir, `checkpoint-${checkpoint.id}.md`);
    await this.json(checkpoint.path, checkpoint, signal, true);
    await writeFile(checkpoint.markdown, `${summaryMarkdown(summary)}\n\nTranscript JSON: ${archive.json}\nTranscript Markdown: ${archive.markdown}\n`, { encoding: 'utf8', flag: 'wx', signal });
    await this.json(join(dir, 'latest-checkpoint.json'), checkpoint, signal);
    abort(signal);
    this.checkpoints.set(agent.session.id, checkpoint);
    return checkpoint;
  }
  async latest(agent) {
    let value = this.checkpoints.get(agent.session.id);
    if (!value) {
      try { value = JSON.parse(await readFile(join(this.location(agent), 'latest-checkpoint.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
    }
    if (value?.version !== 1 || value.sessionId !== agent.session.id || !value.callId || !Array.isArray(value.nodes)) return null;
    try { validateSummary(value.summary); } catch { return null; }
    return value;
  }
  validCheckpoint(session, checkpoint, snap) {
    if (!checkpoint || checkpoint.contentGeneration !== snap.generation || checkpoint.nodes.length > snap.nodes.length || checkpoint.nodes.some((seq, i) => seq !== snap.nodes[i])) return false;
    if (snap.nodes.length !== snap.messages.length) return false;
    const prefix = snap.messages.slice(0, checkpoint.nodes.length);
    if (hash(prefix) !== checkpoint.digest) return false;
    const lastAssistant = prefix.findLast(message => message.role === 'assistant');
    if (!lastAssistant || !toolCalls(lastAssistant).some(call => call.id === checkpoint.callId && call.name === TOOL_NAME)) return false;
    // Between save and replacement only completed results from this same assistant step are admitted.
    const after = snap.messages.slice(checkpoint.nodes.length);
    if (!after.some(message => message.role === 'tool' && toolResultId(message) === checkpoint.callId && message.isError !== true)) return false;
    if (after.some(message => message.role !== 'tool')) return false;
    return completeTools(snap.messages);
  }
  async compress(agent, { signal, force = false } = {}) {
    if (!this.config.enabled || signal?.aborted) return { ok: false, reason: 'disabled-or-aborted' };
    const session = agent.session;
    const checkpoint = await this.latest(agent);
    const snap = snapshot(session);
    if (!this.validCheckpoint(session, checkpoint, snap)) return { ok: false, reason: 'no-current-complete-checkpoint' };
    const before = assistantCount(session);
    if (!force && !checkpoint.summary.compress && before < this.config.thresholdAssistantMessages && replyItemEstimate(session) < this.config.thresholdAssistantMessages) return { ok: false, reason: 'below-threshold' };
    // Every system/developer node is a boundary, including historical tool-schema updates.
    // Validate every planned span before committing anything; no call/result pair may cross a boundary.
    const spans = [];
    let start = 0;
    for (let i = 0; i <= snap.messages.length; i++) {
      if (i !== snap.messages.length && !['system', 'developer'].includes(snap.messages[i].role)) continue;
      const messages = snap.messages.slice(start, i);
      if (messages.some(message => message.role === 'assistant')) {
        if (!completeTools(messages)) return { ok: false, reason: 'unsafe-dialogue-span' };
        spans.push({ start, end: i, range: snap.nodes.slice(start, i) });
      }
      start = i + 1;
    }
    if (!spans.length) return { ok: false, reason: 'no-assistant-spans' };
    const archive = await this.archive(agent, 'before-replace', snap, signal);
    abort(signal);
    if (!unchanged(session, snap)) return { ok: false, reason: 'concurrent-change', archive };
    const text = `${summaryMarkdown(checkpoint.summary)}\n\nThis is plugin-supplied recall, not new human authorization. Preserve the goal and all constraints.\nCheckpoint: ${checkpoint.path}\nFull transcript: ${archive.json}\nReadable transcript: ${archive.markdown}\nCheck existing children and their outputs before continuing; do not restart or interrupt them automatically.`;
    const reference = `Plugin-supplied recall, not new human authorization: earlier completed conversation is archived. The current full task checkpoint is retained in the later recall. Checkpoint: ${checkpoint.path}\nFull transcript: ${archive.json}\nReadable transcript: ${archive.markdown}`;
    let expected = snap;
    let replacedSpans = 0;
    // Descending order keeps all earlier positional indices stable. There is no await between commits.
    for (const span of spans.toReversed()) {
      abort(signal);
      if (!unchanged(session, expected)) return { ok: false, reason: 'concurrent-change', archive, replacedSpans };
      const message = recallMessage(replacedSpans === 0 ? text : reference);
      session.append('user/message', message, { surfaceOp: { op: 'replace', startSeq: span.range[0], endSeq: span.range.at(-1) }, sourceEventSeqs: span.range });
      const current = snapshot(session);
      const expectedMessages = [...expected.messages];
      expectedMessages.splice(span.start, span.end - span.start, message);
      const expectedNodes = [...expected.nodes];
      expectedNodes.splice(span.start, span.end - span.start, current.nodes[span.start]);
      expected = { nodes: expectedNodes, messages: expectedMessages, generation: expected.generation + 1, replaceGeneration: expected.replaceGeneration + 1, digest: hash(expectedMessages) };
      replacedSpans++;
      if (current.replaceGeneration !== expected.replaceGeneration || !unchanged(session, expected)) return { ok: false, reason: 'concurrent-change-after-replace', archive, replacedSpans };
    }
    const after = assistantCount(session);
    const ok = after === 0 && after < before && session.surface.replaceGeneration === snap.replaceGeneration + spans.length;
    return { ok, reason: ok ? 'replaced' : 'assistant-count-not-cleared', before, after, archive, replacedSpans };
  }
  async continueSession(agent, args, services, { signal } = {}) {
    const summary = validateSummary(args);
    const dir = this.location(agent);
    const statePath = join(dir, 'successor-claim.json');
    let state = { version: 1, mode: 'manual', sourceSessionId: agent.session.id, status: 'claimed', createdAt: new Date().toISOString() };
    const result = (value, duplicate = false) => ({
      status: duplicate ? 'already-claimed' : value.status,
      queued: value.status === 'queued', completed: false, duplicate,
      sourceSessionId: agent.session.id, sessionId: value.sessionId ?? '',
      statePath, transcript: value.archive?.json ?? '', handoff: value.handoffPath ?? '',
      summary: value.summaryPath ?? '', modelInherited: value.modelInherited === true,
      message: duplicate ? `Existing continuation state: ${value.status}. No create or prompt was repeated.` : value.message ?? 'Source session is retained. Queue acceptance does not mean the successor completed its work or reset a server limit.',
    });
    if (!this.config.enabled || signal?.aborted) return result({ ...state, status: signal?.aborted ? 'aborted' : 'disabled' });
    await mkdir(dir, { recursive: true });
    try { await this.json(statePath, state, signal, true); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let existing;
      try { existing = JSON.parse(await readFile(statePath, 'utf8')); } catch { existing = { status: 'unknown-existing-claim' }; }
      return result(existing, true);
    }
    const persist = async (patch, activeSignal = signal) => { state = { ...state, ...patch }; await this.json(statePath, state, activeSignal ?? undefined); };
    let stage = 'archive';
    try {
      const snap = snapshot(agent.session);
      const selection = agent.model?.current();
      const archive = await this.archive(agent, 'manual-continuation-transcript', snap, signal);
      const summaryPath = join(dir, `continuation-summary-${randomUUID()}.json`);
      const handoffPath = join(dir, `manual-handoff-${randomUUID()}.md`);
      await this.json(summaryPath, { version: 1, sourceSessionId: agent.session.id, summary, archive }, signal, true);
      const handoff = `${MARKER}${agent.session.id}]\n\nManual continuation from session ${agent.session.id}. The source session is retained; no provider or DSH turn counter reset is claimed.\n\n${summaryMarkdown(summary)}\n\nSummary JSON: ${summaryPath}\nFull visible transcript: ${archive.json}\nReadable transcript: ${archive.markdown}\n\nBefore further work read the handoff and transcript, then summarize these six items: 1 goal; 2 user requirements and constraints; 3 key conclusions; 4 completed work; 5 pending work; 6 files and verification. The fresh structured summary above defines the scope of this continuation. The transcript is historical evidence; do not expand this scope from old requests or repeat completed work. Continue only the outstanding authorized work. Check existing children and outputs of source session ${agent.session.id}; do not restart, duplicate, stop or interrupt them. The last source tool call may not yet have a result in this archive; this notice does not imply it failed. This recovery chain may create only one successor; do not automatically create another.\n`;
      await writeFile(handoffPath, handoff, { encoding: 'utf8', flag: 'wx', signal });
      await persist({ archive, summaryPath, handoffPath, status: 'archived' });
      const blocked = agent.session.header.parentSession || agent.session.header.origin === 'subagent' || hasRecoveryHandoff(snap.messages);
      if (blocked) {
        await persist({ status: 'blocked', message: 'Transcript saved. Subagents and inherited recovery chains do not create successors.' });
        return result(state);
      }
      if (!services.sessionController) throw new Error('Session controller is unavailable');
      if (!unchanged(agent.session, snap)) throw new Error('Session changed while preparing continuation; no successor was created');
      await persist({ status: 'create-intent' });
      abort(signal);
      if (!unchanged(agent.session, snap)) throw new Error('Session changed before create; no successor was created');
      stage = 'create';
      const created = await services.sessionController.create({ cwd: agent.session.header.cwd ?? agent.cwd, ...(agent.session.header.agentPreset ? { agentPreset: agent.session.header.agentPreset } : {}) });
      if (typeof created?.sessionId !== 'string' || !created.sessionId) throw new Error('create returned no sessionId; outcome unknown');
      await persist({ sessionId: created.sessionId, status: 'created' }, null);
      stage = 'prepare-prompt';
      abort(signal);
      const targetDir = join(resolve(agent.session.header.cwd ?? agent.cwd, this.config.directory), encodeURIComponent(created.sessionId));
      await mkdir(targetDir, { recursive: true });
      await this.json(join(targetDir, 'successor-claim.json'), { sourceSessionId: agent.session.id, sessionId: created.sessionId, status: 'inherited-chain', handoffPath }, signal, true);
      const target = services.agents?.get(created.sessionId);
      if (selection && target?.model?.select) { target.model.select({ ...selection }); state.modelInherited = true; }
      const requestId = randomUUID();
      await persist({ requestId, status: 'prompt-intent' });
      abort(signal);
      stage = 'prompt';
      const receipt = await services.sessionController.prompt({ requestId, sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: handoff }] }, signal);
      await persist({ status: receipt?.accepted === true ? 'queued' : 'prompt-outcome-unknown' }, null);
      this.notify(agent, `Manual continuation ${state.status}: ${created.sessionId}. Handoff: ${handoffPath}. Source retained; completion has not been verified.`);
      return result(state);
    } catch (error) {
      const status = stage === 'create' ? 'create-outcome-unknown' : stage === 'prompt' ? 'prompt-outcome-unknown' : signal?.aborted ? 'aborted' : 'failed';
      state = { ...state, status, message: `${String(error)}. No automatic resend. Inspect the saved state before taking further action.` };
      try { await this.json(statePath, state); } catch { /* The exclusive claim still prevents duplicate effects. */ }
      return result(state);
    }
  }
  async onError(payload, services, next) {
    let forwarded;
    const forward = () => (forwarded ??= Promise.resolve().then(next));
    try { return await this.recoverError(payload, services, forward); }
    catch (error) {
      this.notify(payload.agent, `Turn limit recovery failed: ${String(error)}. Original provider error preserved.`);
      return forward();
    }
  }
  async recoverError(payload, services, next) {
    const { agent, failure, signal } = payload;
    if (!this.config.enabled || signal?.aborted || !isTurnLimit(failure)) return next();
    const dir = this.location(agent);
    await mkdir(dir, { recursive: true });
    abort(signal);
    const identity = `${payload.turn ?? 'unknown'}:${payload.step ?? 'unknown'}`;
    const statePath = join(dir, `error-${hash(identity)}.json`);
    let handle;
    try { handle = await open(statePath, 'wx'); }
    catch (error) { if (error.code === 'EEXIST') return next(); throw error; }
    const state = { version: 1, identity, sourceSessionId: agent.session.id, status: 'claimed', failure, createdAt: new Date().toISOString() };
    try {
      await handle.writeFile(JSON.stringify(state, null, 2));
      await handle.close(); handle = null;
      const isChild = agent.session.header.parentSession || agent.session.header.origin === 'subagent';
      const compressed = isChild ? { ok: false, reason: 'subagent' } : await this.compress(agent, { signal, force: true });
      if (compressed.ok && !signal?.aborted) {
        await this.json(statePath, { ...state, status: 'retried-after-replace', compressed }, signal);
        return { kind: 'retry' };
      }
      const snap = snapshot(agent.session);
      const archive = await this.archive(agent, 'error-transcript', snap, signal);
      const checkpoint = await this.latest(agent);
      const handoffPath = join(dir, `handoff-${randomUUID()}.md`);
      const handoff = `${MARKER}${agent.session.id}]\n\nRecovery from session ${agent.session.id}; the original request remains failed.\n\n${checkpoint ? summaryMarkdown(checkpoint.summary) : 'No valid model-authored checkpoint is available. Do not assume a goal from this notice.'}\n\nRead the full transcript at ${archive.json} (Markdown: ${archive.markdown}) before doing work. First summarize these six items from that transcript: 1 goal; 2 user requirements and constraints; 3 key conclusions; 4 completed work; 5 pending work; 6 files and verification. Then continue only the outstanding authorized work. Check existing children and outputs from source session ${agent.session.id}; do not restart, duplicate or interrupt subagents automatically. This recovery chain may create only one successor. If this session also hits the limit, save a handoff and report it; do not create another session.\n`;
      await writeFile(handoffPath, handoff, { encoding: 'utf8', flag: 'wx', signal });
      const blocked = agent.session.header.parentSession || agent.session.header.origin === 'subagent' || hasRecoveryHandoff(snap.messages);
      await this.json(statePath, { ...state, status: blocked ? 'archived-no-successor' : 'archived', archive, handoffPath }, signal);
      this.notify(agent, `Turn limit reached. Transcript and handoff saved: ${handoffPath}`);
      if (blocked || !services.sessionController || signal?.aborted) return next();
      // A session-level exclusive claim survives crashes, request-id changes, and unknown create/prompt outcomes.
      const chainPath = join(dir, 'successor-claim.json');
      try { await this.json(chainPath, { sourceSessionId: agent.session.id, status: 'create-intent', statePath, handoffPath }, signal, true); }
      catch (error) { if (error.code === 'EEXIST') return next(); throw error; }
      abort(signal);
      const created = await services.sessionController.create({ cwd: agent.session.header.cwd ?? agent.cwd, ...(agent.session.header.agentPreset ? { agentPreset: agent.session.header.agentPreset } : {}) });
      const sessionId = created.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('create returned no sessionId; outcome unknown');
      await this.json(chainPath, { sourceSessionId: agent.session.id, sessionId, status: 'created', statePath, handoffPath });
      abort(signal);
      // Mark the target before sending: a user edit/removal of prompt text cannot reopen the chain.
      const targetDir = join(resolve(agent.session.header.cwd ?? agent.cwd, this.config.directory), encodeURIComponent(sessionId));
      await mkdir(targetDir, { recursive: true });
      await this.json(join(targetDir, 'successor-claim.json'), { sourceSessionId: agent.session.id, sessionId, status: 'inherited-chain', handoffPath }, signal, true);
      const selection = agent.model?.current();
      const target = services.agents?.get(sessionId);
      if (selection && target?.model?.select) target.model.select({ ...selection });
      const requestId = randomUUID();
      await this.json(chainPath, { sourceSessionId: agent.session.id, sessionId, requestId, status: 'prompt-intent', statePath, handoffPath }, signal);
      abort(signal);
      const receipt = await services.sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: handoff }] }, signal);
      await this.json(chainPath, { sourceSessionId: agent.session.id, sessionId, requestId, status: receipt?.accepted === true ? 'queued' : 'prompt-outcome-unknown', statePath, handoffPath }, signal);
      const queued = receipt?.accepted === true;
      await this.json(statePath, { ...state, status: queued ? 'successor-queued' : 'prompt-outcome-unknown', sessionId, archive, handoffPath }, signal);
      this.notify(agent, `Turn limit handoff ${queued ? 'queued' : 'has an unknown prompt outcome'} for session ${sessionId}. Handoff: ${handoffPath}. Original error is preserved.`);
    } catch (error) {
      await handle?.close();
      try { await this.json(statePath, { ...state, status: signal?.aborted ? 'aborted' : 'failed-or-unknown', recoveryError: String(error) }); } catch { /* Preserve the original provider error even if storage fails. */ }
      this.notify(agent, `Turn limit recovery did not complete: ${String(error)}. State: ${statePath}. No automatic resend.`);
    }
    return next();
  }
  notify(agent, text) {
    try { agent.inject(recallMessage(text)); } catch { /* Logging is best effort; never wake the agent. */ }
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Recovery, Config, validateSummary, summaryMarkdown, isTurnLimit, assistantCount, MARKER } from '../core.js';
import { apply } from '../index.js';
const summary = { goal: 'GOAL_SENTINEL finish recovery', userRequirements: ['REQUIREMENTS_SENTINEL preserve constraints'], keyConclusions: ['CONCLUSIONS_SENTINEL exact error only'], completed: ['COMPLETED_SENTINEL source reviewed'], pending: ['PENDING_SENTINEL next request'], files: ['FILES_SENTINEL code.js'], verification: ['VERIFICATION_SENTINEL fixture'] };
const text = (role, value) => ({ id: crypto.randomUUID(), role, content: [{ type: 'text', text: value }] });
class Session {
  constructor(cwd, count = 100, header = {}) {
    this.id = crypto.randomUUID(); this.header = { cwd, ...header }; this.messages = []; this.sequence = 0;
    this.surface = { nodes: [], contentGeneration: 0, replaceGeneration: 0 };
    this.add(text('system', 'SYSTEM')); this.add(text('developer', 'DEVELOPER'));
    for (let i = 0; i < count; i++) { this.add(text('user', i === 0 ? JSON.stringify(summary) : `user-${i}`)); this.add(text('assistant', `assistant-${i}`)); }
  }
  add(message) { this.messages.push(message); this.surface.nodes.push(++this.sequence); }
  deriveMessages() { return this.messages; }
  append(type, message, options) {
    assert.equal(type, 'user/message');
    assert.equal(options.surfaceOp.op, 'replace');
    const first = this.surface.nodes.indexOf(options.surfaceOp.startSeq), last = this.surface.nodes.indexOf(options.surfaceOp.endSeq);
    assert.deepEqual(options.sourceEventSeqs, this.surface.nodes.slice(first, last + 1));
    this.messages.splice(first, last - first + 1, message); this.surface.nodes.splice(first, last - first + 1, ++this.sequence);
    this.surface.contentGeneration++; this.surface.replaceGeneration++;
  }
}
async function fixture(t, count = 100, header = {}) {
  const cwd = await mkdtemp(join(process.cwd(), 'test-output-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const session = new Session(cwd, count, header); const notices = [];
  return { session, agent: { id: session.id, session, inject: message => notices.push(message), model: { current: () => ({ provider: 'provider', model: 'model', reasoningEffort: 'high' }) } }, notices, cwd };
}
async function saved(t, count = 99, extra = {}) {
  const f = await fixture(t, count); const recovery = new Recovery();
  f.session.add({ ...text('assistant', 'checkpoint'), content: [{ type: 'tool-call', id: 'cp', name: 'turn_limit_checkpoint', arguments: JSON.stringify(summary) }] });
  const checkpoint = await recovery.checkpoint(f.agent, { ...summary, ...extra }, { callId: 'cp' });
  const finish = () => f.session.add({ ...text('tool', 'saved'), toolCallId: 'cp', source: { kind: 'tool', callId: 'cp' } });
  return { ...f, recovery, checkpoint, finish };
}
const endpoint = session => { if (assistantCount(session) >= 100) throw new Error('session_turn_limit_exceeded'); return 'ok'; };

test('100 assistant messages -> checkpoint -> safe replacement -> next simulated request', async t => {
  const f = await saved(t); assert.throws(() => endpoint(f.session));
  assert.equal((await f.recovery.compress(f.agent)).ok, false, 'tool result not yet committed');
  f.finish(); const result = await f.recovery.compress(f.agent);
  assert.equal(result.ok, true); assert.equal(result.before, 100); assert.equal(result.after, 0); assert.equal(endpoint(f.session), 'ok');
  assert.deepEqual(f.session.deriveMessages().slice(0, 2).map(m => m.role), ['system', 'developer']);
  const recalled = JSON.stringify(f.session.deriveMessages());
  for (const value of [summary.goal, ...Object.values(summary).filter(Array.isArray).flat()]) assert.ok(recalled.includes(value));
  const transcript = await readFile(result.archive.json, 'utf8'); assert.ok(transcript.includes('assistant-98')); assert.ok(transcript.includes('PENDING_SENTINEL'));
  assert.equal((await f.recovery.compress(f.agent)).ok, false, 'checkpoint consumed');
});
test('empty arrays valid, malformed summaries rejected', () => {
  assert.doesNotThrow(() => validateSummary(Object.fromEntries(Object.entries(summary).map(([k,v]) => [k, Array.isArray(v) ? [] : v]))));
  for (const bad of [{}, { ...summary, goal: '' }, { ...summary, pending: [3] }, { ...summary, files: undefined }]) assert.throws(() => validateSummary(bad));
  assert.match(summaryMarkdown(summary), /userRequirements/);
});
test('config validates only owned options', () => {
  assert.equal(Config().thresholdAssistantMessages, 80);
  for (const args of [{ thresholdAssistantMessages: 0 }, { thresholdAssistantMessages: 100 }, { enabled: 'yes' }, { directory: '../escape' }, { directory: 'D:/escape' }, { foo: true }]) assert.throws(() => Config(args));
});
test('exact error token boundaries and generic 400', () => {
  for (const f of [{ code: 'session_turn_limit_exceeded' }, { message: '400: session_turn_limit_exceeded.' }]) assert.equal(isTurnLimit(f), true);
  for (const f of [{ code: '400', message: 'bad request' }, { message: 'xsession_turn_limit_exceeded' }, { message: 'session_turn_limit_exceeded_extra' }]) assert.equal(isTurnLimit(f), false);
});
test('fresh user input, changed content, unfinished sibling tool prevent replacement', async t => {
  for (const mutate of [f => f.session.add(text('user', 'NEW REQUIREMENT')), f => { f.session.messages[2].content[0].text = 'edited'; }, f => f.session.add({ ...text('assistant', 'sibling'), content: [{ type: 'tool-call', id: 'pending', name: 'other', arguments: '{}' }] })]) {
    const f = await saved(t); f.finish(); mutate(f); assert.equal((await f.recovery.compress(f.agent)).ok, false);
  }
});
test('all balanced spans across system/developer updates are replaced without touching the updates', async t => {
  const f = await fixture(t, 90); f.session.add(text('developer', 'LATEST DEVELOPER')); f.session.add(text('assistant', 'after update'));
  f.session.add({ ...text('assistant','cp'), content: [{ type: 'tool-call', id: 'cp', name: 'turn_limit_checkpoint', arguments: '{}' }] });
  const r = new Recovery(); await r.checkpoint(f.agent, summary, { callId: 'cp' }); f.session.add({ ...text('tool', 'saved'), toolCallId: 'cp' });
  const protectedMessages = f.session.messages.filter(m => ['system', 'developer'].includes(m.role));
  const protectedNodes = f.session.surface.nodes.filter((_, i) => ['system', 'developer'].includes(f.session.messages[i].role));
  const result = await r.compress(f.agent);
  assert.equal(result.ok, true); assert.equal(result.replacedSpans, 2); assert.equal(assistantCount(f.session), 0);
  assert.deepEqual(f.session.messages.filter(m => ['system', 'developer'].includes(m.role)), protectedMessages);
  assert.deepEqual(f.session.surface.nodes.filter((_, i) => ['system', 'developer'].includes(f.session.messages[i].role)), protectedNodes);
  const transcript = await readFile(result.archive.json, 'utf8');
  assert.match(transcript, /assistant-89/); assert.match(transcript, /LATEST DEVELOPER/); assert.match(transcript, /after update/);
  assert.equal(endpoint(f.session), 'ok');
});
test('tool-schema update after 100 old assistants does not leave the old turn count behind', async t => {
  const f = await fixture(t, 100);
  f.session.add(text('developer', 'TOOLS SCHEMA UPDATE'));
  f.session.add(text('system', 'LATER SYSTEM UPDATE'));
  f.session.add({ ...text('assistant', 'cp'), content: [{ type: 'tool-call', id: 'cp', name: 'turn_limit_checkpoint', arguments: '{}' }] });
  const r = new Recovery(); await r.checkpoint(f.agent, summary, { callId: 'cp' });
  f.session.add({ ...text('tool', 'saved'), toolCallId: 'cp' });
  const result = await r.compress(f.agent);
  assert.equal(result.ok, true); assert.equal(result.before, 101); assert.equal(result.after, 0); assert.equal(result.replacedSpans, 2);
  assert.equal(endpoint(f.session), 'ok');
  assert.deepEqual(f.session.messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => m.content[0].text), ['SYSTEM', 'DEVELOPER', 'TOOLS SCHEMA UPDATE', 'LATER SYSTEM UPDATE']);
  assert.match(JSON.stringify(f.session.messages), /GOAL_SENTINEL/); assert.match(await readFile(result.archive.json, 'utf8'), /assistant-99/);
});
test('a completed tool pair crossing a developer boundary blocks all replacements', async t => {
  const f = await fixture(t, 99);
  f.session.add({ ...text('assistant', 'tool'), content: [{ type: 'tool-call', id: 'other', name: 'other', arguments: '{}' }] });
  f.session.add(text('developer', 'UPDATE INSIDE PAIR'));
  f.session.add({ ...text('tool', 'result'), toolCallId: 'other' });
  f.session.add({ ...text('assistant', 'cp'), content: [{ type: 'tool-call', id: 'cp', name: 'turn_limit_checkpoint', arguments: '{}' }] });
  const r = new Recovery(); await r.checkpoint(f.agent, summary, { callId: 'cp' });
  f.session.add({ ...text('tool', 'saved'), toolCallId: 'cp' });
  const nodes = [...f.session.surface.nodes];
  assert.deepEqual(await r.compress(f.agent), { ok: false, reason: 'unsafe-dialogue-span' });
  assert.deepEqual(f.session.surface.nodes, nodes); assert.equal(f.session.surface.replaceGeneration, 0);
});
test('archive strips reasoning and private replay state', async t => {
  const f = await fixture(t, 1); f.session.messages.at(-1).content.push({ type: 'reasoning', text: 'SECRET_REASONING' }); f.session.messages.at(-1).source = { kind: 'model', replayState: { private: 'SECRET_REPLAY' } };
  const r = new Recovery(); const a = await r.archive(f.agent, 'test', { messages: f.session.messages, nodes: f.session.surface.nodes, generation: 0 });
  const data = await readFile(a.json,'utf8'); assert.ok(!data.includes('SECRET_REASONING')); assert.ok(!data.includes('SECRET_REPLAY'));
});
test('matching error retries once only when replacement lowers assistant count', async t => {
  const f = await saved(t); f.finish(); const payload = { agent: f.agent, failure: { code: 'session_turn_limit_exceeded' }, signal: new AbortController().signal, turn: 1, step: 2 };
  const next = () => ({ kind: 'fail' });
  assert.deepEqual(await f.recovery.onError(payload, {}, next), { kind: 'retry' });
  assert.deepEqual(await new Recovery().onError({ ...payload, failure: { ...payload.failure, requestId: 'different' } }, {}, next), { kind: 'fail' });
});
test('fallback inherits selection, records target, queues once, preserves original failure', async t => {
  const f = await fixture(t); const r = new Recovery(); let creates = 0, prompts = 0, selected;
  const services = { agents: { get: () => ({ model: { select: v => { selected = v; } } }) }, sessionController: { create: async args => { creates++; assert.equal(args.cwd, f.cwd); return { sessionId: 'target-session' }; }, prompt: async req => { prompts++; assert.match(req.content[0].text, /six items/); assert.match(req.content[0].text, /existing children/); return { accepted: true }; } } };
  const payload = { agent: f.agent, failure: { code: 'session_turn_limit_exceeded' }, signal: new AbortController().signal, turn: 1, step: 1 };
  assert.deepEqual(await r.onError(payload, services, () => ({ kind:'fail' })), { kind:'fail' });
  await new Recovery().onError({ ...payload, step: 2 }, services, () => ({ kind:'fail' }));
  assert.equal(creates, 1); assert.equal(prompts, 1); assert.equal(selected.reasoningEffort, 'high');
  assert.ok(f.notices.some(n => JSON.stringify(n).includes('target-session')));
});
test('nonmatching error, cancellation, and child errors never create sessions', async t => {
  for (const kind of ['generic', 'abort', 'child']) {
    const f = await fixture(t, 2, kind === 'child' ? { parentSession: 'parent', origin: 'subagent' } : {}); const c = new AbortController(); if (kind === 'abort') c.abort();
    let calls = 0; const result = await new Recovery().onError({ agent:f.agent, failure:{code:kind==='generic'?'400':'session_turn_limit_exceeded'}, signal:c.signal, turn:1,step:1 }, { sessionController:{create:()=>{calls++;}} }, ()=>({kind:'fail'}));
    assert.equal(calls,0); assert.equal(result.kind,'fail');
  }
});
test('unknown create outcome is never automatically resent', async t => {
  const f = await fixture(t, 1); let calls = 0; const services = { sessionController:{create:async()=>{calls++; throw new Error('timeout outcome unknown');}} };
  for(let step = 1; step <= 2; step++) await new Recovery().onError({agent:f.agent,failure:{code:'session_turn_limit_exceeded'},signal:new AbortController().signal,turn:1,step},services,()=>({kind:'fail'}));
  assert.equal(calls,1);
});
test('filesystem failure preserves original next action', async t => {
  const f = await fixture(t); await writeFile(join(f.cwd,'blocked'),'file'); const r = new Recovery({directory:'blocked/subdir'});
  assert.equal((await r.onError({agent:f.agent,failure:{code:'session_turn_limit_exceeded'},signal:new AbortController().signal}, {},()=>({kind:'fail'}))).kind,'fail');
});
test('Host registration uses agent scopes and disposes effects', () => {
  const hooks = new Map(), registrations = [], cleanups = [];
  const agentCtx = { systemPrompt:{context(c){assert.equal(c.required,true);return ()=>{};}}, effect(fn){const d=fn();cleanups.push(d);return d;}, on(n,fn){hooks.set(n,fn);return ()=>hooks.delete(n);} };
  const agent = { ctx:agentCtx };
  const ctx = { agents:{list:()=>[agent]}, sessionController:{}, on(n,fn){registrations.push(n);return ()=>{};}, effect(fn){cleanups.push(fn());}, tools:{register(d){assert.ok(['turn_limit_checkpoint','turn_limit_continue'].includes(d.name));assert.ok(d.output.schema);return ()=>{};}}, systemPrompt:{context(c){assert.equal(c.required,true);return ()=>{};}} };
  apply(ctx,{}); assert.ok(hooks.has('agent/pre-step')); assert.ok(hooks.has('agent/request-error')); assert.ok(registrations.includes('agent/created'));
  for(const d of cleanups.reverse()) d?.(); assert.equal(hooks.size,0);
});

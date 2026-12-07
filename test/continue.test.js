import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Recovery } from '../core.js';
import { apply } from '../index.js';
const summary = { goal: 'manual continuation test only', userRequirements: ['no production changes'], keyConclusions: ['old history remains'], completed: ['archive implementation'], pending: ['read and acknowledge sentinel Z739'], files: [], verification: [] };
async function fixture(t, header = {}) {
  const cwd = await mkdtemp(join(process.cwd(), 'test-output-')); t.after(() => rm(cwd, { recursive: true, force: true }));
  const messages = [{ role:'user', content:[{type:'text',text:'original task sentinel FULL_TRANSCRIPT'}] }, { role:'assistant', content:[{type:'text',text:'original reply'},{type:'reasoning',text:'PRIVATE_REASONING'}], source:{replayState:'PRIVATE_REPLAY'} }];
  const agent = { session: { id: crypto.randomUUID(), header:{cwd,agentPreset:'preset',...header}, surface:{nodes:[1,2],contentGeneration:0,replaceGeneration:0}, deriveMessages:()=>messages }, model:{current:()=>({provider:'provider',model:'model',reasoningEffort:'high'})}, inject(){} };
  let creates=0,prompts=0,selection,request;
  const services={agents:{get:()=>({model:{select:s=>{selection=s;}}})},sessionController:{create:async args=>{creates++;assert.equal(args.cwd,cwd);assert.equal(args.agentPreset,'preset');return{sessionId:'successor'};},prompt:async req=>{prompts++;request=req;return{accepted:true};}}};
  return {agent,messages,cwd,services,get creates(){return creates;},get prompts(){return prompts;},get selection(){return selection;},get request(){return request;}};
}
test('manual continuation archives fresh summary without a checkpoint, inherits route and queues once',async t=>{
  const f=await fixture(t),r=new Recovery(); const before=JSON.stringify(f.messages);
  await writeFile(join(f.cwd,'stale-checkpoint.json'),'invalid checkpoint irrelevant');
  const result=await r.continueSession(f.agent,summary,f.services);
  assert.equal(result.status,'queued');assert.equal(result.queued,true);assert.equal(result.completed,false);assert.equal(result.modelInherited,true);assert.equal(result.sessionId,'successor');
  assert.deepEqual(f.selection,{provider:'provider',model:'model',reasoningEffort:'high'});assert.equal(f.request.mode,'queue');
  for(const value of [summary.goal,...Object.values(summary).filter(Array.isArray).flat()])assert.ok(f.request.content[0].text.includes(value));
  assert.match(f.request.content[0].text,/existing children/);assert.match(f.request.content[0].text,/source tool call may not yet have a result/);
  const archive=await readFile(result.transcript,'utf8');assert.match(archive,/FULL_TRANSCRIPT/);assert.ok(!archive.includes('PRIVATE_REASONING'));assert.ok(!archive.includes('PRIVATE_REPLAY'));
  assert.equal(JSON.stringify(f.messages),before);assert.equal(f.agent.session.surface.replaceGeneration,0);
  const duplicate=await new Recovery().continueSession(f.agent,summary,f.services);assert.equal(duplicate.duplicate,true);assert.equal(duplicate.sessionId,'successor');assert.equal(f.creates,1);assert.equal(f.prompts,1);
  const target={...f.agent,session:{...f.agent.session,id:'successor'}};assert.equal((await new Recovery().continueSession(target,summary,f.services)).duplicate,true);assert.equal(f.creates,1);
});
test('manual duplicate calls race for one durable exclusive claim',async t=>{
  const f=await fixture(t);const results=await Promise.all([new Recovery().continueSession(f.agent,summary,f.services),new Recovery().continueSession(f.agent,summary,f.services)]);
  assert.equal(f.creates,1);assert.equal(f.prompts,1);assert.equal(results.filter(r=>r.duplicate).length,1);
});
test('unknown create or prompt outcome and unaccepted prompt never resend',async t=>{
  for(const stage of ['create','prompt','unaccepted']){
    const f=await fixture(t);let attempts=0;
    if(stage==='create')f.services.sessionController.create=async()=>{attempts++;throw new Error('create transport timeout');};
    else f.services.sessionController.prompt=async()=>{attempts++;if(stage==='prompt')throw new Error('prompt transport timeout');return{};};
    const result=await new Recovery().continueSession(f.agent,summary,f.services);
    assert.equal(result.status,stage==='create'?'create-outcome-unknown':'prompt-outcome-unknown');assert.equal(result.queued,false);assert.equal(result.completed,false);
    if(stage!=='create')assert.equal(result.sessionId,'successor');
    const duplicate=await new Recovery().continueSession(f.agent,summary,f.services);assert.equal(duplicate.duplicate,true);assert.equal(attempts,1);
  }
});
test('manual abort before start or after create never sends a prompt and preserves returned id',async t=>{
  for(const stage of ['before','created']){
    const f=await fixture(t),c=new AbortController();
    if(stage==='before')c.abort();else f.services.sessionController.create=async()=>{c.abort();return{sessionId:'returned-before-abort'};};
    const result=await new Recovery().continueSession(f.agent,summary,f.services,{signal:c.signal});
    assert.equal(result.status,'aborted');assert.equal(f.prompts,0);assert.equal(result.sessionId,stage==='created'?'returned-before-abort':'');
    if(stage==='created'){const state=JSON.parse(await readFile(result.statePath,'utf8'));assert.equal(state.sessionId,'returned-before-abort');}
  }
});
test('subagents archive but never create, malformed summary creates nothing',async t=>{
  const f=await fixture(t,{parentSession:'parent',origin:'subagent'});
  const result=await new Recovery().continueSession(f.agent,summary,f.services);assert.equal(result.status,'blocked');assert.match(await readFile(result.transcript,'utf8'),/FULL_TRANSCRIPT/);assert.equal(f.creates,0);
  await assert.rejects(()=>new Recovery().continueSession(f.agent,{goal:''},f.services),/goal must/);assert.equal(f.creates,0);
});
test('quoted source markers do not block continuation; only actual user handoff headers block',async t=>{
  const quoted=await fixture(t);quoted.messages[1].content[0].text="export const MARKER = '[turn-limit-recovery-chain:v1:';";
  assert.equal((await new Recovery().continueSession(quoted.agent,summary,quoted.services)).status,'queued');
  const inherited=await fixture(t);inherited.messages[0].content[0].text='[turn-limit-recovery-chain:v1:actual-source-id]\n\nManual continuation';
  assert.equal((await new Recovery().continueSession(inherited.agent,summary,inherited.services)).status,'blocked');assert.equal(inherited.creates,0);
});
test('fresh summary scopes the target and concurrent input prevents create',async t=>{
  const scoped=await fixture(t);await new Recovery().continueSession(scoped.agent,summary,scoped.services);assert.match(scoped.request.content[0].text,/fresh structured summary above defines the scope/);
  const f=await fixture(t),r=new Recovery(),archive=r.archive.bind(r);
  r.archive=async(...args)=>{const result=await archive(...args);f.messages[0].content[0].text='new user instruction';return result;};
  const result=await r.continueSession(f.agent,summary,f.services);assert.equal(result.status,'failed');assert.equal(f.creates,0);
});
test('manual tool registration exposes exactly seven required fields and cleanup',()=>{
  const definitions=new Map(),disposers=[];
  const ctx={agents:{list:()=>[]},sessionController:{},on:()=>()=>{},effect:fn=>disposers.push(fn()),tools:{register:d=>{definitions.set(d.name,d);return()=>definitions.delete(d.name);}}};
  apply(ctx);const tool=definitions.get('turn_limit_continue');assert.ok(tool);assert.deepEqual(tool.parameters.required,Object.keys(summary));assert.equal(tool.parameters.additionalProperties,false);assert.ok(!('compress' in tool.parameters.properties));
  for(const dispose of disposers)dispose();assert.equal(definitions.size,0);
});

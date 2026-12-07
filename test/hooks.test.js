import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { apply } from '../index.js';
import { Recovery } from '../core.js';
const summary={goal:'goal',userRequirements:['constraint'],keyConclusions:['conclusion'],completed:[],pending:['remaining'],files:[],verification:[]};
function host(agent) {
  const hooks=new Map(), contexts=[], cleanup=[]; let tool;
  agent.ctx={on(n,fn){hooks.set(n,fn);return()=>hooks.delete(n);},effect(fn){const d=fn();cleanup.push(d);return d;},systemPrompt:{context(value){contexts.push(value);return()=>{};}}};
  const ctx={agents:{list:()=>[agent]},sessionController:{},on(){return()=>{};},effect(fn){cleanup.push(fn());},tools:{register(definition){if(definition.name==='turn_limit_checkpoint')tool=definition;return()=>{};}}};
  apply(ctx); return{hooks,contexts,get tool(){return tool;},dispose(){for(const d of cleanup.reverse())d();}};
}
function session(cwd) {
  const messages=[{id:'sys',role:'system',content:[{type:'text',text:'system'}]}];
  for(let i=0;i<99;i++)messages.push({id:`a${i}`,role:'assistant',content:[{type:'text',text:`step ${i}`}]});
  messages.push({id:'call',role:'assistant',content:[{type:'tool-call',id:'cp',name:'turn_limit_checkpoint',arguments:JSON.stringify(summary)}]});
  const s={id:crypto.randomUUID(),header:{cwd},surface:{nodes:messages.map((_,i)=>i+1),contentGeneration:0,replaceGeneration:0},deriveMessages:()=>messages,append(type,m,metadata){const a=s.surface.nodes.indexOf(metadata.surfaceOp.startSeq),b=s.surface.nodes.indexOf(metadata.surfaceOp.endSeq);messages.splice(a,b-a+1,m);s.surface.nodes.splice(a,b-a+1,999);s.surface.contentGeneration++;s.surface.replaceGeneration++;}};
  s.finish=()=>{messages.push({id:'result',role:'tool',toolCallId:'cp',content:[{type:'text',text:'saved'}]});s.surface.nodes.push(101);};
  return s;
}
test('live entry prompt uses scoped closure and pre-step preserves waterfall decision and dynamic context',async t=>{
  const cwd=await mkdtemp(join(process.cwd(),'test-output-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const s=session(cwd), agent={session:s,inject(){}};const h=host(agent);t.after(()=>h.dispose());
  assert.match(h.contexts[0].text({scope:{},signal:new AbortController().signal}),/100 visible assistant/);
  await h.tool.execute(summary,{agent,callId:'cp',signal:new AbortController().signal});s.finish();
  const decision={kind:'enter',messages:[{role:'user',source:{kind:'runtime-context'},content:[{type:'text',text:'dynamic context'}]}],startsRequestSeries:true,extra:'keep'};
  let nextCalled=0;const actual=await h.hooks.get('agent/pre-step')({agent,messages:[],signal:new AbortController().signal},async()=>{nextCalled++;return decision;});
  assert.equal(actual,decision);assert.equal(nextCalled,1);assert.equal(s.surface.replaceGeneration,1);assert.equal(s.deriveMessages().filter(m=>m.role==='assistant').length,0);
});
test('live pre-step waits next and refuses pending human input',async t=>{
  const cwd=await mkdtemp(join(process.cwd(),'test-output-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const s=session(cwd),agent={session:s,inject(){}};const h=host(agent);t.after(()=>h.dispose());
  await h.tool.execute(summary,{agent,callId:'cp',signal:new AbortController().signal});s.finish();
  const decision={kind:'enter',messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text:'new requirement'}]}]};
  assert.equal(await h.hooks.get('agent/pre-step')({agent,messages:[],signal:new AbortController().signal},async()=>decision),decision);assert.equal(s.surface.replaceGeneration,0);
});
test('concurrent content generation change during archive prevents replacement',async t=>{
  const cwd=await mkdtemp(join(process.cwd(),'test-output-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const s=session(cwd),agent={session:s,inject(){}};const r=new Recovery();await r.checkpoint(agent,summary,{callId:'cp'});s.finish();
  const archive=r.archive.bind(r);r.archive=async(...args)=>{const result=await archive(...args);s.surface.contentGeneration++;return result;};
  assert.equal((await r.compress(agent)).reason,'concurrent-change');assert.equal(s.surface.replaceGeneration,0);
});
test('cancellation during create records returned id but never prompts',async t=>{
  const cwd=await mkdtemp(join(process.cwd(),'test-output-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const s=session(cwd),agent={session:s,inject(){}};const r=new Recovery(),controller=new AbortController();let prompts=0;
  const services={sessionController:{create:async()=>{controller.abort();return{sessionId:'created-before-abort'};},prompt:async()=>{prompts++;return{accepted:true};}}};
  await r.onError({agent,failure:{code:'session_turn_limit_exceeded'},turn:1,step:1,signal:controller.signal},services,()=>({kind:'fail'}));
  assert.equal(prompts,0);const state=JSON.parse(await readFile(join(r.location(agent),'successor-claim.json'),'utf8'));assert.equal(state.sessionId,'created-before-abort');assert.equal(state.status,'created');
});
test('reply-item warning catches one assistant with 105 tool calls without private replay', () => {
  const s={deriveMessages:()=>[{role:'assistant',source:{replayState:'private'},content:Array.from({length:105},(_,i)=>({type:'tool-call',id:String(i),name:'tool',arguments:'{}'}))}]};
  const h=host({session:s,inject(){}});
  assert.match(h.contexts[0].text({scope:{}}),/1 visible assistant messages and an estimated 106 reply items/);
  h.dispose();
});
test('next rejection is forwarded once without replaying side effects',async t=>{
  const r=new Recovery();let forwarded=0;await assert.rejects(()=>r.onError({agent:{inject(){}},failure:{code:'400'}},{},()=>{forwarded++;throw new Error('original failure');}),/original failure/);assert.equal(forwarded,1);
});

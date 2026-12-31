import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';
import { resolveCapToolCall } from '../src/core/cap-router.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { normalizeSettings } from '../src/core/settings.ts';

class CopyRepo extends MemoryRepo {
  async get(id) { return structuredClone(await super.get(id)); }
  async put(doc) { await super.put(structuredClone(doc)); }
}
const reply = (delta) => new Response(`data: ${JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})}\n\ndata: [DONE]\n\n`, {headers:{'content-type':'text/event-stream'}});
async function fixture(t) {
  globalThis.window ??= {setTimeout,clearTimeout,setInterval,clearInterval,addEventListener(){},removeEventListener(){},dispatchEvent(){}};
  globalThis.document ??= {visibilityState:'hidden',addEventListener(){},removeEventListener(){}};
  const a=createSession('A'), b=createSession('B'), repo=new CopyRepo(), app=new AppController();
  for(const d of [a,b]) { d.messages.push({id:`first-${d.id}`,at:1,role:'user',content:d.title}); await repo.put(d); }
  const called=Promise.withResolvers(), release=Promise.withResolvers(), requests=[];
  const old=fetch;
  globalThis.fetch=async (url,init)=>{
    if(String(url).includes('/~native/')) return new Response('',{status:404});
    requests.push(JSON.parse(init.body)); called.resolve();
    return requests.length===1 ? reply(await release.promise) : reply({content:'complete'});
  };
  t.after(()=>{release.resolve({content:'late'});app.stopPolling();globalThis.fetch=old;});
  const kv=new Map(); await app.init(repo,{get:k=>kv.get(k)??null,set:(k,v)=>kv.set(k,v),remove:k=>kv.delete(k)});
  app.updateSettings({providers:[{id:'p',name:'Test',baseUrl:'https://mock.local/v1',apiKey:'k',model:'gpt-4o'}],activeProvider:'p',followup:{enabled:false},autonomyMode:'yolo'});
  await app.selectSession(a.id);
  return {app,repo,a,b,called:called.promise,release:release.resolve,requests};
}

test('同会话双击在读库之前互斥',async t=>{
  const {app,release,requests}=await fixture(t);
  const first=app.send('one'), second=app.send('two'); release({content:'done'});
  assert.deepEqual(await Promise.all([first,second]),[true,false]); assert.equal(requests.length,1);
});
test('A 在后台通过按需工具重命名，只影响 A',async t=>{
  const {app,repo,a,b,called,release}=await fixture(t);
  const run=app.send('rename'); await called; await app.selectSession(b.id);
  release({tool_calls:[{index:0,id:'rename',type:'function',function:{name:'cap_call',arguments:JSON.stringify({tool:'session_manage',args:{action:'rename',title:'only A'}})}}]});
  await run; assert.equal((await repo.get(a.id)).title,'only A');assert.equal((await repo.get(b.id)).title,'B');
});
test('清空取消其他窗口，迟到结果不能重建会话',async t=>{
  const {app,repo,b,called,release}=await fixture(t);
  const run=app.send('pending'); await called; await app.selectSession(b.id);
  await app.clearAllSessions(); release({content:'late'});await run;
  assert.deepEqual(await repo.list(),[]);assert.deepEqual(app.state.sessions,[]);
});
test('纯对话与不支持工具的模型均拒绝异常 cap_call',()=>{
  for(const [promptMode,toolsAllowed] of [['bare',true],['full',false]]) {
    const ctx={settings:normalizeSettings({promptMode}),caps:[{id:'time',tools:[{name:'read_time',parameters:{}}]}],capStatus:{},toolsAllowed};
    assert.equal(resolveCapToolCall({name:'cap_call',argsText:'{"tool":"read_time"}'},ctx)?.ok,false);
  }
});
test('禁用或结构化记忆明确为空时不回填旧镜像',()=>{
  for(const promptMode of ['full','compact']) for(const enabled of [false,true]) {
    const text=buildSystemPrompt(normalizeSettings({promptMode,memory:{enabled}}),{now:new Date(),device:null,caps:[],memory:['PROTECTED_OLD'],...(enabled?{memoryStatic:''}:{})});
    assert.doesNotMatch(text,/PROTECTED_OLD/);
  }
});

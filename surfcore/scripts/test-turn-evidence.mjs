import assert from 'node:assert/strict';
import test from 'node:test';
import {turnEvidence} from '../src/turn-evidence.js';
import {privateIntent,goalsForAttention} from '../src/personal-intent.js';

function replay(mode){
  const records=[];
  const key='conversation',session='s';
  const proof=turnEvidence({now:()=>110,commit:e=>{records.push(e);return true}});
  const emit=(type,data={},send=false)=>proof.frame({key,session,event:{type,data},send});
  proof.accepted({key,session,rpc:'rpc',source:'purpose',at:98,current:()=>true});
  emit('turn/start',{turn:1});
  emit('user/message',{source:{kind:'user',rpcId:mode==='wrong'?'other':'rpc'},id:'first'});
  let turn=1;
  if(mode==='later'){
    emit('turn/end',{turn});
    turn++;
    emit('turn/start',{turn});
    emit('user/message',{source:{kind:'user',rpcId:'later'},id:'second'});
  }
  const send=(callId,error)=>{
    const common={turn,step:1};
    emit('tool/call',{...common,callId,arguments:JSON.stringify({key:mode==='cross'?'other':key})},true);
    if(!error)proof.sent({key,session,ids:['-45'],text:'ok',eligible:true,at:110});
    const result={ok:true,key,sent:1,failed:0,messageIds:[mode==='mismatch'?'45':'-45']};
    emit('tool/result',{...common,message:{source:{callId},toolCallId:callId,isError:error,content:[{type:'text',text:JSON.stringify(result)}]}});
  };
  if(mode==='retry')send('a',true);
  if(mode==='interruption')proof.reset();
  send('b',false);send('c',false);
  emit('turn/end',{turn});
  return records.length;
}
test('one accepted contribution, including an unambiguous retry',()=>{
  assert.equal(replay('success'),1);assert.equal(replay('retry'),1);
});
test('no inferred send after an unrelated response',()=>{
  for(const mode of ['later','interruption','wrong','cross','mismatch'])assert.equal(replay(mode),0,mode);
});
test('a private diary entry is confirmed once and has no public goal side effect',()=>{
  let state={version:1,rows:[]},file='## 23:54\n\n想做：查一下清漆\n\n';
  const q=privateIntent({load:()=>structuredClone(state),save:s=>state=s,read:()=>file,dayOf:()=>'2026-12-20',clock:()=>100});
  q.record('A','2026-12-20','想做：查一下清漆');
  assert(!JSON.stringify(state).includes('清漆'));
  assert(!q.pick('B'));
  const a=q.pick('A');assert(a);assert(q.confirm('A',a));assert(!q.pick('A'));
});
test('a standalone exact dismissal hides without modifying the source',()=>{
  const t=new Date('2026-12-19T10:00:00').getTime();
  const g={createdAt:t,text:'完整的一行目标',status:'open',source:'room'};
  const days=s=>()=>[{day:'2026-12-19',text:'## 10:03\n丢弃：'+s}];
  assert.equal(goalsForAttention([g],t+3600000,days(g.text)).length,0);
  assert.equal(goalsForAttention([g],t+3600000,days(g.text.slice(0,-1))).length,1);
  assert.equal(g.status,'open');
});

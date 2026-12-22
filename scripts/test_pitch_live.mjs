// 외부 호출 없이 Pitch → R2 → 화면 경로와 XI 검증을 확인한다.
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import vm from 'node:vm';
import {liveScore, totwFromSummaries, PA} from '../arsenal-dashboard/api/_pitch.js';
import {attackingRadar} from '../arsenal-dashboard/api/football.js';
import {publishLive} from '../cloudflare/snapshots.js';

const html = readFileSync('arsenal-dashboard/public/index.html', 'utf8');
for(const [,code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(code);
const slice = (src, start, end) => {
  const i = src.indexOf(start), j = src.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return src.slice(i, j);
};
let calls = 0, body, saved;
globalThis.fetch = async url => {
  calls++;
  assert.match(url, /pitchapi.dev\/v1\/matches\/m_\w+\/live$/);
  return Response.json({data:body});
};
const base = {status:'started',live:true,score_home:2,score_away:0,clock:{minute:90,added:4,period:'2H'}};
body = base;
const [score, same] = await Promise.all([liveScore('m_1'),liveScore('m_1')]);
assert.equal(calls,1);
assert.deepEqual(score,same);
assert.equal(score.clock,"90+4'");
assert.equal(score.away,0);
assert.equal(score.period,2);
assert.equal(await liveScore('123456789'),null);
body = {...base,clock:{period:'HT'}};
assert.equal((await liveScore('m_2')).isHT,true);
body = {...base,status:'not_started',live:false};
assert.equal((await liveScore('m_3')).state,'pre');
body = {...base,age_seconds:90};
assert.equal(await liveScore('m_4'),null);
body = {...base,score_home:null};
assert.equal(await liveScore('m_5'),null);
body = {...base,status:'finished',live:false,players:['private']};
const m = {id:'m_6',status:'IN_PLAY',utcDate:new Date().toISOString()};
await publishLive({put:async (name,json) => {assert.equal(name,'live.json'); saved=JSON.parse(json);}},[m]);
assert.equal(saved.state,'post');
assert.equal(saved.clock,null);
assert.ok(!saved.players);
// 한 번의 크론 실행에서 실제 대기 없이 0·20·40초 발행을 재현한다.
const originalNow=Date.now, originalTimer=globalThis.setTimeout;
let elapsed=0;
const start=Date.now(), writes=[];
try {
  Date.now=()=>start+elapsed;
  globalThis.setTimeout=(fn,ms)=>{elapsed+=ms; fn();};
  body=base;
  await publishLive({put:async (_,json)=>{
    writes.push([elapsed,JSON.parse(json).home]);
    body={...body,score_home:body.score_home+1};
  }},[{...m,id:'m_7'}]);
  assert.deepEqual(writes,[[0,2],[20000,3],[40000,4]]);
} finally { Date.now=originalNow; globalThis.setTimeout=originalTimer; }
const ui = {DATA_BASE:'test',dataFile:async()=>saved,espnLiveOf:async()=>({state:'espn'}),gmEsc:String,
  makeFMStat:()=>'',SHOT_TYPE_LABEL:{},SITUATION_LABEL:{},SHOT_EVENT_LABEL:{},SHOT_EVENT_COLOR:{}};
vm.createContext(ui);
vm.runInContext(slice(html,'var _scoreSlot','var ESPN_ARSENAL')+slice(html,'function pkCrest','function pkWhen')+
  slice(html,'function fotmobCrest','function mostRecentShotIndex'),ui);
assert.equal((await ui.liveScoreOf(m)).state,'post');
assert.equal((await ui.liveScoreOf({...m,id:'m_other'})).state,'espn');
assert.equal((await ui.liveScoreOf({...m,id:'123456789'})).state,'espn');
saved.at = new Date(Date.now()-60000).toISOString();
assert.equal((await ui.liveScoreOf(m)).state,'espn');
let last, ended=0;
Object.assign(ui,{document:{hidden:false},applyLiveCard:(_,r)=>{last=r;},liveDesktopRefresh:()=>{},
  espnDetailOf:async()=>null,pollLiveServer:()=>{ended++;}});
vm.runInContext(slice(html,'var _liveTimer =','function pollLiveServer'),ui);
ui._liveTimer=1;
ui._liveList=[m];
saved={...score,id:m.id,at:new Date().toISOString()};
ui._scoreSlot=null;
ui.pollLiveOnce();
await new Promise(setImmediate);
assert.equal(last.home,2);
assert.equal(m.score.fullTime.away,0);
saved.state='post';
ui.pollLiveOnce();
await new Promise(setImmediate);
assert.equal(ended,1);
assert.doesNotMatch(ui.pkCrest({id:'t_ABC',name:'Arsenal'}),/fotmob/);
assert.match(ui.pkCrest({id:'9825'}),/fotmob/);
const shot=ui.shotDetailHTML({match:{homeId:'t_ABC',homeCrest:'home.webp',awayId:'t_X'}});
assert.match(shot,/home.webp/);
assert.doesNotMatch(shot,/src=""|images\.fotmob/);
const worker=readFileSync('cloudflare/worker.js','utf8');
const home=vm.runInNewContext(slice(worker,'const HOME_FILE_TYPES','// ── 가장자리 캐시')+
  '({homeFromFile,HOME_FILE_TYPES})',{Response});
const fixtures={source:'pitchapi',matches:[m,{id:'123456789'}]};
const parts=Object.fromEntries(home.HOME_FILE_TYPES.map(k=>[k,{at:new Date().toISOString(),data:k==='fixtures'?fixtures:{}}]));
const read=()=>home.homeFromFile({get:async()=>({json:async()=>({parts})})});
assert.equal((await read()).headers.get('x-home-source'),'r2');
fixtures.source='fotmob';
assert.equal(await read(),null);
const agg={pl:{},players:{}};
for(let i=0;i<10;i++){
  agg.pl[i]={min:300,g:i,as:0,xg:i,xa:0,sh:10,sot:i};
  agg.players[i]={pos:3};
}
assert.deepEqual(attackingRadar(agg,9).items.map(x=>x.value),[100,100,50,50,50,100]);
agg.players[0].pos=0;
assert.equal(attackingRadar(agg,9),null);
const dir=mkdtempSync(join(tmpdir(),'pitch-test-'));
try {
  const file=join(dir,'matches.json');
  const ps=Array.from({length:11},(_,i)=>({id:'p_'+i,n:'P'+i,pos:i===0?0:2,x:i/12,y:0.5}));
  const rows=Array.from({length:5},(_,i)=>({id:'m_'+i,lg:PA.PL,h:PA.ARSENAL,a:'t_other',hn:'Arsenal',an:'Other',
    at:'2026-10-0'+(i+1),ps,lu:{home:{team:PA.ARSENAL,xi:ps.map(p=>p.id),bench:[],f:'4-3-3'}}}));
  writeFileSync(file,JSON.stringify(rows.reverse()));
  const result=execFileSync(process.execPath,['scripts/backtest_xi.mjs','--file',file],{encoding:'utf8'});
  assert.match(result,/합계 2경기/);
  assert.match(result,/새 방식: +선발 일치 11.00/);
} finally { rmSync(dir,{recursive:true,force:true}); }
// 이주의 팀 — 실제로 뛴 자리에만 들어가고, 평점 합이 큰 포메이션을 고른다
{
  let n=0;
  const P=(slot,r,y=0.5,o={})=>({id:'p_'+(++n),n:'P'+n,t:'t_x',st:1,min:90,slot,r,y,g:0,as:0,...o});
  const base=[P(11,7),P(32,7,.88),P(34,7,.63),P(36,7,.38),P(38,7,.13),P(64,7,.69),P(66,7,.32),P(83,7,.84),P(87,7,.16)];
  const cbs=[P(35,9.5),P(35,9.4)];
  const a=totwFromSummaries([{ps:[...base,...cbs,P(85,9),P(115,8)]}]);
  assert.equal(a.formation,'4-2-3-1');
  assert.equal(a.players.length,11);
  assert.deepEqual(a.players.filter(p=>p.role==='CB').map(p=>p.rating),[9.5,9.4]);
  assert.ok(a.players.find(p=>p.role==='RB').x<a.players.find(p=>p.role==='LB').x);   // 화면은 left=1-x
  const b=totwFromSummaries([{ps:[...base,...cbs,P(115,9),P(115,8.8),P(85,7),P(115,10,.5,{min:30})]},null]);
  assert.equal(b.formation,'4-4-2');
  assert.ok(!b.players.some(p=>p.rating===10));   // 60분 미만 제외
  assert.equal(totwFromSummaries([{ps:base}]),null);
}
console.log('Pitch 라이브, 홈 캐시, 엠블럼, 공격 레이더, XI, 이주의 팀 모의 검증 통과');

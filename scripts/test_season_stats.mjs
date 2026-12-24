// 외부 요청 없이 선수 시즌 성적 합산·백분위를 검증한다.
import assert from 'node:assert/strict';
import {addStatMatch, emptyStatBook, statsReady, perfGroups} from '../arsenal-dashboard/api/_season_stats.js';
const S=(key,value,total)=>({key,stat:{value,...(total!=null?{total}:{})}});
const match=(pass,extra={})=>Array.from({length:24},(_,i)=>({player:{id:'p_'+i},team_id:i<12?'t_a':'t_b',stats:[{title:'Top stats',stats:{
  a:S('accurate_passes',pass+i,50+i),b:S('touches',40),c:S('minutes_played',90),d:S('duel_won',3),e:S('duel_lost',1),
  f:S('physical_metrics_topspeed',30+i/10),...(extra.phys===false?{}:{g:S('physical_metrics_distance_covered',10000)})}},
  {title:'Attack',stats:{a:S('accurate_passes',pass+i,50+i)}}]}));   // 같은 항목이 두 묶음에 와도 한 번만
const book=emptyStatBook();
assert.equal(addStatMatch(book,'m_1',match(40)),true);
assert.equal(addStatMatch(book,'m_1',match(40)),true);   // 두 번 넣어도 한 번
assert.equal(addStatMatch(book,'m_2',match(20,{phys:false})),true);
assert.equal(addStatMatch(book,'m_3',[]),false);         // 빈 응답은 안 담는다
assert.equal(addStatMatch(book,'m_e',match(30),{euro:true,onlyTeam:'t_a'}),true);
assert.equal(Object.keys(book.eu).length,12);
assert.equal(statsReady(book,{done:{m_1:1,m_2:1}}),true);
assert.equal(statsReady(book,{done:{m_1:1,m_2:1,m_3:1}}),false);
assert.equal(statsReady(null,{done:{m_1:1}}),false);
{ const b=emptyStatBook(), r=match(10); r[0].stats[0].stats.f=S('physical_metrics_topspeed',7393.6);
  addStatMatch(b,'m_x',r); assert.equal(perfGroups({min:90},b.pl.p_0).flatMap(g=>g.items).find(i=>i.title==='Top Speed'),undefined); }
const line=(o={})=>({min:180,g:0,as:0,xg:0,xa:0,sh:0,sot:0,sv:0,gc:0,cs:0,yc:0,rc:0,...o});
const peers=Array.from({length:12},(_,i)=>({s:line({yc:i}),x:book.pl['p_'+i]}));
const get=(gs,t)=>gs.flatMap(g=>g.items).find(i=>i.title===t);
const g=perfGroups(line(),book.pl.p_11,{peers});
assert.deepEqual([get(g,'Accurate passes').statValue,get(g,'Accurate passes').per90],[82,41]);
assert.equal(get(g,'Pass accuracy').statValue,Math.round(82/122*10000)/100);
assert.equal(get(g,'Duels won %').statValue,75);
assert.equal(get(g,'Accurate passes').percentileRank,92);
assert.equal(get(g,'Yellow cards').percentileRank,100);   // 적을수록 좋은 항목은 거꾸로
assert.equal(get(g,'Total Distance Covered'),undefined);   // 절반만 측정된 활동량은 내지 않는다
assert.equal(get(perfGroups(line({min:90}),book.pl.p_1),'Top Speed').statFormat,'kph');
assert.equal(get(perfGroups(line(),book.pl.p_1),'Touches').percentileRank,undefined);   // 비교 대상 없음
const basic=perfGroups(line({g:2}),null);   // 채우는 중엔 기본 항목만
assert.equal(get(basic,'Goals').statValue,2); assert.equal(get(basic,'Touches'),undefined);
assert.ok(get(perfGroups(line({sv:3,gc:1}),book.pl.p_1,{keeper:true}),'Save percentage').statValue===75);
console.log('선수 시즌 성적 모의 검증 통과');

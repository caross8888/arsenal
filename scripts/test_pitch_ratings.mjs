// 외부 요청 없이 평점 자동 복구를 검증한다: 없으면 3시간마다 한 경기만 확인, 돌아오면 한 번만 더한다.
import assert from 'node:assert/strict';
process.env.KV_REST_API_URL='https://test.invalid';
process.env.KV_REST_API_TOKEN='test';
const {PA,EURO_LEAGUES,MS_KEY,AGG_KEY,META_KEY,NORATE_KEY,currentSeason,syncSeason,emptyAgg,foldMatch,totwFromSummaries}=
  await import('../arsenal-dashboard/api/_pitch.js');
const season=currentSeason(), t0=Date.now();
const SLOTS=[11,32,34,36,38,64,66,83,85,87,115];
const ps=(id,r)=>['H','A'].flatMap(side=>SLOTS.map((slot,i)=>({id:`p_${id}${side}${i}`,n:side+i,img:null,t:side==='H'?PA.ARSENAL:'t_b'+id,
  st:1,min:90,slot,pos:slot===11?0:slot<60?1:slot<100?2:3,y:.5,g:0,as:0,xg:.1,xa:0,sh:1,sot:0,sv:0,gc:0,yc:0,rc:0,r})));
const ms=(id,days,r=null)=>({id,lg:PA.PL,at:new Date(t0-days*864e5).toISOString(),h:PA.ARSENAL,a:'t_b'+id,hn:'Arsenal',an:id,sh:1,sa:0,lu:{},ps:ps(id,r),v:1});
const list=[ms('m_old',30),ms('m_ok',5,7),ms('m_1',2),ms('m_2',3)];
const db=new Map(), agg=emptyAgg(), meta={};
for(const m of list){ db.set(MS_KEY(m.id),m); meta[m.id]={r:'16'}; foldMatch(agg,m,16); db.set('match:'+m.id,{x:1}); }
db.set(AGG_KEY(season),agg); db.set(META_KEY(season),meta);
db.set('pa:stats:v1:'+season,{done:Object.fromEntries(list.map(m=>[m.id,1])),retry:{},pl:{},eu:{}});   // 시즌 성적 채우기는 다른 테스트에서
for(const lg of [PA.PL,...EURO_LEAGUES]) db.set(`pa:list:v1:${lg}:${season}`,{at:t0+1e9,matches:lg===PA.PL?
  list.map(m=>({id:m.id,t:m.at,st:'F',h:{id:m.h,n:m.hn},a:{id:m.a,n:m.an},sh:1,sa:0})):[]});
let back=false, tries=[], failSave=false;
globalThis.fetch=async(url,opts)=>{
  url=String(url);
  const hit=url.match(/matches\/(m_\w+)\/players$/);
  if(hit){ tries.push(hit[1]); return Response.json({data:ps(hit[1],null).map(p=>({player:{id:p.id,name:p.n},team_id:p.t,
    stats:[{title:'Top stats',stats:{Goals:{key:'goals',stat:{value:0}},...(back?{R:{key:'rating_title',stat:{value:8}}}:{})}}]}))}); }
  if(!url.startsWith('https://test.invalid')) return new Response('{}',{status:404});
  const cmd=JSON.parse(opts.body);
  if(url.endsWith('/pipeline')){ if(!failSave) for(const [,k,v] of cmd) db.set(k,JSON.parse(v)); return Response.json([]); }
  const get=k=>db.has(k)?JSON.stringify(db.get(k)):null;
  if(cmd[0]==='DEL'){ cmd.slice(1).forEach(k=>db.delete(k)); return Response.json({result:1}); }
  return Response.json({result:cmd[0]==='MGET'?cmd.slice(1).map(get):cmd[0]==='GET'?get(cmd[1]):'OK'});
};
const real=Date.now; let skip=0; Date.now=()=>real()+skip;
// 처음 한 번: 최근 14일의 평점 없는 두 경기만 찾아 확인한다(한 경기가 막혀도 다음 경기로)
let rep=await syncSeason({budget:8});
assert.deepEqual(Object.keys(db.get(NORATE_KEY(season)).ids).sort(),['m_1','m_2']);
assert.deepEqual(tries,['m_1','m_2']); assert.deepEqual(rep.ratings,{missing:2,recovered:0});
// 3시간 안에는 다시 묻지 않고, 지나면 다시
await syncSeason({budget:8}); assert.equal(tries.length,2);
skip+=3*3600e3+1000; await syncSeason({budget:8}); assert.equal(tries.length,4);
// 저장에 실패하면 다음에 다시 하고, 두 번 더해지지 않는다
back=true; skip+=3*3600e3+1000; failSave=true; await syncSeason({budget:8});
assert.equal(db.get(AGG_KEY(season)).pl.p_m_1H0.rn,0);
failSave=false; db.set('match:m_1',{x:1}); rep=await syncSeason({budget:8});
assert.deepEqual(rep.ratings,{missing:0,recovered:2});
await syncSeason({budget:8});
const a=db.get(AGG_KEY(season));
assert.deepEqual([a.pl.p_m_1H0.rs,a.pl.p_m_1H0.rn,a.pl.p_m_1H0.app],[8,1,1]);
assert.deepEqual([a.pl.p_m_okH0.rs,a.pl.p_m_okH0.rn],[7,1]);
assert.equal(new Set(a.totwPool[16].map(p=>p.id)).size,a.totwPool[16].length);
assert.ok(!db.has('match:m_1')&&!db.has('match:m_2')&&db.has('match:m_ok'));
assert.equal(totwFromSummaries([db.get(MS_KEY('m_1'))]).players.length,11);
// 자체 평점: 원본 평점이 없어도 기록이 충분하면 채우고 own을 남긴다. 핵심 항목이 빠지면 내지 않는다
{
  const {ownRatings}=await import('../arsenal-dashboard/api/_rating.js');
  const {applyRatings}=await import('../arsenal-dashboard/api/_pitch.js');
  const S=(key,value,total)=>({key,stat:{value,...(total!=null?{total}:{})}});
  const rows=m=>m.ps.map((p,i)=>({player:{id:p.id},team_id:p.t,stats:[{stats:{a:S('minutes_played',i===10?5:90),b:S('accurate_passes',30,36),
    c:S('touches',45),d:S('duel_won',4),e:S('recoveries',3),f:S('goals',i===9?2:0),g:S('expected_goals',i===9?.8:.05)}}]}));
  const m=ms('m_own',1), g=emptyAgg(); foldMatch(g,m,17);
  assert.equal(applyRatings(g,m,rows(m),17),true);
  const by=Object.fromEntries(m.ps.map(p=>[p.id,p.r]));
  assert.equal(m.own,1); assert.equal(by.p_m_ownH10,null);   // 10분 미만은 평점 없음
  assert.ok(Object.values(by).filter(v=>v!=null).every(v=>v>=3&&v<=10));
  assert.ok(by.p_m_ownH9>by.p_m_ownH8+.8);   // 두 골 넣은 선수가 뚜렷이 높다
  assert.ok(g.totwPool[17].length>0);
  const cut=rows(m).map(r=>({...r,stats:[{stats:{a:S('minutes_played',90)}}]}));
  assert.deepEqual(ownRatings(cut,()=>({pos:2,st:1,gf:1,ga:0})),{});
}
// 출전 시간까지 빠진 경기: 요약을 바꿔 넣으면 처음부터 제대로 합산한 것과 같다
{
  const {refoldMatch,roleOfSlot}=await import('../arsenal-dashboard/api/_pitch.js');
  const {emptyRecords,recordMatch,fixMinutes}=await import('../arsenal-dashboard/api/_records.js');
  const good=ms('m_x',1,7); good.ps[1].min=60; good.ps[0].gk=1; good.ps.push({...good.ps[5],id:'p_sub',st:0,slot:2,min:30,g:1});
  const bad={...good,ps:good.ps.map(p=>({...p,min:0,r:null}))}, other=ms('m_y',2,6);
  other.ps=good.ps.map(p=>({...p,r:6}));
  const A=emptyAgg(),B=emptyAgg(),ra=emptyRecords(),rb=emptyRecords();
  for(const m of [other,bad]){ foldMatch(A,m,17); recordMatch(ra,m,PA,roleOfSlot); }
  for(const m of [other,good]){ foldMatch(B,m,17); recordMatch(rb,m,PA,roleOfSlot); }
  refoldMatch(A,bad,good,17); fixMinutes(ra,good,PA,roleOfSlot);
  const round=o=>JSON.parse(JSON.stringify(o,(k,v)=>typeof v==='number'?Math.round(v*1e6)/1e6:v));
  assert.deepEqual(round(A.pl),round(B.pl)); assert.deepEqual(A.players,B.players);
  assert.deepEqual(ra.players,rb.players); assert.deepEqual(ra.managers,rb.managers);
}
console.log('평점 채우기·자체 평점 모의 검증 통과');

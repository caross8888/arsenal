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
// 처음 한 번: 최근 14일의 평점 없는 두 경기만 찾고, 한 경기만 확인한다
let rep=await syncSeason({budget:8});
assert.deepEqual(Object.keys(db.get(NORATE_KEY(season)).ids).sort(),['m_1','m_2']);
assert.deepEqual(tries,['m_1']); assert.deepEqual(rep.ratings,{missing:2,recovered:0});
// 3시간 안에는 다시 묻지 않고, 지나면 다른 경기부터
await syncSeason({budget:8}); assert.equal(tries.length,1);
skip+=3*3600e3+1000; await syncSeason({budget:8}); assert.deepEqual(tries,['m_1','m_2']);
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
console.log('평점 자동 복구 모의 검증 통과');

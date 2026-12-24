import {legacyPlayerArchive, playerBio} from '../arsenal-dashboard/api/_player_bio.js';
import {emptyTraitBook, addTraitMatch, positionRadar, TRAITS_KEY} from '../arsenal-dashboard/api/_traits.js';
import {HEAT_KEY, emptyHeatmaps, addMatchHeatmaps, playerHeatmap} from '../arsenal-dashboard/api/_heatmaps.js';
// 외부 요청 없이 기존 경기 요약 재집계 → API → 화면의 연결을 검증한다.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {emptyRecords, recordMatch, RECORD_KEY, careerRows, managerSeasons} from '../arsenal-dashboard/api/_records.js';

process.env.KV_REST_API_URL='https://test.invalid';
process.env.KV_REST_API_TOKEN='test';
const {PA, MS_KEY, AGG_KEY, META_KEY, currentSeason, seasonName, seasonStartYear, syncArteta, h2hFromLists, syncSeason, roleOfSlot, emptyAgg, foldMatch} =
  await import('../arsenal-dashboard/api/_pitch.js');
const {default:football}=await import('../arsenal-dashboard/api/football.js');
const season=currentSeason(), prev=seasonName(seasonStartYear()-1);
const a=PA.ARSENAL, b='t_Other';
const player={id:'p_1',n:'Test Player',st:1,slot:65,min:90,t:a,g:1,as:0,sh:2,sot:1,xg:0.4,xa:0.1,sv:0,gc:0,yc:0,rc:0};
const bench={...player,id:'p_2',n:'Sub',min:0,st:0,g:0};
function fixture(i, home, diff, p=player){
  return {id:'m_'+i,lg:PA.PL,at:'2025-09-0'+i+'T15:00:00Z',h:home?a:b,a:home?b:a,
    hn:home?'Arsenal':'Other',an:home?'Other':'Arsenal',sh:2+(home?diff:0),sa:2+(home?0:diff),
    lu:{[home?'home':'away']:{team:a,coach:'M. Arteta',xi:[p.id]}},ps:[p,bench]};
}
const academy = [
  ['p_0N9xIf',1680994,'Jack Porter','Jack Porter'],
  ['p_2FEEMn',1669872,"Ceadach O'Neill",'Ceadach O’Neill'],
  ['p_1iX1UO',1800575,'Maalik Hashi','Maalik Hashi'],
  ['p_4NmCnH',1787525,'Marli Salmon','Marli Salmon'],
];
const rows=[fixture(3,true,-1),fixture(1,false,1),fixture(2,true,0,{...player,st:0,min:20,g:0,as:1})];
rows[0].ps.push(...academy.map(([id,,n])=>({...player,id,n,st:0,min:1,g:0})));
const db=new Map(), get=k=>db.has(k)?JSON.stringify(db.get(k)):null;
const agg=emptyAgg(), meta={};
for(const row of rows){
  db.set(MS_KEY(row.id),row); meta[row.id]={r:'1'}; foldMatch(agg,row,1);
}
db.set(AGG_KEY(season),agg);
db.set(META_KEY(season),meta);
db.set('pa:stats:v1:'+season,{done:Object.fromEntries(rows.map(r=>[r.id,1])),retry:{},pl:{},eu:{}});
const before=emptyRecords();
recordMatch(before,{...fixture(1,true,0,{...player,t:b}),lu:{}},PA,roleOfSlot);
db.set(RECORD_KEY(prev),before);
for(const lg of [PA.PL,PA.UEL,PA.UCL]) db.set('pa:list:v1:'+lg+':'+season,{at:Date.now(),matches:lg===PA.PL?
  rows.map(m=>({id:m.id,h:{id:m.h,n:m.hn},a:{id:m.a,n:m.an},t:m.at,st:'F',sh:m.sh,sa:m.sa})):[]});
const heatResponse = {
  grid:{length:16,width:12,frame:'acting_ltr'},
  players:[
    {player:{id:'p_1'},team:{id:a},cells:[[0,0,2],[15,11,6],[16,0,10]]},
    {player:{id:'p_opponent'},team:{id:b},cells:[[0,0,5]]},
  ],
};
const testHeat = emptyHeatmaps();
assert.equal(addMatchHeatmaps(testHeat,'m_bad','PL',{...heatResponse,grid:{...heatResponse.grid,frame:'home_ltr'}},a),false);
assert.equal(addMatchHeatmaps(testHeat,'m_test','PL',heatResponse,a),true);
assert.equal(addMatchHeatmaps(testHeat,'m_test','PL',heatResponse,a),true);
assert.deepEqual(playerHeatmap(testHeat,'p_1').map(p=>p.count),[2,6]);
assert.deepEqual(playerHeatmap(testHeat,'p_opponent'),[]);
let heatCalls=0;
let calls=0, archivedCalls=0;
let archivedResponse;

globalThis.fetch=async(url,opts)=>{
  if(url.endsWith('/data/players.json')) return Response.json({players:academy.map(([,id,,name])=>({id,name,squadLevel:'academy'}))});
  if(url.startsWith('https://test.invalid/mget/')) return Response.json({result:[]});
  if(url.endsWith('/matches/m_2/h2h') && archivedResponse){
    archivedCalls++;
    return Response.json({data:archivedResponse});
  }
  if(url.endsWith('/advanced/players')){
    const id=url.split('/').at(-3);
    return Response.json({data:{match_id:id,players:[{player:{id:'p_1'},minutes_played:90,
      defending:{tackles:2,interceptions:1,blocks:0,clearances:3,duels_won:4,aerials_won:2}}]}});
  }
  if(url.endsWith('/heatmaps?frame=acting_ltr')){
    heatCalls++;
    return Response.json({data:heatResponse});
  }
  if(url.endsWith('/players/p_1')) return Response.json({data:{name:'Test Player'}});
  if(!url.startsWith('https://test.invalid')){ calls++; throw new Error('외부 요청 '+url); }
  const cmd=JSON.parse(opts.body);
  if(url.endsWith('/pipeline')){
    for(const [,key,value] of cmd) db.set(key,JSON.parse(value));
    return Response.json(cmd.map(()=>({result:'OK'})));
  }
  if(cmd[0]==='SET'){db.set(cmd[1],JSON.parse(cmd[2]));return Response.json({result:'OK'});}
  return Response.json({result:cmd[0]==='MGET'?cmd.slice(1).map(get):get(cmd[1])});
};
assert.equal((await syncSeason()).records,3);
assert.equal((await syncSeason()).records,0);
assert.equal(heatCalls,3);
assert.equal(Object.keys(db.get(HEAT_KEY(season)).done).length,3);
assert.deepEqual(playerHeatmap(db.get(HEAT_KEY(season)),'p_1').map(p=>[p.count,p.matches]),[[6,3],[18,3]]);
const book=db.get(RECORD_KEY(season)), books=[[season,book],[prev,before]];
assert.equal(recordMatch(book,rows[0],PA,roleOfSlot),false);
assert.equal(book.players.p_2,undefined);
const career=careerRows(books,player.id);
assert.equal(career.length,2);
assert.deepEqual(career[0],{teamId:a,team:'Arsenal',season,minutes:200,appearances:3,goals:2,assists:1,roles:{DM:2},last:rows[0].at});
assert.deepEqual(managerSeasons(books,'24011',PA),[{season,matches:3,wins:1,draws:1,losses:1}]);
assert.deepEqual(managerSeasons(books,'123',PA),[]);
const call=async(type,id,extra={})=>{
  let result;
  await football({query:{type,id,...extra,...(type==='managerStats'?{nocache:'1'}:{})},headers:{host:'test.invalid'}},{setHeader(){},status(){return this;},json(d){result=d;}});
  assert.ok(result && !result.error,result?.error||type);
  return result;
};
const mixed=emptyRecords();
for(const [i,lg] of [PA.PL,PA.UCL,PA.UEL,'FR','preseason','event','l_unknown',null,undefined].entries()){
  recordMatch(mixed,{...fixture(1,true,1),id:'game_'+i,lg},PA,roleOfSlot);
}
assert.equal(mixed.managers.length,3);
mixed.managers.push({coach:'Arteta',diff:1},{coach:'Mikel Arteta',lg:'FR',diff:-1});
assert.deepEqual(managerSeasons([[season,mixed]],'24011',PA),[{season,matches:3,wins:3,draws:0,losses:0}]);
db.set('mgrStats:last:24011',{matches:999,wins:999});
const manager=await call('managerStats','24011');
assert.equal(manager.seasons[0].matches,24);
assert.equal(manager.matches,377);
assert.equal(manager.wins+manager.draws+manager.losses,377);
assert.equal(manager.scope,'official');
const assets={fetch:async()=>Response.json([{id:'mgr_arteta',to_year:null}])};
const match={id:'m_next',utcDate:'2026-12-20T16:30:00Z',competition:{short:'PL'},status:'FINISHED',
  homeTeam:{id:a},awayTeam:{id:b},score:{fullTime:{home:2,away:0}}};
await syncArteta([match,match,{...match,id:'old',utcDate:'2026-12-13T14:00:00Z'},
  {...match,id:'future',status:'SCHEDULED'}, ...['FR','event','preseason'].map(short=>({...match,competition:{short}}))],assets);
await syncArteta([match],assets);
const after=await call('managerStats','24011');
assert.equal(after.matches,378);
assert.equal(after.wins,manager.wins+1);
await syncArteta(['CS','FAC','EFL'].map(short=>({...match,id:short,competition:{short}})),assets);
assert.equal((await call('managerStats','24011')).matches,381);
const squad=await call('squad');
assert.equal(squad.rosterVersion,3);
assert.equal('clubChanges' in squad,false);
assert.deepEqual(squad.squad.find(p=>p.id==='p_1').squadLevels,['first']);
for(const [pitchId, id,, name] of academy){
  assert.ok(!squad.squad.some(p=>p.id===pitchId));
  assert.deepEqual(squad.squad.filter(p=>p.name===name).map(p=>[p.id,p.squadLevels]),[[id,['academy']]]);
}
assert.deepEqual((await call('playerDetail','p_1')).career,career);
assert.deepEqual((await call('playerDetail','p_1')).career,career);
assert.deepEqual((await call('playerDetail','p_1')).heatmap.map(p=>p.count),[6,18]);
const sketched = emptyTraitBook();
const sample = {pl:{},players:{}};
const defenders = Array.from({length:10},(_,i) => {
  const id='p_test'+i;
  sample.players[id]={pos:1};
  sample.pl[id]={min:360};
  return {player:{id},minutes_played:360,defending:{tackles:i+1,interceptions:1,blocks:0,clearances:3,duels_won:4,aerials_won:2}};
});
const payload={match_id:'m_s',players:defenders};
assert.equal(addTraitMatch(sketched,'m_s',payload),true);
assert.equal(addTraitMatch(sketched,'m_s',payload),true);
assert.equal(sketched.players.p_test0.out.min,360);
assert.equal(positionRadar(sample,sketched,'p_test0').items[0].value,0);
assert.equal(positionRadar(sample,sketched,'p_test9').items[0].value,100);
assert.equal(positionRadar(sample,emptyTraitBook(),'p_test0'),null);
const keepers={players:{},pl:{}};
for(let i=0;i<10;i++){
  keepers.players['p_keeper'+i]={pos:0};
  keepers.pl['p_keeper'+i]={min:360,sv:i,gc:2,cs:1};
}
assert.equal(positionRadar(keepers,emptyTraitBook(),'p_keeper9').items[0].value,100);
assert.ok(Object.keys(db.get(TRAITS_KEY(season)).done).length>0);
assert.deepEqual(playerBio('p_36Bxcp',new Date('2026-01-13')), {heightCm:188,age:26});
const prev2=seasonName(seasonStartYear()-2);
const saved={competitions:{EL:{goals:1}},preferredFoot:'Right',contractEnd:'9999-12-31',
  career:[{team:'West Ham United'}]};
db.set('playerSeason:654096:'+prev2,saved);
const legacy=await legacyPlayerArchive('p_36Bxcp',season,async keys=>keys.map(k=>db.get(k)));
assert.equal(legacy.preferredFoot,'Right');
assert.deepEqual(Object.keys(legacy.seasons),[prev2]);
const archived=await call('playerDetail','p_36Bxcp',{season:prev2});
assert.equal(archived.src,'archive');
assert.deepEqual(archived.competitions,saved.competitions);
assert.deepEqual(archived.archivedCareer,saved.career);
assert.equal(archived.contractEnd,undefined);
// 직전 시즌에서 팀 방향이 바뀐 경기와 점수가 누락된 경기를 분리한다.
const oldGames=[
  {id:'m_old',t:'2024-10-03',h:{id:b},a:{id:a},sh:0,sa:2,st:'F'},
  {id:'m_blank',t:'2024-11-03',h:{id:a},a:{id:b},sh:null,sa:null,st:'F'}
];
for(const lg of [PA.PL,PA.UEL,PA.UCL])
  db.set('pa:list:v1:'+lg+':'+prev,{at:Date.now(),matches:lg===PA.PL ? oldGames : []});
const h2h=await h2hFromLists(a,b,'2025-09-03T15:00:00Z');
assert.equal(h2h.total_matches,3);
assert.equal(h2h.home_wins,2);
assert.equal(h2h.draws,1);
assert.equal(h2h.away_wins,0);
const older = {time_utc:'2019-10-01T15:00:00Z', home:{id:b}, away:{id:a},
  score_home:0, score_away:2, finished:true};
archivedResponse = {recent_matches:[
  older, {...older}, {...older, time_utc:rows[2].at, home:{id:a}, away:{id:b}},
  {...older,time_utc:'2030-01-01'}, {...older,home:{id:'another_team'}},
  {...older,time_utc:'2021-01-01',finished:false}, {...older,time_utc:'2022-01-01',score_away:null},
]};
const archive = await h2hFromLists(a,b,'2025-09-03T15:00:00Z',{archive:true});
assert.equal(archive.total_matches,4);
assert.equal(archive.home_wins,3);
assert.equal(archive.recent_matches.at(-1).time_utc,older.time_utc);
await h2hFromLists(a,b,'2025-09-03T15:00:00Z',{archive:true});
assert.equal(archivedCalls,1);
assert.equal(calls,0);
const html=readFileSync('arsenal-dashboard/public/index.html','utf8');
// Pitch의 세로축은 화면 기준 반대이며 골대 방향은 동일하다.
const heatUi=vm.createContext({PITCH_LEN:105,PITCH_WID:68});
const heatStart=html.indexOf('function pitchHeatGrid(');
const heatEnd=html.indexOf('function paintPitchHeatmap(',heatStart);
assert.ok(heatStart>=0 && heatEnd>heatStart);
vm.runInContext(html.slice(heatStart,heatEnd),heatUi);
const grid=heatUi.pitchHeatGrid([
  {x:105*15.5/16,y:68*0.5/12,count:8},
  {x:105*0.5/16,y:68*11.5/12,count:2},
]);
assert.equal(grid[11*16+15],8);
assert.equal(grid[0],2);
assert.equal(heatUi.samplePitchHeat(grid,15.5/16,11.5/12),8);
assert.equal(heatUi.samplePitchHeat(grid,15/16,11.5/12),4);
assert.equal(heatUi.samplePitchHeat(grid,0.5,0.5),0);
const ui=vm.createContext({isArsenalTeam:t=>t.id===a,modalTeamName:t=>t.name});
for(const name of ['gmEsc','pitchCareerHTML','pmSeasonClubMerged','seasonManagerHTML']){
  const start=html.indexOf('function '+name+'(');
  assert.ok(start>0);
  vm.runInContext(html.slice(start,html.indexOf('\nfunction ',start+1)),ui);
}
assert.match(ui.pitchCareerHTML(career),/수비형 미드필더/);
assert.match(ui.pitchCareerHTML(career),/2회 · 100%/);
assert.equal(ui.pmSeasonClubMerged({career},prev).name,'Other');
assert.match(ui.seasonManagerHTML(manager),/15승 7무 2패/);
assert.doesNotMatch(ui.pitchCareerHTML([{...career[0],team:'<test>'}]),/<test>/);
const cardStart=html.indexOf('function renderH2HCard(');
vm.runInContext(html.slice(cardStart,html.indexOf('\n}',cardStart)+2),ui);
const game={homeTeam:{id:b,name:'Other'},awayTeam:{id:a,name:'Arsenal'},homeScore:0,awayScore:2};
const card=ui.renderH2HCard({h2h:{events:[game,{...game,awayScore:null}]}});
assert.match(card,/1승 0무 0패/);
assert.match(card,/최근 상대전적 · 1경기/);
console.log('Pitch 기록 재집계·중복 방지·홈/원정·교체·출전팀·시즌 선택·API·화면 검증 통과');

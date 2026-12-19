// Pitch 경기 요약으로 선발 XI를 검증한다. KV는 읽기만 하고 원본 API를 호출하지 않는다.
// node scripts/backtest_xi.mjs --teams t_1gkhxH
// node scripts/backtest_xi.mjs --file summaries.json  (pa:ms 값 배열)
// 직전 경기들에서만 역할을 추론한다. 과거 부상자·국내 컵대회는 요약에 없어 제외한다.
import fs from 'node:fs';
import {PARAMS, predictXI, isCupMatch} from '../arsenal-dashboard/api/_lineup.js';
import {PA, PA_COMP, AGG_KEY, MS_KEY, kvGet, kvMGet, currentSeason} from '../arsenal-dashboard/api/_pitch.js';
import {recFromSummary, posInfoFromRecs, PREDXI_MAX_MATCHES} from '../arsenal-dashboard/api/football.js';

const args = process.argv.slice(2);
const argVal = name => {
  const eq = args.find(a => a.startsWith(`--${name}=`));
  if(eq) return eq.split('=').slice(1).join('=');
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : '';
};
const paramArg = argVal('params');
if(paramArg){
  for(const kv of paramArg.split(',')){
    const [k, v] = kv.split('=');
    if(k && v !== undefined && PARAMS[k.trim()] !== undefined) PARAMS[k.trim()] = Number(v);
  }
  console.log('계수 덮어쓰기:', paramArg);
}
const TEAMS = (argVal('teams') || PA.ARSENAL).split(',').map(s => s.trim()).filter(Boolean);
const MIN_HISTORY = 3;

if(!TEAMS.length || TEAMS.some(id => !/^t_\w+$/.test(id))) throw new Error('Pitch 팀 ID(t_…)가 필요합니다.');
async function loadSummaries(){
  if(argVal('file')) return JSON.parse(fs.readFileSync(argVal('file'), 'utf8'));
  const agg = await kvGet(AGG_KEY(argVal('season') || currentSeason()));
  if(!agg?.done) throw new Error('시즌 합계를 읽을 수 없습니다. KV 환경변수 또는 --file을 확인하세요.');
  const keys = Object.keys(agg.done).map(MS_KEY);
  const rows = [];
  for(let i = 0; i < keys.length; i += 25) rows.push(...await kvMGet(keys.slice(i, i + 25)));
  if(rows.some(r => !r)) console.warn('누락된 경기 요약', rows.filter(r => !r).length);
  return rows.filter(Boolean);
}
const summaries = await loadSummaries();
function teamHistory(teamId){
  const recs = [];
  let name = teamId;
  for(const ms of summaries){
    if(ms.h !== teamId && ms.a !== teamId) continue;
    const fx = {id: ms.id, at: ms.at, leagueId: ms.lg, tournament: PA_COMP[ms.lg]?.name};
    const rec = recFromSummary(fx, ms, teamId);
    if(!rec || rec.starters.length !== 11) continue;
    name = ms.h === teamId ? ms.hn : ms.an;
    rec.opponent = ms.h === teamId ? ms.an : ms.hn;
    recs.push(rec);
  }
  return {name, recs: recs.sort((a,b) => Date.parse(a.at) - Date.parse(b.at))};
}

// ── 예전 방식(비교 기준) — 운영에서 내린 코드를 그대로 옮겨 둔 것 ──
function legacyPredict(history, outIds){
  history = history.slice(-3);
  if(!history.length) return null;
  const fc = {};
  history.forEach((h, i) => { if(h.formation) fc[h.formation] = (fc[h.formation] || 0) + 1 + i * 0.01; });
  const top = Object.entries(fc).sort((a, b) => b[1] - a[1])[0];
  const formation = top ? top[0] : null;
  const base = (formation ? history.filter(h => h.formation === formation) : history).slice(-1)[0];
  const freq = {};
  history.forEach((h, i) => h.starters.forEach(p => {
    if(!freq[p.id]) freq[p.id] = {p, n: 0};
    freq[p.id].n += 1 + i * 0.1;
  }));
  const banned = new Set((outIds || []).map(String));
  const used = new Set(base.starters.filter(p => !banned.has(p.id)).map(p => p.id));
  const xi = base.starters.map(slot => {
    if(!banned.has(slot.id)) return {...slot};
    const pool = Object.values(freq).filter(f => !banned.has(f.p.id) && !used.has(f.p.id));
    const cand = pool.filter(f => f.p.usual === slot.usual).sort((a, b) => b.n - a.n)[0]
              || pool.sort((a, b) => b.n - a.n)[0];
    if(!cand) return {...slot};
    used.add(cand.p.id);
    return {...cand.p, layout: slot.layout};
  });
  return {formation, xi};
}

function grade(pred, actual){
  const act = new Map(actual.starters.map(p => [String(p.id), p.layout]));
  let inXI = 0, inSpot = 0;
  for(const p of pred.xi){
    const a = act.get(String(p.id));
    if(!a) continue;
    inXI++;
    if(Math.hypot(a.x - p.layout.x, a.y - p.layout.y) < 0.15) inSpot++;
  }
  return {inXI, inSpot};
}

const blank = () => ({legacy: {n: 0, xi: 0, spot: 0}, now: {n: 0, xi: 0, spot: 0}});
const total = blank(), cupTotal = blank();
for(const teamId of TEAMS){
  const {name, recs} = teamHistory(teamId);
  if(recs.length <= MIN_HISTORY) console.warn(teamId, '검증용 경기 부족');
  console.log(`\n== ${name} (${recs.length}경기) ==`);
  for(let k = MIN_HISTORY; k < recs.length; k++){
    const hist = recs.slice(Math.max(0, k - PREDXI_MAX_MATCHES), k), actual = recs[k];
    const posInfo = posInfoFromRecs(hist);
    // 컵 경기는 운영과 같이 컵대회 모드로 예측한다(로테이션 반영).
    const cup = isCupMatch(actual);
    const a = legacyPredict(hist, actual.out), b = predictXI(hist, actual.out, posInfo, {cup});
    if(!a || !b) continue;
    const ga = grade(a, actual), gb = grade(b, actual);
    for(const t of cup ? [total, cupTotal] : [total]){
      t.legacy.n++; t.legacy.xi += ga.inXI; t.legacy.spot += ga.inSpot;
      t.now.n++;    t.now.xi += gb.inXI;    t.now.spot += gb.inSpot;
    }
    console.log(`${(actual.at || '').slice(0, 10)} ${actual.opponent}${cup ? ' (컵)' : ''}`.padEnd(40)
      + ` 예전 ${ga.inXI}/11·자리 ${ga.inSpot}   새 ${gb.inXI}/11·자리 ${gb.inSpot}`);
  }
}
const avg = (t, k) => t.n ? (t[k] / t.n).toFixed(2) : '-';
console.log(`\n합계 ${total.now.n}경기`);
console.log(`  예전 방식: 선발 일치 ${avg(total.legacy, 'xi')}/11, 자리 일치 ${avg(total.legacy, 'spot')}`);
console.log(`  새 방식:   선발 일치 ${avg(total.now, 'xi')}/11, 자리 일치 ${avg(total.now, 'spot')}`);
if(cupTotal.now.n){
  console.log(`그중 컵대회 ${cupTotal.now.n}경기`);
  console.log(`  예전 방식: 선발 일치 ${avg(cupTotal.legacy, 'xi')}/11, 자리 일치 ${avg(cupTotal.legacy, 'spot')}`);
  console.log(`  새 방식:   선발 일치 ${avg(cupTotal.now, 'xi')}/11, 자리 일치 ${avg(cupTotal.now, 'spot')}`);
}

if(!total.now.n) process.exitCode = 1;

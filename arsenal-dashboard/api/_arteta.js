// 부임 첫 경기(2019-12-26)부터 2026-12-13 본머스전까지 대회별 [승, 무, 패].
// /api/football?type=results&season=YYYY 종료 기록 + ESPN 2019 eng.fa, uefa.europa.
// 2020-08-01 FA컵 결승은 2019/20에 한 번만 포함. 승부차기는 경기 점수에서 제외.
// 이번 시즌도 지연되는 선수 기록 집계에 의존하지 않도록 확인한 경기까지 포함한다.
const cutoff = '2026-12-14T00:00:00Z';
const base = {
  2019: {PL:[9,6,5], FAC:[6,0,0], EL:[1,0,1]},
  2020: {PL:[18,7,13], FAC:[1,0,1], EFL:[1,1,1], CS:[0,1,0], EL:[9,3,2]},
  2021: {PL:[22,3,13], FAC:[0,0,1], EFL:[4,1,1]},
  2022: {PL:[26,6,6], FAC:[1,0,1], EFL:[0,0,1], EL:[5,2,1]},
  2023: {PL:[28,5,5], FAC:[0,0,1], EFL:[1,0,1], CS:[0,1,0], UCL:[5,2,3]},
  2024: {PL:[20,14,4], FAC:[0,1,0], EFL:[3,0,2], UCL:[9,2,3]},
  2025: {PL:[26,7,5], FAC:[3,0,1], EFL:[4,1,1], UCL:[11,4,0]},
  2026: {PL:[10,4,1], EFL:[1,1,0], CS:[1,0,0], UCL:[3,2,1]},
};

export const ARTETA_KEY = 'mgr:24011:after:20261213';
const official = new Set(['PL','FAC','EFL','CS','UCL','EL','UECL']);
export function officialResults(matches, arsenalId){
  const out = {};
  const ours = t => t?.id === arsenalId || String(t?.id) === '359' || t?.name === 'Arsenal';
  for(const m of matches){
    const t = Date.parse(m.utcDate), comp = m.competition?.short, score = m.score?.fullTime;
    if(!m.id || m.status !== 'FINISHED' || m.tbd || !(t >= Date.parse(cutoff)) || !official.has(comp)) continue;
    if(!Number.isInteger(score?.home) || !Number.isInteger(score?.away)) continue;
    const home = ours(m.homeTeam);
    if(home === ours(m.awayTeam)) continue;
    const d = (score.home-score.away)*(home?1:-1);
    const date = new Date(t);
    const year = date.getUTCFullYear() - (date.getUTCMonth() < 6 ? 1 : 0);
    out[comp+':'+m.id] = [year, d>0 ? 0 : d===0 ? 1 : 2];
  }
  return out;
}

export function artetaStats(extra = {}){
  const years = {};
  for(const [year, comps] of Object.entries(base)){
    const row = years[year] = [0,0,0];
    for(const line of Object.values(comps)) line.forEach((n,i) => row[i]+=n);
  }
  for(const [year,index] of Object.values(extra)){
    const row = years[year] ||= [0,0,0];
    row[index]++;
  }
  const seasons = Object.entries(years).reverse().map(([year,[wins,draws,losses]]) =>
    ({season:year+'/'+(Number(year)+1), matches:wins+draws+losses, wins, draws, losses}));
  const sum = k => seasons.reduce((n,row) => n+row[k],0);
  const matches=sum('matches'), wins=sum('wins'), draws=sum('draws');
  return {scope:'official', seasons, matches, wins, draws, losses:sum('losses'), pointsPerGame:(3*wins+draws)/matches};
}

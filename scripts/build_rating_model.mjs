// 자체 평점 계산식 만들기 — KV 경기 요약(pa:ms)에 남은 실제 평점과 PitchAPI 선수 기록으로 포지션별 능형 회귀를 푼다.
//   node scripts/build_rating_model.mjs          지난 시즌으로 만들고 이번 시즌으로 채점(파일은 안 바꾼다)
//   node scripts/build_rating_model.mjs --write  두 시즌 전부로 만들어 api/_rating_model.js를 덮어쓴다
// KV는 읽기만 한다. PitchAPI는 경기당 1회(약 550회). 자체 평점으로 채운 경기(own)는 정답에서 뺀다.
import {writeFileSync, existsSync} from 'node:fs';
const OUT = new URL('../arsenal-dashboard/api/_rating_model.js', import.meta.url);
if(!existsSync(OUT)) writeFileSync(OUT, 'export const MODEL = {keys: [], w: []};\n');
const P = await import('../arsenal-dashboard/api/_pitch.js');
const {features, statMap, RATING_MIN} = await import('../arsenal-dashboard/api/_rating.js');
const cur = P.currentSeason(), prev = P.seasonName(P.seasonStartYear() - 1);
async function load(season){
  const agg = await P.kvGet(P.AGG_KEY(season)), ids = Object.keys((agg && agg.done) || {}), jobs = [], out = [];
  for(let i = 0; i < ids.length; i += 40) jobs.push(...(await P.kvMGet(ids.slice(i, i + 40).map(P.MS_KEY))).filter(m => m && !m.own && m.ps.some(p => p.r != null)));
  const n = jobs.length; let fail = 0;
  await Promise.all(Array.from({length: 5}, async () => { while(jobs.length){
    const m = jobs.pop(); let rows = null;
    for(let t = 0; t < 4 && !rows; t++){ rows = await P.paGet(`/matches/${m.id}/players`, {ms: 15000}).catch(() => null); if(!rows) await new Promise(r => setTimeout(r, 1500 * (t + 1))); }
    if(!rows){ fail++; continue; }
    const by = new Map(m.ps.map(p => [p.id, p]));
    for(const r of rows){ const p = r.player && by.get(r.player.id); if(!p || p.r == null) continue;
      const f = statMap(r), home = p.t === m.h; if(!(f.minutes_played >= RATING_MIN)) continue;
      out.push({f, y: p.r, pos: p.pos ?? 2, p: {pos: p.pos, st: p.st, yc: p.yc, rc: p.rc, gf: home ? m.sh : m.sa, ga: home ? m.sa : m.sh}}); }
  }}));
  console.log(season, '경기', n, '실패', fail, '선수 줄', out.length);
  return out;
}
function solve(A, b){
  const n = b.length;
  for(let i = 0; i < n; i++){
    let p = i; for(let r = i + 1; r < n; r++) if(Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for(let r = i + 1; r < n; r++){ const k = A[r][i] / A[i][i]; if(!k) continue; for(let c = i; c < n; c++) A[r][c] -= k * A[i][c]; b[r] -= k * b[i]; }
  }
  const x = Array(n).fill(0);
  for(let i = n - 1; i >= 0; i--){ let s = b[i]; for(let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}
function fit(data){
  const cnt = {}; for(const d of data) for(const k in d.f) if(d.f[k]) cnt[k] = (cnt[k] || 0) + 1;
  const keys = Object.keys(cnt).filter(k => cnt[k] >= 60 && !/^(physical|fantasy|minutes_played|rating)/.test(k)).sort();
  const w = [0, 1, 2, 3].map(g => {
    const D = data.filter(d => d.pos === g), X = D.map(d => features(keys, d.f, d.p)), n = X[0].length, N = D.length;
    const mu = Array(n).fill(0), sd = Array(n).fill(0), my = D.reduce((s, d) => s + d.y, 0) / N;
    for(const x of X) x.forEach((v, i) => { mu[i] += v / N; });
    for(const x of X) x.forEach((v, i) => { sd[i] += (v - mu[i]) ** 2 / N; });
    sd.forEach((v, i) => { sd[i] = Math.sqrt(v); });
    const A = Array.from({length: n}, (_, i) => Array.from({length: n}, (_, j) => i === j ? 20 : 0)), b = Array(n).fill(0);
    X.forEach((x, r) => { const z = x.map((v, i) => sd[i] ? (v - mu[i]) / sd[i] : 0);
      for(let i = 0; i < n; i++){ if(!z[i]) continue; b[i] += z[i] * (D[r].y - my); for(let j = 0; j < n; j++) A[i][j] += z[i] * z[j]; } });
    const c = solve(A, b).map((v, i) => sd[i] ? v / sd[i] : 0);
    return [my - c.reduce((s, v, i) => s + v * mu[i], 0), ...c].map(v => Number(v.toPrecision(5)));
  });
  return {keys, w};
}
function score(M, data, name){
  const e = data.map(d => Math.abs(Math.min(10, Math.max(3, features(M.keys, d.f, d.p).reduce((s, x, i) => s + x * M.w[d.pos][i + 1], M.w[d.pos][0]))) - d.y));
  console.log(name, '평균 차이', (e.reduce((a, b) => a + b, 0) / e.length).toFixed(3), '0.3점 안', Math.round(100 * e.filter(v => v <= .3).length / e.length) + '%', '0.5점 안', Math.round(100 * e.filter(v => v <= .5).length / e.length) + '%');
}
const [a, b] = [await load(prev), await load(cur)];
score(fit(a), b, '채점: 지난 시즌으로 만들어 이번 시즌에');
if(process.argv.includes('--write')){
  const M = fit([...a, ...b]);
  writeFileSync(OUT, `// 자동 생성 — scripts/build_rating_model.mjs --write. 직접 고치지 말 것.\n// w[포지션] = [상수, ...keys 계수, 출전·카드·득실점 계수 10개(_rating.js features 순서)]\nexport const MODEL = ${JSON.stringify(M)};\n`);
  console.log('저장', M.keys.length, '항목', M.keys.join(' '));
}

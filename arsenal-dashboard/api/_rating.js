// 자체 선수 평점 — PitchAPI가 2026-12-20에 평점(rating_title)을 모든 요금제에서 없애서, 남아 있는 선수 기록으로 계산한다.
// 삭제 전에 저장해 둔 실제 평점을 정답으로 맞춘 선형식(포지션 4갈래)이고 계수는 _rating_model.js(자동 생성 —
// scripts/build_rating_model.mjs, 직접 고치지 말 것). 저장된 실제 평점이 있는 경기에는 쓰지 않는다.
import { MODEL } from './_rating_model.js';

export const RATING_MIN = 10;   // 원래 평점도 10분 이상 뛴 선수에게만 있었다(실측)
// 선수 줄 → {항목: 값, 항목__miss: 실패 수}
export function statMap(row){
  const f = {};
  for(const g of (row && row.stats) || []) for(const v of Object.values(g.stats || {})){
    const s = (v && v.stat) || {};
    if(!v || !v.key || typeof s.value !== 'number') continue;
    f[v.key] = s.value;
    if(typeof s.total === 'number') f[v.key + '__miss'] = s.total - s.value;
  }
  return f;
}
// p: {pos(0~3), st, yc, rc, gf, ga} — gf/ga는 그 선수 팀의 득점·실점
export function features(keys, f, p){
  const m = (f.minutes_played || 0) / 90;
  return [...keys.map(k => f[k] || 0), m, p.yc || 0, p.rc || 0, p.gf, p.ga, p.gf > p.ga ? 1 : 0, p.gf < p.ga ? 1 : 0,
    p.ga === 0 ? m : 0, p.ga * m, p.st ? 1 : 0];
}
// 핵심 항목이 통째로 빠진 경기는 계산하지 않는다(0으로 넣으면 모두 낮은 평점이 된다)
const CORE = ['accurate_passes', 'touches', 'duel_won', 'recoveries'];
// rows: /matches/{id}/players, who(선수id, 팀id) → p. 돌려주는 값: {선수id: 평점(소수 2자리)}
export function ownRatings(rows, who){
  const list = (Array.isArray(rows) ? rows : []).filter(r => r.player).map(r => ({id: r.player.id, t: r.team_id, f: statMap(r)}));
  if(CORE.some(k => list.filter(x => k in x.f).length < 11)) return {};
  const out = {};
  for(const {id, t, f} of list){
    const p = who(id, t);
    if(p && f.minutes_played == null && p.min) f.minutes_played = p.min;   // 원본에 출전 시간이 빠진 경기
    if(!p || !(f.minutes_played >= RATING_MIN) || !Number.isFinite(p.gf) || !Number.isFinite(p.ga)) continue;
    const w = MODEL.w[p.pos ?? 2] || MODEL.w[2];
    const v = features(MODEL.keys, f, p).reduce((s, x, i) => s + x * w[i + 1], w[0]);
    if(Number.isFinite(v)) out[id] = Math.round(Math.min(10, Math.max(3, v)) * 100) / 100;
  }
  return out;
}

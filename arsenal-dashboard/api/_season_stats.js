// 선수 시즌 성적(패스·볼 소유·수비·피지컬 등) — /matches/{id}/players의 경기별 값을 시즌으로 합산한다.
// Fotmob이 주던 "시즌 성적" 묶음을 같은 이름·형식으로 다시 만든다. 골·슈팅·카드 등 기본 줄은 시즌 합계(pa:agg)를 쓴다.
// pa:stats:v1:{시즌} = {done: {경기id: 1}, retry: {경기id: 시각}, pl: {선수id: [값…]}, eu: {선수id: [값…]}(아스날 유럽대항전만)}
export const STATS_KEY = season => 'pa:stats:v1:' + season;
export const emptyStatBook = () => ({done: {}, retry: {}, pl: {}, eu: {}});

// 배열 자리 = 저장 형식이다. 순서를 바꾸거나 중간에 끼우지 말고 끝에만 더할 것(더하면 키 버전을 올려 다시 채운다).
// '항목-'는 시도 중 실패 수(total - value). 끝의 '_phys'는 활동량이 있는 경기의 출전 시간.
const COLS = ['accurate_passes', 'accurate_passes-', 'long_balls_accurate', 'long_balls_accurate-', 'accurate_crosses', 'accurate_crosses-',
  'chances_created', 'big_chance_created_team_title', 'passes_into_final_third', 'line_breaking_passes',
  'dribbles_succeeded', 'dribbles_succeeded-', 'duel_won', 'duel_lost', 'aerials_won', 'aerials_won-', 'touches', 'touches_opp_box',
  'dispossessed', 'was_fouled', 'penalties_won', 'defensive_actions', 'matchstats.headers.tackles', 'interceptions', 'shot_blocks', 'fouls',
  'recoveries', 'dribbled_past', 'clearances', 'expected_goals_on_target_variant', 'expected_goals_non_penalty', 'big_chance_missed_title',
  'goals_prevented', 'keeper_sweeper', 'keeper_high_claim', 'saves_inside_box', 'errors_led_to_goal',
  'physical_metrics_topspeed', 'physical_metrics_distance_covered', 'physical_metrics_running', 'physical_metrics_sprinting',
  'physical_metrics_number_of_sprints', '_phys'];
const AT = Object.fromEntries(COLS.map((k, i) => [k, i]));
const MAX = AT.physical_metrics_topspeed;

// rows: /matches/{id}/players 응답. onlyTeam이 있으면 그 팀 선수만(유럽대항전). 선수 기록이 없으면 false.
export function addStatMatch(book, id, rows, {euro = false, onlyTeam = null} = {}){
  if(book.done[id]) return true;
  const list = (Array.isArray(rows) ? rows : []).filter(r => r.player && r.player.id);
  const lines = list.map(r => {
    const f = {};
    for(const g of r.stats || []) for(const v of Object.values(g.stats || {})){
      const s = (v && v.stat) || {};
      if(!v || !v.key || typeof s.value !== 'number') continue;
      f[v.key] = s.value;
      if(typeof s.total === 'number') f[v.key + '-'] = Math.max(0, s.total - s.value);
    }
    // 원본이 깨진 경기가 있다(2026-09-12 선덜랜드전 최고 속도 7,393km/h) — 사람이 낼 수 없는 속도는 버린다
    if(f.physical_metrics_topspeed > 42) delete f.physical_metrics_topspeed;
    if(f.physical_metrics_distance_covered) f._phys = f.minutes_played || 0;
    return {id: r.player.id, t: r.team_id, f};
  }).filter(x => typeof x.f.touches === 'number' || typeof x.f.accurate_passes === 'number');
  if(lines.length < 22) return false;
  const bucket = euro ? book.eu : book.pl;
  for(const {id: pid, t, f} of lines){
    if(onlyTeam && t !== onlyTeam) continue;
    const row = bucket[pid] = bucket[pid] || [];
    COLS.forEach((k, i) => {
      const old = row[i] || 0, v = f[k] || 0;
      row[i] = i === MAX ? Math.round(Math.max(old, v) * 10) / 10 : Math.round((old + v) * 100) / 100;
    });
  }
  book.done[id] = 1;
  delete book.retry[id];
  return true;
}
// 합계에 든 경기를 (거의) 다 담았는가 — 채우는 중엔 새 항목을 내지 않는다(반쪽 숫자가 나간다). 원본이 비는 경기 몇 개는 넘어간다.
export function statsReady(book, agg){
  const ids = Object.keys((agg && agg.done) || {});
  return !!book && ids.length > 0 && ids.filter(id => !book.done[id]).length <= ids.length * 0.02;
}

// s: pa:agg의 선수 줄, x: 이 파일의 배열(없으면 null). 형식은 Fotmob perfGroups와 같다(제목은 index.html PERF_STAT_KO).
const v = (x, k) => (x && x[AT[k]]) || 0;
const ratio = (a, b) => a + b > 0 ? a / (a + b) * 100 : null;
const rate = (title, key, low) => ({title, fmt: 'percent', val: (s, x) => ratio(v(x, key), v(x, key + '-')), flat: true, low});
const sum = (title, key, o = {}) => ({title, fmt: 'number', val: (s, x) => v(x, key), ...o});
const base = (title, key, o = {}) => ({title, fmt: 'number', val: s => s[key] || 0, core: true, ...o});
// low: 적을수록 좋은 항목(막대를 거꾸로). core: 합계만으로 낼 수 있어 배열이 없어도 나온다. hide0: 0이면 줄을 뺀다
const FIELD = [
  ['Shooting', [base('Goals', 'g'), base('xG', 'xg', {fmt: 'fraction'}), sum('xGOT', 'expected_goals_on_target_variant', {fmt: 'fraction'}),
    sum('xG excl. penalty', 'expected_goals_non_penalty', {fmt: 'fraction'}), base('Shots', 'sh'), base('Shots on target', 'sot'),
    sum('Big chances missed', 'big_chance_missed_title', {low: true})]],
  ['Passing', [base('Assists', 'as'), base('xA', 'xa', {fmt: 'fraction'}), sum('Accurate passes', 'accurate_passes'), rate('Pass accuracy', 'accurate_passes'),
    sum('Accurate long balls', 'long_balls_accurate'), rate('Long ball accuracy', 'long_balls_accurate'), sum('Chances created', 'chances_created'),
    sum('Big chances created', 'big_chance_created_team_title'), sum('Successful crosses', 'accurate_crosses'), rate('Cross accuracy', 'accurate_crosses'),
    sum('Passes into final third', 'passes_into_final_third'), sum('Line-breaking passes', 'line_breaking_passes', {hide0: true})]],
  ['Possession', [sum('Dribbles', 'dribbles_succeeded'), rate('Dribbles success rate', 'dribbles_succeeded'), sum('Duels won', 'duel_won'),
    {title: 'Duels won %', fmt: 'percent', flat: true, val: (s, x) => ratio(v(x, 'duel_won'), v(x, 'duel_lost'))},
    sum('Aerials won', 'aerials_won'), rate('Aerials won %', 'aerials_won'), sum('Touches', 'touches'), sum('Touches in opposition box', 'touches_opp_box'),
    sum('Dispossessed', 'dispossessed', {low: true}), sum('Fouls won', 'was_fouled'), sum('Penalties awarded', 'penalties_won', {hide0: true})]],
  ['Defending', [sum('Defensive actions', 'defensive_actions'), sum('Tackles', 'matchstats.headers.tackles'), sum('Interceptions', 'interceptions'),
    sum('Blocks', 'shot_blocks'), sum('Clearances', 'clearances'), sum('Recoveries', 'recoveries'), sum('Dribbled past', 'dribbled_past', {low: true}),
    sum('Fouls committed', 'fouls', {low: true}), sum('Error led to goal', 'errors_led_to_goal', {low: true, hide0: true})]],
];
const KEEPER = [
  ['Goalkeeping', [base('Saves', 'sv'), {title: 'Save percentage', fmt: 'percent', flat: true, core: true, val: s => ratio(s.sv || 0, s.gc || 0)},
    base('Goals conceded', 'gc', {low: true}), base('Clean sheets', 'cs'), sum('Goals prevented', 'goals_prevented', {fmt: 'fraction'}),
    sum('Saves inside box', 'saves_inside_box'), sum('Acted as sweeper', 'keeper_sweeper'), sum('High claims', 'keeper_high_claim'),
    sum('Error led to goal', 'errors_led_to_goal', {low: true})]],
  ['Distribution', [sum('Accurate passes', 'accurate_passes'), rate('Pass accuracy', 'accurate_passes'), sum('Accurate long balls', 'long_balls_accurate'),
    rate('Long ball accuracy', 'long_balls_accurate'), base('Assists', 'as', {hide0: true})]],
];
const phys = (title, key, fmt) => ({title, fmt, val: (s, x) => v(x, key), phys: true});
const TAIL = [
  ['Physical', [{title: 'Top Speed', fmt: 'kph', flat: true, phys: true, val: (s, x) => v(x, 'physical_metrics_topspeed') || null},
    phys('Total Distance Covered', 'physical_metrics_distance_covered', 'meter'), phys('Running', 'physical_metrics_running', 'meter'),
    phys('Sprinting', 'physical_metrics_sprinting', 'meter'), phys('Number of Sprints', 'physical_metrics_number_of_sprints', 'number')]],
  ['Discipline', [base('Yellow cards', 'yc', {low: true}), base('Red cards', 'rc', {low: true})]],
];

// peers: 비교할 같은 포지션 선수 [{s, x}]. 10명이 안 되면 백분위를 내지 않는다.
export function perfGroups(s, x, {keeper = false, peers = []} = {}){
  const r2 = n => Math.round(n * 100) / 100;
  // 활동량은 측정된 경기가 출전 시간의 80% 이상일 때만 — 일부 경기만 재면 합계가 실제보다 작다
  const tracked = (S, X) => S.min > 0 && v(X, '_phys') >= S.min * 0.8;
  const p90 = (it, S, X) => { const n = it.val(S, X), m = it.phys ? v(X, '_phys') : S.min; return n == null ? null : it.flat ? n : m > 0 ? n / m * 90 : 0; };
  const pct = (it, of) => {
    const me = of(s, x), vs = peers.filter(p => (it.core || p.x) && (!it.phys || tracked(p.s, p.x))).map(p => of(p.s, p.x)).filter(n => n != null);
    if(me == null || vs.length < 10) return undefined;
    return Math.round(vs.filter(n => it.low ? n >= me : n < me).length / vs.length * 100);
  };
  const out = [];
  for(const [title, items] of [...(keeper ? KEEPER : FIELD), ...TAIL]){
    const rows = [];
    for(const it of items){
      if((!it.core && !x) || (it.phys && !tracked(s, x))) continue;
      const n = it.val(s, x);
      if(n == null || (it.hide0 && !n)) continue;
      rows.push({title: it.title, statValue: r2(n), per90: r2(p90(it, s, x)), percentileRank: pct(it, it.val), percentileRankPer90: pct(it, (S, X) => p90(it, S, X)), statFormat: it.fmt});
    }
    if(rows.length) out.push({title, items: rows});
  }
  return out;
}

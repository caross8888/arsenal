import {TRAITS_KEY, emptyTraitBook, addTraitMatch} from './_traits.js';
import { ownRatings } from './_rating.js';
import { STATS_KEY, emptyStatBook, addStatMatch } from './_season_stats.js';
import {HEAT_KEY, emptyHeatmaps, addMatchHeatmaps} from './_heatmaps.js';
import {ARTETA_KEY, officialResults} from './_arteta.js';
import {RECORD_KEY, emptyRecords, recordMatch, fixMinutes} from './_records.js';
// api/_pitch.js — PitchAPI(https://api.pitchapi.dev/v1) 공용 모듈. 엔드포인트가 아니다(_로 시작).
//
// 2026-12 Fotmob이 모든 데이터 요청에 Cloudflare Turnstile 토큰을 요구하면서(403 TURNSTILE_SILENT) Fotmob 의존을
// 전부 PitchAPI로 옮겼다(사용자 지정 — 우회는 하지 않는다). 키는 환경변수 PITCHAPI_KEY(대시보드 "비밀")를
// X-API-KEY 헤더로 보낸다. free 플랜은 하루 15,000건(00:00 UTC 초기화)·이번 시즌과 직전 시즌만 읽는다.
//
// PitchAPI엔 순위표·득점 순위·이주의 팀·선수 시즌 기록·팀 스쿼드가 없다. 대신 경기마다 선수 스탯(Fotmob과 같은
// 모양의 stats 그룹)·라인업·이벤트를 준다. 그래서:
//  - 리그 경기 목록(leagueList) — 순위표·일정·승부예측·라운드 결과가 다 여기서 나온다. 메모리 → KV(pa:list) → 원본.
//  - 경기별 요약(pa:ms:{경기id}) + 시즌 합계(pa:agg:v1:{시즌}) — 크론(football?type=sync, syncSeason)이 끝난 경기를
//    몇 개씩 받아 쌓는다. 득점 순위·이주의 팀·스쿼드·선수 상세가 이 합계를 읽기만 한다(백엔드 기준 1·5).
//  - 라운드 번호는 경기 상세(/matches/{id})에만 있어서 경기마다 한 번 받아 pa:meta:{시즌}에 영구 저장한다.
// 모든 원본 호출은 실패하면 KV의 마지막 성공값으로 답한다(leagueList).

const BASE = 'https://api.pitchapi.dev/v1';
export const PA = {
  ARSENAL: 't_1gkhxH',
  PL: 'l_4WFCIZ',
  UCL: 'l_0bfbkO',
  UEL: 'l_38d9HA',
  UECL: 'l_2WZ2tt',
};
// 앱 대회 코드 — 일정 카드·대회 태그가 쓰는 short. 유로파는 일정에선 'EL'(ESPN 시절 코드), 선수 상세에선 'UEL'.
export const PA_COMP = {
  [PA.PL]:   {name: 'Premier League',    short: 'PL',  code: 'PL'},
  [PA.UCL]:  {name: 'Champions League',  short: 'UCL', code: 'UCL'},
  [PA.UEL]:  {name: 'Europa League',     short: 'EL',  code: 'UEL'},
  [PA.UECL]: {name: 'Conference League', short: 'UECL', code: 'UECL'},
};
// 아스날이 나가는 유럽대항전 — 일정·합계 대상(목록 하나에 1회 호출)
export const EURO_LEAGUES = [PA.UCL, PA.UEL];

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

// ── 원본 호출 ────────────────────────────────────────────────────────────
// 같은 인스턴스 안에서 같은 주소를 동시에 부르면 하나로 합치고(in-flight), ttlMs 동안은 메모리 값을 준다.
const _mem = new Map(), _inflight = new Map();
let _calls = 0;
export const paCallCount = () => _calls;
export async function paGet(path, {ttlMs = 0, ms = 9000} = {}){
  const hit = _mem.get(path);
  if(ttlMs && hit && Date.now() - hit.ts < ttlMs) return hit.data;
  if(_inflight.has(path)) return _inflight.get(path);
  const p = (async () => {
    _calls++;
    const r = await fetch(BASE + path, {
      headers: {'X-API-KEY': process.env.PITCHAPI_KEY || '', 'Accept': 'application/json'},
      signal: AbortSignal.timeout(ms),
    });
    if(!r.ok){
      // 본문의 error.code만 남긴다(키가 섞일 일은 없지만 로그는 짧게)
      let code = '';
      try { code = ((await r.json()).error || {}).code || ''; } catch(_){}
      const e = new Error(`PitchAPI ${r.status}${code ? ' ' + code : ''} ${path.split('?')[0]}`);
      e.status = r.status;
      throw e;
    }
    const j = await r.json();
    if(!j || j.data === undefined) throw new Error(`PitchAPI 빈 응답 ${path}`);
    if(ttlMs) _mem.set(path, {data: j.data, ts: Date.now()});
    return j.data;
  })();
  _inflight.set(path, p);
  try { return await p; } finally { _inflight.delete(path); }
}

// 일정과 공용 점수 파일이 같은 조회를 공유한다. 전체 응답에서 공개할 필드만 고른다.
export async function liveScore(id){
  if(!/^m_\w+$/.test(id)) return null;
  const d = await paGet('/matches/' + id + '/live', {ms: 5000, ttlMs: 15000});
  if(!d || (d.match_id && d.match_id !== id)) return null;
  if(d.status === 'not_started') return {id, state: 'pre'};
  const ended = d.status === 'finished';
  if(!ended && (d.status !== 'started' || d.live === false || d.age_seconds > 60)) return null;
  if(!Number.isInteger(d.score_home) || !Number.isInteger(d.score_away)) return null;
  const c = d.clock || {}, period = String(c.period || d.period || '');
  const clock = typeof c === 'string' ? c : c.display ||
    (c.minute == null ? null : String(c.minute) + (c.added ? '+' + c.added : '') + "'");
  const ht = /^(HT|half[ _-]?time)$/i;
  const isHT = !ended && (ht.test(period) || ht.test(clock));
  return {id, state: ended ? 'post' : 'in', home: d.score_home, away: d.score_away,
    clock: ended ? null : clock, isHT, period: /2H|second/i.test(period) ? 2 : 1};
}

// 리그 경기 목록(/leagues/{id}/matches)은 경기 중에도 not_started·null 점수로 남아 있다가 끝나야 바뀐다(2026-12-20 실측:
// 아스날–맨유 하프타임 2-1인데 목록은 not_started). 킥오프 후 3시간 안인데 안 끝난 경기만 /live로 덮어쓴다 —
// 순위표(실시간 순위)와 라운드 패널(LIVE 표시)이 쓴다. /live는 일반 한도와 별도(분당 60)이고 15초 메모리 캐시.
export async function withLive(list, {max = 12} = {}){
  const now = Date.now();
  const cand = list.filter(m => m.st !== 'F' && Date.parse(m.t) <= now && now - Date.parse(m.t) < 3 * 3600 * 1000).slice(0, max);
  if(!cand.length) return list;
  const live = new Map();
  await Promise.all(cand.map(async m => {
    const r = await liveScore(m.id).catch(() => null);
    if(r && r.state !== 'pre') live.set(m.id, r);
  }));
  if(!live.size) return list;
  return list.map(m => {
    const r = live.get(m.id);
    return r ? {...m, st: r.state === 'post' ? 'F' : 'L', sh: r.home, sa: r.away, clock: r.clock, isHT: r.isHT} : m;
  });
}

// ── KV(Upstash REST) ────────────────────────────────────────────────────
export const kvReady = () => !!(KV_URL && KV_TOKEN);
async function kvCmd(cmd){
  const r = await fetch(KV_URL, {
    method: 'POST',
    headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(cmd),
    signal: AbortSignal.timeout(6000),
  });
  if(!r.ok) throw new Error('KV ' + r.status);
  return (await r.json()).result;
}
// 한 대회의 일정이 일시적으로 누락돼도 누적 경기 수는 유지한다. 점수 정정은 같은 ID에 덮어쓴다.
export async function syncArteta(matches, assets){
  const updates = officialResults(matches, PA.ARSENAL);
  if(!kvReady() || !assets || !Object.keys(updates).length) return;
  const raw = await kvCmd(['GET', ARTETA_KEY]);
  if(raw === undefined) throw new Error('감독 전적 조회 실패');
  const old = raw === null ? {} : JSON.parse(raw);
  if(Object.keys(updates).every(id => JSON.stringify(old[id]) === JSON.stringify(updates[id]))) return;
  const managers = await assets.fetch(new Request('https://coyg.co.kr/data/managers.json')).then(r => r.json());
  if(!managers.some(m => m.id === 'mgr_arteta' && m.to_year === null)) return;
  await kvCmd(['SET', ARTETA_KEY, JSON.stringify({...old,...updates})]);
}

export async function kvGet(key){
  if(!kvReady()) return null;
  try { const v = await kvCmd(['GET', key]); return v ? JSON.parse(v) : null; } catch(_){ return null; }
}
export async function kvMGet(keys){
  if(!keys.length) return [];
  if(!kvReady()) return keys.map(() => null);
  try {
    const res = await kvCmd(['MGET', ...keys]);
    return keys.map((_, i) => { try { return res && res[i] ? JSON.parse(res[i]) : null; } catch(_){ return null; } });
  } catch(_){ return keys.map(() => null); }
}
export async function kvSet(key, data, ttlSec){
  if(!kvReady()) return;
  try {
    await kvCmd(ttlSec ? ['SET', key, JSON.stringify(data), 'EX', String(ttlSec)] : ['SET', key, JSON.stringify(data)]);
  } catch(_){}
}
// 여러 SET을 한 번의 HTTP로(명령 수는 그대로 센다)
export async function kvSetMany(items){
  if(!kvReady() || !items.length) return;
  try {
    await fetch(KV_URL.replace(/\/$/, '') + '/pipeline', {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(items.map(([k, v, ttl]) => ttl ? ['SET', k, JSON.stringify(v), 'EX', String(ttl)] : ['SET', k, JSON.stringify(v)])),
      signal: AbortSignal.timeout(10000),
    });
  } catch(_){}
}

// ── 시즌 ────────────────────────────────────────────────────────────────
export function seasonStartYear(d = new Date()){
  const t = new Date(d);
  return t.getUTCMonth() + 1 >= 8 ? t.getUTCFullYear() : t.getUTCFullYear() - 1;
}
export const seasonName = y => `${y}/${y + 1}`;
export const currentSeason = () => seasonName(seasonStartYear());

// ── 리그 경기 목록 ──────────────────────────────────────────────────────
// 모양을 줄여 둔다(원본 380경기 약 200KB → 60KB). st: 'N'(예정)·'L'(진행)·'F'(종료).
function slimMatch(m){
  const st = m.status === 'finished' ? 'F' : m.status === 'started' ? 'L' : 'N';
  const team = t => ({id: (t || {}).id || null, n: (t || {}).name || '', img: (t || {}).image_url || null});
  return {id: m.id, t: m.time_utc || (m.date ? m.date + 'T00:00:00Z' : null), st,
    h: team(m.home_team), a: team(m.away_team),
    sh: typeof m.score_home === 'number' ? m.score_home : null,
    sa: typeof m.score_away === 'number' ? m.score_away : null};
}
const LIST_KEY = (league, season) => `pa:list:v1:${league}:${season}`;
const _listMem = new Map();
const _listWritten = new Map();   // 이 인스턴스가 마지막으로 KV에 쓴 내용(같으면 다시 안 쓴다)
// maxAgeMs: 이보다 오래된 목록이면 원본에서 다시 받는다. 원본이 실패하면 나이와 상관없이 KV 마지막 성공값.
// 끝난 시즌은 바뀌지 않으니 KV에 영구 저장한다.
// 같은 목록을 동시에 여러 함수가 부르면(프리뷰 묶음의 예측·예상 XI 등) KV·원본을 한 번만 읽는다.
const _listInflight = new Map();
export async function leagueList(league, season = currentSeason(), {maxAgeMs = 5 * 60 * 1000} = {}){
  const key = LIST_KEY(league, season);
  const m = _listMem.get(key);
  if(m && Date.now() - m.at < maxAgeMs) return m.matches;
  if(_listInflight.has(key)) return _listInflight.get(key);
  const p = loadList(league, season, key, m, maxAgeMs);
  _listInflight.set(key, p);
  try { return await p; } finally { _listInflight.delete(key); }
}
async function loadList(league, season, key, m, maxAgeMs){
  const kvHit = m ? null : await kvGet(key);
  if(kvHit && Date.now() - kvHit.at < maxAgeMs){
    _listMem.set(key, kvHit);
    _listWritten.set(key, JSON.stringify(kvHit.matches));
    return kvHit.matches;
  }
  try {
    const d = await paGet(`/leagues/${league}/matches?status=all&season=${encodeURIComponent(season)}`);
    const matches = (d.matches || []).map(slimMatch).filter(x => x.id && x.t)
      .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
    if(!matches.length) throw new Error('빈 목록');
    const entry = {at: Date.now(), matches};
    _listMem.set(key, entry);
    // KV는 바뀔 때만 쓴다(백엔드 기준 3). 시각(at)만 새로 찍으려고 쓰지는 않는다 — 다른 인스턴스는
    // KV 값이 maxAge보다 오래돼 보이면 원본을 한 번 더 부를 뿐이다(원본 1회 < KV 쓰기 + 다음 읽기).
    const body = JSON.stringify(matches);
    const prev = _listWritten.get(key) ?? (kvHit ? JSON.stringify(kvHit.matches) : null);
    if(body !== prev){
      const past = seasonStartYear() > Number(String(season).slice(0, 4));
      await kvSet(key, entry, past ? undefined : 30 * 24 * 3600);
      _listWritten.set(key, body);
    }
    return matches;
  } catch(e){
    const last = kvHit || m || await kvGet(key);
    if(last && last.matches && last.matches.length){
      _listMem.set(key, {...last, at: Date.now() - maxAgeMs + 60 * 1000});   // 1분 뒤 다시 시도
      return last.matches;
    }
    throw e;
  }
}
// 진행 중이거나 킥오프 30분 전~3시간 뒤 경기가 있는가 — 목록 신선도(maxAge)를 고르는 데 쓴다
export function hasActive(matches, teamId){
  const now = Date.now();
  return (matches || []).some(m => (!teamId || m.h.id === teamId || m.a.id === teamId)
    && (m.st === 'L' || (m.st !== 'F' && Math.abs(Date.parse(m.t) - now) < 3 * 3600 * 1000)));
}
export const isOurs = (m, teamId = PA.ARSENAL) => m.h.id === teamId || m.a.id === teamId;

// ── 경기 정보(라운드·심판·경기장) ─────────────────────────────────────────
// 시즌마다 키 하나 {경기id: {r, ref, std}} — 크론이 빠진 경기만 채운다.
export const META_KEY = season => `pa:meta:v1:${season}`;
export function metaOf(info){
  return {r: info.round_name != null ? String(info.round_name) : null, ref: info.referee || null, std: info.stadium || null};
}

// ── 포지션 ──────────────────────────────────────────────────────────────
// 라인업의 position_id — 선발은 Fotmob과 같은 포메이션 슬롯 코드(11 GK, 3x 수비, 5x 윙백, 6x~8x 미드, 10x 공격),
// 교체 명단은 0~3(GK/DF/MF/FW). 숫자 하나로 4갈래를 낸다.
export function posGroupOf(pid){
  if(pid == null || pid === '') return null;
  const n = Number(pid);
  if(!Number.isFinite(n)) return null;
  if(n >= 0 && n <= 3) return n;
  if(n < 20) return 0;
  if(n < 60) return 1;
  if(n < 100) return 2;
  return 3;
}
export const POS4 = ['GK', 'DF', 'MF', 'FW'];
// 슬롯 코드 → 역할(_lineup.js의 ROLE_COMPAT 기준). 좌우는 좌표가 가린다.
export function roleOfSlot(pid){
  const n = Number(pid);
  if(!Number.isFinite(n)) return null;
  if(n >= 0 && n <= 3) return null;   // 교체 명단 — 4갈래뿐이라 역할을 모른다
  if(n < 20) return 'GK';
  if(n < 40) return (n === 32 || n === 38 || n === 31 || n === 39) ? 'FB' : 'CB';
  if(n < 60) return 'FB';
  if(n < 70) return 'DM';
  if(n < 80) return (n === 71 || n === 79) ? 'W' : 'CM';
  if(n < 100) return (n === 81 || n === 89 || n === 82 || n === 88) ? 'W' : 'AM';
  return (n === 103 || n === 107 || n === 102 || n === 108) ? 'W' : 'ST';
}

// ── 경기 하나 → 요약(pa:ms) ───────────────────────────────────────────────
const STAT = (p, key) => {
  for(const g of (p.stats || [])) for(const v of Object.values(g.stats || {})) if(v && v.key === key) return v.stat || {};
  return null;
};
const num = s => (s && typeof s.value === 'number') ? s.value : 0;
// 경기 요약에서 자체 평점(_rating.js)에 필요한 선수별 맥락
const whoOf = ms => {
  const by = new Map(ms.ps.map(p => [p.id, p]));
  return id => { const p = by.get(id); return p && {...p, gf: p.t === ms.h ? ms.sh : ms.sa, ga: p.t === ms.h ? ms.sa : ms.sh}; };
};
// 원본에 출전 시간이 통째로 빠진 경기(2026-12-21 첼시–빌라 실측)용 — 선발·교체·퇴장 시각으로 낸 근사값
function minutesFromEvents(lineup, events){
  const out = {}, clamp = v => Math.min(90, Math.max(1, v));
  for(const [id, p] of Object.entries(lineup)) if(p.s) out[id] = 90;
  const from = {};
  for(const e of events){
    const id = e.player && e.player.id, at = Number(e.minute);
    if(!id || !Number.isFinite(at)) continue;
    if(e.event_type === 'substitution'){
      if(out[id]) out[id] = clamp(at - (from[id] || 0));
      const on = e.sub_in_player && e.sub_in_player.id;
      if(on){ from[on] = at; out[on] = clamp(90 - at); }
    } else if(/red/i.test(e.event_type) && out[id]) out[id] = clamp(at - (from[id] || 0));
  }
  return out;
}
// 선수 줄 + 라인업 + 이벤트(카드·교체) → 작게. withShots면 슈팅(아스날 경기만 — 선수 상세 슈팅맵)도 받는다.
export async function buildMatchSummary(m, league, {withShots = false, onPlayers = null} = {}){
  const id = m.id;
  const [pl, lu, ev, sh] = await Promise.all([
    paGet(`/matches/${id}/players`),
    paGet(`/matches/${id}/lineups`).catch(() => null),
    paGet(`/matches/${id}/events`).catch(() => null),
    withShots ? paGet(`/matches/${id}/shots`).catch(() => null) : Promise.resolve(null),
  ]);
  const cards = {};
  for(const e of ((ev && ev.events) || [])){
    const pid = e.player && e.player.id;
    if(!pid) continue;
    if(/yellow/i.test(e.event_type)) (cards[pid] = cards[pid] || {y: 0, r: 0}).y++;
    if(/red/i.test(e.event_type)) (cards[pid] = cards[pid] || {y: 0, r: 0}).r++;
  }
  const lineup = {};
  const sideLu = {};
  for(const side of ['home', 'away']){
    const t = lu && lu[side];
    if(!t) continue;
    const teamId = side === 'home' ? m.h.id : m.a.id;
    sideLu[side] = {team: teamId, f: t.formation || null, coach: (t.coach && t.coach.name) || null,
      xi: (t.starters || []).map(p => p.player_id), bench: (t.subs || []).map(p => p.player_id)};
    (t.starters || []).forEach(p => { lineup[p.player_id] = {s: 1, slot: p.position_id, num: p.shirt_number || null, x: p.pitch_x, y: p.pitch_y, cap: p.is_captain ? 1 : 0}; });
    (t.subs || []).forEach(p => { lineup[p.player_id] = {s: 0, slot: p.position_id, num: p.shirt_number || null}; });
  }
  const ps = (Array.isArray(pl) ? pl : []).map(r => {
    const p = r.player || {};
    const min = num(STAT(r, 'minutes_played'));
    const lp = lineup[p.id] || {};
    const isGk = !!STAT(r, 'saves') || !!STAT(r, 'goals_conceded') || lp.slot === 11 || lp.slot === 0;
    const rating = STAT(r, 'rating_title');
    const c = cards[p.id] || {};
    return {
      id: p.id, n: p.name || '', t: r.team_id, img: p.image_url || null,
      min, st: lp.s ? 1 : 0, pos: posGroupOf(lp.slot ?? null) ?? (isGk ? 0 : null), slot: lp.slot ?? null, num: lp.num || null,
      g: num(STAT(r, 'goals')), as: num(STAT(r, 'assists')), xg: num(STAT(r, 'expected_goals')), xa: num(STAT(r, 'expected_assists')),
      sh: num(STAT(r, 'total_shots')), sot: num(STAT(r, 'ShotsOnTarget')),
      r: rating && typeof rating.value === 'number' ? rating.value : null,
      gk: isGk ? 1 : 0, sv: num(STAT(r, 'saves')), gc: num(STAT(r, 'goals_conceded')),
      yc: c.y || 0, rc: c.r || 0,
      ...(lp.s ? {x: lp.x, y: lp.y} : {}),
    };
  }).filter(p => p.id);   // 안 뛴 교체 선수(min 0)도 명단용으로 남긴다 — 합계엔 안 들어간다(addLine)
  const out = {id, lg: league, at: m.t, h: m.h.id, a: m.a.id, hn: m.h.n, an: m.a.n, sh: m.sh, sa: m.sa,
    ps, lu: sideLu, v: 1};
  if(ps.length && !ps.some(p => p.min > 0)){
    const mins = minutesFromEvents(lineup, (ev && ev.events) || []);
    for(const p of ps) p.min = mins[p.id] || 0;
  }
  // 평점이 안 오면(2026-12-20부터) 자체 평점으로 채우고 own을 남긴다
  if(!ps.some(p => p.r != null)){
    const own = ownRatings(pl, whoOf(out));
    for(const p of ps) if(own[p.id] != null){ p.r = own[p.id]; out.own = 1; }
  }
  if(onPlayers && ps.length) onPlayers(pl);
  if(withShots && sh){
    out.shots = [];
    for(const per of (sh.periods || [])) for(const s of (per.shots || [])){
      out.shots.push({p: s.player && s.player.id, t: s.team_id, x: s.x, y: s.y, min: s.minute,
        xg: s.expected_goals, xgot: s.expected_goals_on_target, on: s.is_on_target ? 1 : 0,
        blk: s.is_blocked ? 1 : 0, bx: s.blocked_x ?? null, by: s.blocked_y ?? null, gy: s.goal_crossed_y ?? null,
        ev: s.event_type || '', og: s.is_own_goal ? 1 : 0, type: s.shot_type || '', sit: s.situation || ''});
    }
  }
  return out;
}

// ── 시즌 합계 ────────────────────────────────────────────────────────────
// pa:agg:v1:{시즌} = {done: {경기id: 1}, mx: {경기id: [홈xG, 원정xG]}, pl: {선수id: 줄}, euro: {선수id: 줄}(아스날 유럽대항전만),
//   teams: {팀id: {coach, f, xi:[{id,pos}], last}}, totw: {라운드: [선수]}, players: {선수id: {n, img, t, num, pos, last}}}
export const AGG_KEY = season => `pa:agg:v1:${season}`;
export const MS_KEY = id => `pa:ms:v1:${id}`;
export const SHOTS_KEY = season => `pa:shots:v1:${season}`;
function addLine(bucket, p, ms){
  const r = bucket[p.id] = bucket[p.id] || {app: 0, st: 0, min: 0, g: 0, as: 0, xg: 0, xa: 0, sh: 0, sot: 0, rs: 0, rn: 0, sv: 0, gc: 0, cs: 0, yc: 0, rc: 0, t: p.t};
  if(p.min > 0) r.app++;
  if(p.st) r.st++;
  r.min += p.min; r.g += p.g; r.as += p.as; r.xg += p.xg; r.xa += p.xa; r.sh += p.sh; r.sot += p.sot;
  if(p.r != null && p.min > 0){ r.rs += p.r; r.rn++; }
  r.sv += p.sv; r.gc += p.gc; r.yc += p.yc; r.rc += p.rc;
  // 클린시트: 골키퍼가 60분 이상 뛰고 그 사이 실점 0(Fotmob 기준과 같다)
  if(p.gk && p.min >= 60 && p.gc === 0) r.cs++;
  r.t = p.t;
}
// 이미 합산한 경기의 요약을 고친 것으로 바꾼다 — 옛 줄을 빼고 새 줄을 더한다
export function refoldMatch(agg, old, ms, round){
  const euro = ms.lg !== PA.PL, bucket = euro ? (agg.euro = agg.euro || {}) : agg.pl;
  const counted = p => (p.min > 0 || p.st) && (!euro || p.t === PA.ARSENAL);
  for(const p of old.ps){
    const r = counted(p) && bucket[p.id];
    if(!r) continue;
    const one = {}, team = r.t; addLine(one, p, old);
    for(const [k, v] of Object.entries(one[p.id])) if(typeof v === 'number') r[k] -= v;
    r.t = team;
  }
  for(const p of ms.ps){
    if(!counted(p)) continue;
    const team = bucket[p.id] && bucket[p.id].t;
    addLine(bucket, p, ms);
    if(team) bucket[p.id].t = team;
    const pr = agg.players[p.id];
    if(pr && (!pr.play || pr.play < ms.at)) pr.play = ms.at;
  }
  if(!euro && round) refreshTotw(agg, ms, round);
}
function refreshTotw(agg, ms, round){
  const pool = (agg.totwPool = agg.totwPool || {}), ids = new Set(ms.ps.map(p => p.id));
  pool[round] = (pool[round] || []).filter(p => !ids.has(p.id));
  addTotw(agg, ms, round);
  agg.rv = (agg.rv || 0) + 1;   // 이주의 팀 메모리(football.js totwTeam)를 새로 만들게 한다
}
export function foldMatch(agg, ms, round){
  if(agg.done[ms.id]) return;
  agg.done[ms.id] = 1;
  const euro = ms.lg !== PA.PL;
  const bucket = euro ? (agg.euro = agg.euro || {}) : agg.pl;
  let hx = 0, ax = 0;
  for(const p of ms.ps){
    if(euro && p.t !== PA.ARSENAL) continue;   // 유럽대항전은 아스날 선수만(선수 상세용)
    if(p.min > 0 || p.st) addLine(bucket, p, ms);
    if(p.t === ms.h) hx += p.xg; else ax += p.xg;
    const pr = agg.players[p.id];
    if(!pr || !pr.last || ms.at >= pr.last){
      agg.players[p.id] = {n: p.n, img: p.img, t: p.t, num: p.num || (pr && pr.num) || null,
        pos: p.pos != null ? p.pos : (pr ? pr.pos : null), last: ms.at,
        // 마지막으로 실제로 뛴 경기 시각 — 명단(벤치)에만 드는 선수와 구분한다
        play: (p.min > 0 || p.st) ? ms.at : (pr ? pr.play || null : null)};
    }
  }
  if(!euro) agg.mx[ms.id] = [Math.round(hx * 100) / 100, Math.round(ax * 100) / 100];
  for(const side of Object.values(ms.lu || {})){
    if(!side.team) continue;
    const prev = agg.teams[side.team];
    if(prev && prev.last > ms.at) continue;
    agg.teams[side.team] = {coach: side.coach, f: side.f, last: ms.at,
      xi: side.xi.map(id => { const q = ms.ps.find(p => p.id === id); return {id, pos: q ? q.pos : null}; })};
  }
  if(!euro && round) addTotw(agg, ms, round);
}
// 이주의 팀 — 라운드마다 평점 순으로 4-3-3(60분 이상 뛴 선수). Fotmob의 자체 선정 대신 같은 평점으로 뽑는다.
function addTotw(agg, ms, round){
  const pool = (agg.totwPool = agg.totwPool || {});
  const list = pool[round] = pool[round] || [];
  for(const p of ms.ps){
    if(p.r == null || p.min < 60 || p.pos == null) continue;
    list.push({id: p.id, n: p.n, r: p.r, pos: p.pos, t: p.t, img: p.img});
  }
  // 포지션별 상위만 남겨 키 크기를 묶는다
  const keep = [];
  [0, 1, 2, 3].forEach(g => keep.push(...list.filter(p => p.pos === g).sort((a, b) => b.r - a.r).slice(0, g === 0 ? 1 : 4)));
  pool[round] = keep;
}
export function totwOf(agg, round){
  const list = ((agg.totwPool || {})[round]) || [];
  const by = g => list.filter(p => p.pos === g).sort((a, b) => b.r - a.r);
  const rows = [[by(0).slice(0, 1), 0.08], [by(1).slice(0, 4), 0.3], [by(2).slice(0, 3), 0.56], [by(3).slice(0, 3), 0.82]];
  const top = Math.max(0, ...rows.flatMap(([row]) => row.map(p => p.r)));   // 뽑힌 11명 중 최고 평점
  const out = [];
  for(const [row, y] of rows){
    row.forEach((p, i) => out.push({id: p.id, name: p.n, rating: Math.round(p.r * 100) / 100, isTop: p.r === top,
      teamId: p.t, photo: p.img, x: row.length === 1 ? 0.5 : 0.12 + (0.76 * i) / (row.length - 1), y}));
  }
  return out;
}
// 이주의 팀(포메이션 가변) — 라운드 경기 요약(pa:ms)의 선발 슬롯으로 세부 포지션·좌우를 나눠, 아래 포메이션 중
// 평점 합이 가장 높은 11명을 고른다. 선수는 실제로 뛴 자리에만 들어간다(센터백 넷으로 백4를 채우지 않는다).
// 슬롯 좌우: 끝자리가 작을수록 오른쪽(32 라이트백 ↔ 38 레프트백). 근거는 이번 시즌 160경기 라인업 좌표 실측.
const TOTW_ROLE = {11: 'GK', 33: 'CB', 34: 'CB', 35: 'CB', 36: 'CB', 37: 'CB',
  32: 'RB', 51: 'RB', 62: 'RB', 71: 'RB', 38: 'LB', 59: 'LB', 68: 'LB', 79: 'LB',
  63: 'CM', 64: 'CM', 65: 'CM', 66: 'CM', 67: 'CM', 73: 'CM', 74: 'CM', 75: 'CM', 76: 'CM', 77: 'CM',
  84: 'AM', 85: 'AM', 86: 'AM', 72: 'RW', 82: 'RW', 83: 'RW', 103: 'RW', 78: 'LW', 87: 'LW', 88: 'LW', 107: 'LW',
  102: 'RW', 108: 'LW', 104: 'ST', 105: 'ST', 106: 'ST', 115: 'ST'};
// 줄마다 [세로 위치, 왼쪽→오른쪽 자리]. 평점 합이 같으면 앞에 적은 포메이션.
const B4 = [0.28, ['LB', 'CB', 'CB', 'RB']], B3 = [0.26, ['CB', 'CB', 'CB']];
const TOTW_FORMATIONS = {
  '4-2-3-1': [B4, [0.46, ['CM', 'CM']], [0.65, ['LW', 'AM', 'RW']], [0.84, ['ST']]],
  '4-3-3':   [B4, [0.54, ['CM', 'CM', 'CM']], [0.8, ['LW', 'ST', 'RW']]],
  '4-4-2':   [B4, [0.55, ['LW', 'CM', 'CM', 'RW']], [0.82, ['ST', 'ST']]],
  '4-3-1-2': [B4, [0.46, ['CM', 'CM', 'CM']], [0.65, ['AM']], [0.84, ['ST', 'ST']]],
  '3-4-2-1': [B3, [0.46, ['LB', 'CM', 'CM', 'RB']], [0.66, ['AM', 'AM']], [0.84, ['ST']]],
  '3-4-3':   [B3, [0.52, ['LB', 'CM', 'CM', 'RB']], [0.8, ['LW', 'ST', 'RW']]],
  '3-5-2':   [B3, [0.52, ['LB', 'CM', 'CM', 'CM', 'RB']], [0.82, ['ST', 'ST']]],
};
export function totwFromSummaries(list){
  const by = {};
  for(const ms of list) for(const p of (ms && ms.ps) || []){
    const role = p.st && p.r != null && p.min >= 60 ? TOTW_ROLE[p.slot] : null;
    if(role) (by[role] = by[role] || []).push(p);
  }
  for(const l of Object.values(by)) l.sort((a, b) => b.r - a.r || (b.g + b.as) - (a.g + a.as) || (a.id < b.id ? -1 : 1));
  let best = null;
  for(const [formation, lines] of Object.entries(TOTW_FORMATIONS)){
    const need = {};
    for(const role of ['GK', ...lines.flatMap(l => l[1])]) need[role] = (need[role] || 0) + 1;
    if(Object.entries(need).some(([role, n]) => (by[role] || []).length < n)) continue;
    const sum = Object.entries(need).reduce((t, [role, n]) => t + by[role].slice(0, n).reduce((x, p) => x + p.r, 0), 0);
    if(!best || sum > best.sum + 1e-9) best = {formation, lines, need, sum};
  }
  if(!best) return null;
  // 같은 역할이 여럿이면 실제로 뛴 쪽(좌표 y가 클수록 오른쪽)에 맞춰 왼쪽부터 놓는다
  const picks = {};
  for(const [role, n] of Object.entries(best.need)) picks[role] = by[role].slice(0, n).sort((a, b) => (a.y ?? 0.5) - (b.y ?? 0.5));
  const top = Math.max(...Object.values(picks).flat().map(p => p.r));
  const players = [];
  for(const [y, roles] of [[0.08, ['GK']], ...best.lines]) roles.forEach((role, i) => {
    const p = picks[role].shift(), n = roles.length;
    const gap = n >= 5 ? 0.2 : n === 4 ? 0.25 : n === 3 ? 0.3 : 0.34;
    // 화면은 left = 1 - x로 그린다(옛 Fotmob 좌표계) — x가 작을수록 오른쪽
    players.push({id: p.id, name: p.n, rating: Math.round(p.r * 100) / 100, isTop: p.r === top, teamId: p.t, photo: p.img,
      role, x: Math.round((0.5 - (i - (n - 1) / 2) * gap) * 1000) / 1000, y});
  });
  return {formation: best.formation, players};
}
export const emptyAgg = () => ({v: 1, done: {}, mx: {}, pl: {}, euro: {}, teams: {}, players: {}, totwPool: {}});

// 끝난 지 이만큼 지난 경기만 합계에 넣는다 — 종료 직후엔 평점·스탯이 아직 바뀐다.
export const SETTLE_MS = 3 * 3600 * 1000;

// 아스날 1군 명단 — 이번 시즌 경기(모든 대회) 라인업에 아스날로 든 선수. 이적해 나간 선수는 마지막 소속이 바뀐다.
export function arsenalRosterFromAgg(agg){
  return Object.entries(agg.players || {})
    .filter(([, p]) => p.t === PA.ARSENAL)
    .map(([id, p]) => ({id, ...p, pl: (agg.pl || {})[id] || null, euro: (agg.euro || {})[id] || null}));
}

// ── 평점 없이 합산된 경기 채우기 ─────────────────────────────────────────
// PitchAPI가 2026-12-20에 선수 평점(rating_title)을 모든 요금제에서 없앴다(지난 경기 포함, 운영사 확인). 새 경기는
// buildMatchSummary가 자체 평점(_rating.js)을 넣는다. 자체 평점도 못 낸 경기(선수 기록이 덜 온 경우)와 이 기능 전에
// 평점 없이 들어간 경기만 pa:nr:v2:{시즌} = {scan, at, ids: {경기id: 마지막 시도}}에 적어 두고 /players를 다시 받아
// 채운다. 못 채우면 3시간 뒤 다른 경기부터. 목록이 비면 호출이 없다.
export const NORATE_KEY = season => `pa:nr:v2:${season}`;
const NORATE_EVERY = 3 * 3600 * 1000;
const NORATE_BATCH = 4;   // 한 실행에 복구할 최대 경기 수
const rated = ms => ms.ps.filter(p => p.r != null).length >= 11;
// 요약·시즌 합계·이주의 팀 후보에 평점만 더한다. 이미 있는 평점은 건드리지 않아 두 번 더해지지 않는다.
export function applyRatings(agg, ms, rows, round){
  let got = {}, own = false;
  for(const r of Array.isArray(rows) ? rows : []){
    const v = STAT(r, 'rating_title');
    if(r.player && v && typeof v.value === 'number') got[r.player.id] = v.value;
  }
  if(Object.keys(got).length < 11){ got = ownRatings(rows, whoOf(ms)); own = true; }
  if(Object.keys(got).length < 11) return false;
  if(own) ms.own = 1;
  const euro = ms.lg !== PA.PL, bucket = (euro ? agg.euro : agg.pl) || {};
  for(const p of ms.ps){
    if(p.r != null || got[p.id] == null) continue;
    p.r = got[p.id];
    if(euro && p.t !== PA.ARSENAL) continue;
    const line = bucket[p.id];
    if(line && p.min > 0){ line.rs += p.r; line.rn++; }
  }
  if(!euro && round) refreshTotw(agg, ms, round);
  return true;
}

const statScope = lg => lg === PA.PL ? {} : {euro: true, onlyTeam: PA.ARSENAL};
// ── 크론: 빠진 경기 정보·요약을 조금씩 채운다 ─────────────────────────────
// budget: 이번 실행에서 PitchAPI를 부를 최대 횟수. 남은 일 수(pending)를 돌려준다 — 남았으면 크론이 1분 뒤 또 부른다.
export async function syncSeason({budget = 16, season = currentSeason()} = {}){
  const started = _calls;
  const used = () => _calls - started;
  const lists = {};
  const historical = season !== currentSeason();
  const maxAge = historical ? 30 * 86400000 : 0;
  lists[PA.PL] = await leagueList(PA.PL, season, {maxAgeMs: maxAge || 5 * 60 * 1000});
  for(const lg of EURO_LEAGUES) lists[lg] = await leagueList(lg, season, {maxAgeMs: maxAge || 30 * 60 * 1000}).catch(() => []);
  // 읽기 실패를 빈 시즌으로 오인해 기존 합계를 덮어쓰지 않는다.
  if(!kvReady()) throw new Error('KV 설정 없음');
  const stored = await kvCmd(['MGET', META_KEY(season), AGG_KEY(season), SHOTS_KEY(season), RECORD_KEY(season), HEAT_KEY(season), TRAITS_KEY(season), NORATE_KEY(season), STATS_KEY(season)]);
  if(!Array.isArray(stored) || stored.length !== 8) throw new Error('시즌 기록 조회 실패');
  const [meta0, agg0, shots0, book0, heat0, traits0, nr0, stats0] = stored.map(v => v == null ? null : JSON.parse(v));
  const book = book0 || emptyRecords();
  const meta = meta0 || {}, agg = agg0 && agg0.v === 1 ? agg0 : emptyAgg(), shots = shots0 || {};
  let metaChanged = false, aggChanged = false, shotsChanged = false;
  const report = {rounds: 0, matches: 0, failed: 0};
  const msWrites = [];   // 경기 요약은 끝에 합계와 같이 파이프라인 한 번으로 쓴다(외부 요청 수 절약)

  // 이관 전 저장한 요약도 처리한다. 이미 합산한 경기에는 원본 API 호출이 필요 없다.
  const missing = Object.keys(agg.done).filter(id => !book.done[id]);
  const start = missing.length ? (book.offset || 0) % missing.length : 0;
  const batch = missing.slice(start).concat(missing.slice(0,start)).slice(0,10);
  let added = 0;
  if(batch.length){
    const old = await kvMGet(batch.map(MS_KEY));
    for(const ms of old) if(recordMatch(book, ms, PA, roleOfSlot)) added++;
    // 누락된 요약이 뒤의 경기 처리를 막지 않게 한다.
    book.offset = start + batch.length - added;
  }
  // 1) 라운드 — PL 전 경기 + 아스날 유럽대항전
  const needMeta = [...lists[PA.PL], ...EURO_LEAGUES.flatMap(lg => (lists[lg] || []).filter(m => isOurs(m)))]
    .filter(m => !meta[m.id]);
  // 2) 합계 — 끝나고 SETTLE_MS 지난 PL 전 경기 + 아스날 유럽대항전
  const now = Date.now();
  const settled = m => m.st === 'F' && now - Date.parse(m.t) > SETTLE_MS;
  const needStats = [
    ...lists[PA.PL].filter(m => settled(m) && !agg.done[m.id]).map(m => ({m, lg: PA.PL})),
    ...EURO_LEAGUES.flatMap(lg => (lists[lg] || []).filter(m => isOurs(m) && settled(m) && !agg.done[m.id]).map(m => ({m, lg}))),
  ];
  // 아스날 경기 먼저, 그다음 최근 경기부터 — 처음 채울 때(약 2시간) 1군 명단·선수 상세·예상 XI가 몇 분 안에 뜨게
  needStats.sort((x, y) => (isOurs(y.m) - isOurs(x.m)) || (Date.parse(y.m.t) - Date.parse(x.m.t)));
  const nr = nr0 || {ids: {}}, recovered = [];
  const statBook = stats0 || emptyStatBook();
  let statsChanged = false;
  let nrChanged = false;
  // 합계가 먼저(화면에 바로 보이는 값), 라운드는 남는 예산으로. 합계엔 라운드가 필요하니 그 경기 정보부터.
  for(const {m, lg} of needStats){
    const need = (meta[m.id] ? 0 : 1) + 3 + (isOurs(m) ? 1 : 0);
    if(used() + need > budget) break;
    try {
      if(!meta[m.id]){ meta[m.id] = metaOf(await paGet(`/matches/${m.id}`)); metaChanged = true; report.rounds++; }
      const ms = await buildMatchSummary(m, lg, {withShots: isOurs(m), onPlayers: rows => {
        if(addStatMatch(statBook, m.id, rows, statScope(lg))) statsChanged = true;
      }});
      if(!ms.ps.length) throw new Error('선수 기록 없음');
      if(ms.shots){
        for(const s of ms.shots){ if(s.t !== PA.ARSENAL || !s.p) continue; (shots[s.p] = shots[s.p] || []).push({...s, m: m.id, comp: PA_COMP[lg].code, h: m.h.n, a: m.a.n, hid: m.h.id, aid: m.a.id, hi: m.h.img, ai: m.a.img, hs: m.sh, as: m.sa, d: m.t}); }
        delete ms.shots;
        shotsChanged = true;
      }
      // 아스날 경기는 영구, 타팀은 400일(다음 시즌이면 진입점이 없다)
      msWrites.push([MS_KEY(m.id), ms, isOurs(m) ? undefined : 400 * 86400]);
      if(recordMatch(book, ms, PA, roleOfSlot)) added++;
      foldMatch(agg, ms, lg === PA.PL ? Number((meta[m.id] || {}).r) || null : null);
      if(!rated(ms)){ nr.ids[m.id] = now; nrChanged = true; }
      aggChanged = true;
      report.matches++;
    } catch(e){ report.failed++; report.lastError = e.message; break; }
  }
  for(const m of needMeta){
    if(meta[m.id]) continue;
    if(used() + 1 > budget) break;
    try { meta[m.id] = metaOf(await paGet(`/matches/${m.id}`)); metaChanged = true; report.rounds++; }
    catch(e){ report.failed++; report.lastError = e.message; break; }
  }
  // 평점 복구 — 이 기능 전에 평점 없이 들어간 경기는 처음 한 번 최근 14일 요약에서 찾는다
  const listed = Object.fromEntries(Object.values(lists).flat().map(m => [m.id, m]));
  if(!nr.scan && !historical){
    const ids = Object.keys(agg.done).filter(id => listed[id] && now - Date.parse(listed[id].t) < 14 * 86400000);
    const old = ids.length ? await kvMGet(ids.map(MS_KEY)) : [];
    if(old.every(Boolean)){ old.forEach(ms => { if(!rated(ms)) nr.ids[ms.id] = nr.ids[ms.id] || 0; }); nr.scan = 1; nrChanged = true; }
  }
  if(Object.keys(nr.ids).length && now - (nr.at || 0) >= NORATE_EVERY){
    // 가장 오래 전에 시도한 경기부터(한 경기만 계속 비어도 다른 경기가 막히지 않게)
    const order = Object.keys(nr.ids).sort((a, b) => nr.ids[a] - nr.ids[b] || Date.parse((listed[b] || {}).t || 0) - Date.parse((listed[a] || {}).t || 0));
    for(const id of order.slice(0, NORATE_BATCH)){
      if(used() + 4 > budget) break;
      const rows = await paGet(`/matches/${id}/players`, {ms: 5000}).catch(() => null);
      let [ms] = rows ? await kvMGet([MS_KEY(id)]) : [];
      const round = ms && ms.lg === PA.PL ? Number((meta[id] || {}).r) || null : null;
      let ok = false;
      if(ms && ms.ps.some(p => p.min > 0)) ok = applyRatings(agg, ms, rows, round);
      else if(ms && listed[id]){   // 출전 시간까지 빠진 경기는 요약을 다시 만들어 합계를 바꿔 넣는다
        const fresh = await buildMatchSummary(listed[id], ms.lg).catch(() => null);
        if(fresh && rated(fresh)){ refoldMatch(agg, ms, fresh, round); if(fixMinutes(book, fresh, PA, roleOfSlot)) added++; ms = fresh; ok = true; }
      }
      if(!ok){ nr.ids[id] = now; nrChanged = true; continue; }   // 다음 경기는 계속 해 본다
      msWrites.push([MS_KEY(id), ms, ms.h === PA.ARSENAL || ms.a === PA.ARSENAL ? undefined : 400 * 86400]);
      delete nr.ids[id];
      recovered.push(id);
      nrChanged = aggChanged = true;
    }
    if(!recovered.length){ nr.at = now; nrChanged = true; }   // 하나도 못 채웠으면 3시간 쉰다
  }
  // 선수·팀 기록을 우선 처리한 뒤 남은 예산에서 아스날 경기만 수집한다.
  const heat = heat0 || emptyHeatmaps();
  const heatPending = [PA.PL, ...EURO_LEAGUES].flatMap(lg =>
    lists[lg].filter(m => isOurs(m) && settled(m) && !heat.done[m.id] && (heat.retry[m.id] || 0) <= now)
      .map(m => ({m, lg}))).sort((a,b) => Date.parse(b.m.t) - Date.parse(a.m.t));
  let heatAttempts = 0;
  report.heatmaps = 0;
  for(const {m, lg} of heatPending){
    if(used() >= budget || heatAttempts >= 3) break;
    heatAttempts++;
    const data = await paGet(`/matches/${m.id}/heatmaps?frame=acting_ltr`, {ms:5000}).catch(() => null);
    if(addMatchHeatmaps(heat, m.id, PA_COMP[lg].code, data, PA.ARSENAL)) report.heatmaps++;
    else heat.retry[m.id] = now + 6 * 3600000;
  }
  // 시즌 성적(_season_stats.js) — 이 기능 전에 합산한 경기를 한 번에 3경기씩 채운다. 새 경기는 위에서 같은 응답으로 바로 넣는다.
  const inEuro = new Set(EURO_LEAGUES.flatMap(lg => (lists[lg] || []).map(m => m.id)));
  const statPending = Object.keys(agg.done).filter(id => !statBook.done[id] && listed[id] && (statBook.retry[id] || 0) <= now)
    .sort((a, b) => Number(isOurs(listed[b])) - Number(isOurs(listed[a])) || Date.parse(listed[b].t) - Date.parse(listed[a].t));
  let statAttempts = 0;
  for(const id of statPending){
    if(used() >= budget || statAttempts >= 3) break;
    statAttempts++;
    statsChanged = true;
    const rows = await paGet(`/matches/${id}/players`, {ms: 5000}).catch(() => null);
    if(!addStatMatch(statBook, id, rows, statScope(inEuro.has(id) ? PA.UCL : PA.PL))) statBook.retry[id] = now + 6 * 3600000;
  }
  const traitBook = traits0 || emptyTraitBook();
  const traitPending = lists[PA.PL].filter(m => settled(m) && !traitBook.done[m.id] && (traitBook.retry[m.id] || 0)<=now)
    .sort((a,b) => Number(isOurs(b))-Number(isOurs(a)) || Date.parse(b.t)-Date.parse(a.t));
  let traitAttempts = 0;
  report.traitMatches = 0;
  for(const m of traitPending){
    if(used()>=budget || traitAttempts>=2) break;
    traitAttempts++;
    const data = await paGet(`/matches/${m.id}/advanced/players`, {ms:5000}).catch(() => null);
    if(addTraitMatch(traitBook,m.id,data)) report.traitMatches++;
    else traitBook.retry[m.id] = now + 6*3600000;
  }
  const writes = msWrites.slice();
  if(statsChanged) writes.push([STATS_KEY(season), statBook]);
  if(traitAttempts) writes.push([TRAITS_KEY(season), traitBook]);
  if(heatAttempts) writes.push([HEAT_KEY(season), heat]);
  if(added || missing.length > batch.length) writes.push([RECORD_KEY(season), book]);
  if(historical){
    const complete = EURO_LEAGUES.every(lg => lists[lg].length) &&
      needStats.every(({m}) => agg.done[m.id]) && Object.keys(agg.done).every(id => book.done[id]);
    if(agg.recordsReady !== complete){ agg.recordsReady = complete; aggChanged = true; }
  }
  if(metaChanged) writes.push([META_KEY(season), meta]);
  if(aggChanged) writes.push([AGG_KEY(season), agg]);
  if(shotsChanged) writes.push([SHOTS_KEY(season), shots]);
  if(nrChanged) writes.push([NORATE_KEY(season), nr]);
  await kvSetMany(writes);
  // 평점 없이 저장된 경기 상세(match.js)는 지워서 다음에 열 때 새로 만들게 한다
  if(recovered.length) await kvCmd(['DEL', ...recovered.map(id => 'match:' + id)]).catch(() => {});
  report.ratings = {missing: Object.keys(nr.ids).length, recovered: recovered.length};
  report.pending = needMeta.filter(m => !meta[m.id]).length + needStats.filter(x => !agg.done[x.m.id]).length;
  report.records = added;
  report.pending += missing.length > batch.length ? missing.length - batch.length : 0;
  report.pending += heatPending.length - heatAttempts;
  report.stats = {done: Object.keys(statBook.done).length, left: statPending.length - statAttempts};
  report.pending += report.stats.left;
  if(recovered.length) report.pending += Object.keys(nr.ids).length;   // 채워지는 중이면 1분 뒤 바로 이어서
  report.calls = used();
  return report;
}

// 라운드 번호 — 크론이 아직 못 채운 경기는 같은 시즌 다른 경기들의 날짜로 가장 가까운 라운드를 붙인다.
export function roundsFor(matches, meta){
  const known = {};
  for(const m of matches){
    const r = Number(((meta || {})[m.id] || {}).r);
    if(r) (known[r] = known[r] || []).push(Date.parse(m.t));
  }
  const med = Object.entries(known).map(([r, ts]) => [Number(r), ts.sort((a, b) => a - b)[Math.floor(ts.length / 2)]]);
  const out = {};
  // 모르는 라운드가 많으면(크론이 막 시작했을 때) 날짜 묶음으로 매긴다: 10경기씩 킥오프 순서
  if(med.length < 3){
    matches.forEach((m, i) => { out[m.id] = Math.floor(i / 10) + 1; });
    return out;
  }
  for(const m of matches){
    const r = Number(((meta || {})[m.id] || {}).r);
    if(r){ out[m.id] = r; continue; }
    const t = Date.parse(m.t);
    out[m.id] = med.reduce((best, x) => Math.abs(x[1] - t) < Math.abs(best[1] - t) ? x : best)[0];
  }
  return out;
}

// 상대 전적 대체 — PitchAPI /h2h는 끝난 경기에만 값을 준다(실측: 예정 경기는 전부 0). 예정 경기는 리그 목록
// (이번·직전 시즌 PL·유럽대항전 — 무료 플랜이 읽는 범위)에서 두 팀 맞대결을 모아 같은 모양으로 만든다.
export async function h2hFromLists(homeId, awayId, beforeIso, {archive = false} = {}){
  const cur = currentSeason(), prev = seasonName(seasonStartYear() - 1);
  const jobs = [];
  for(const season of [cur, prev]) for(const lg of [PA.PL, ...EURO_LEAGUES])
    jobs.push(leagueList(lg, season, {maxAgeMs: season === cur ? 30 * 60 * 1000 : 30 * 86400000}).catch(() => []));
  const before = beforeIso ? Date.parse(beforeIso) : Date.now();
  const seen = new Set(), ms = [];
  for(const list of await Promise.all(jobs)) for(const m of list){
    if(m.st !== 'F' || !Number.isFinite(m.sh) || !Number.isFinite(m.sa) || seen.has(m.id) || !(Date.parse(m.t) < before)) continue;
    if(!((m.h.id === homeId && m.a.id === awayId) || (m.h.id === awayId && m.a.id === homeId))) continue;
    seen.add(m.id); ms.push(m);
  }
  ms.sort((a, b) => Date.parse(b.t) - Date.parse(a.t));
  const recent = ms.map(m => ({
    time_utc: m.t, home: {id: m.h.id, name: m.h.n, image_url: m.h.img},
    away: {id: m.a.id, name: m.a.n, image_url: m.a.img},
    score_home: m.sh, score_away: m.sa, finished: true,
  }));
  // 예정 경기에는 비어 있을 수 있다. 이전 종료 경기 한 건을 기준으로 과거 목록을 보강한다.
  if(archive && ms.length){
    const old = await paGet(`/matches/${ms[0].id}/h2h`, {ms: 3000, ttlMs: 3600000}).catch(() => null);
    const known = new Set(recent.map(m => h2hEventKey(m)));
    for(const m of old?.recent_matches || []){
      if(!m.finished || !Number.isInteger(m.score_home) || !Number.isInteger(m.score_away) ||
        !(Date.parse(m.time_utc) < before) || !isH2HPair(m, homeId, awayId)) continue;
      const key = h2hEventKey(m);
      if(known.has(key)) continue;
      known.add(key);
      recent.push(m);
    }
    recent.sort((a,b) => Date.parse(b.time_utc) - Date.parse(a.time_utc));
  }
  let homeWins = 0, draws = 0, awayWins = 0;
  for(const m of recent){
    const diff = (m.score_home - m.score_away) * (m.home.id === homeId ? 1 : -1);
    if(diff > 0) homeWins++;
    else if(diff < 0) awayWins++;
    else draws++;
  }
  return {home_wins:homeWins, draws, away_wins:awayWins, total_matches:recent.length, recent_matches:recent};
}

function h2hEventKey(m){
  return [new Date(m.time_utc).toISOString().slice(0,10), m.home.id, m.away.id].join(':');
}

function isH2HPair(m, homeId, awayId){
  return (m.home?.id === homeId && m.away?.id === awayId) ||
    (m.home?.id === awayId && m.away?.id === homeId);
}

// ── 득점·도움 순위 실시간 보정 ────────────────────────────────────────────
// 시즌 합계(agg)는 끝나고 SETTLE_MS 지난 경기만 들어간다. 그 사이 경기의 득점·도움을 임시로 더한다.
//  - 진행 중(withLive가 'L'로 바꾼 경기): /live의 이벤트(골·PK골, 도움 선수 포함). liveScore와 같은 주소·같은
//    15초 메모리 캐시라 같은 실행에선 추가 호출이 없다. 자책골·실축 PK는 뺀다.
//  - 끝났지만 아직 합계 전: /players의 goals·assists(크론이 나중에 합산하는 값과 같다). 10분 메모리 캐시.
//    끝난 경기의 /live는 이벤트가 비고 /events엔 도움이 없어서 이걸 쓴다.
// 돌려주는 값: {선수id: {g, as, t, n, img}}. list는 withLive를 거친 PL 목록이어야 한다.
export async function pendingGoals(list, agg, {maxFinished = 6} = {}){
  const now = Date.now(), done = (agg && agg.done) || {};
  const out = {};
  const add = (id, k, t, n, img) => {
    if(!id) return;
    const r = out[id] = out[id] || {g: 0, as: 0, t, n: n || '', img: img || null};
    r[k]++; if(!r.n && n) r.n = n; if(!r.img && img) r.img = img; if(!r.t && t) r.t = t;
  };
  const live = list.filter(m => m.st === 'L');
  const finished = list.filter(m => m.st === 'F' && !done[m.id] && now - Date.parse(m.t) < 12 * 3600 * 1000).slice(-maxFinished);
  await Promise.all([
    ...live.map(async m => {
      const d = await paGet('/matches/' + m.id + '/live', {ms: 5000, ttlMs: 15000}).catch(() => null);
      for(const e of (d && d.events) || []){
        if(!/^(goal|penalty)$/i.test(e.type || '') || /miss|saved/i.test(e.detail || '')) continue;
        const pid = e.player && e.player.player_id;
        if(!pid) continue;
        add(pid, 'g', e.team_id, e.player.name);
        if(e.assist && e.assist.player_id) add(e.assist.player_id, 'as', e.team_id, e.assist.name);
      }
    }),
    ...finished.map(async m => {
      const rows = await paGet('/matches/' + m.id + '/players', {ttlMs: 10 * 60 * 1000}).catch(() => null);
      for(const r of Array.isArray(rows) ? rows : []){
        const p = r.player || {};
        const g = num(STAT(r, 'goals')), as = num(STAT(r, 'assists'));
        for(let i = 0; i < g; i++) add(p.id, 'g', r.team_id, p.name, p.image_url);
        for(let i = 0; i < as; i++) add(p.id, 'as', r.team_id, p.name, p.image_url);
      }
    }),
  ]);
  return out;
}

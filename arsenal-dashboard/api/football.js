import {legacyPlayerArchive, playerBio} from './_player_bio.js';
import {TRAITS_KEY, positionRadar} from './_traits.js';
import {HEAT_KEY, playerHeatmap} from './_heatmaps.js';
import {ARTETA_KEY, artetaStats} from './_arteta.js';
import {RECORD_KEY, careerRows} from './_records.js';
// api/football.js — Vercel Serverless Function
import { applyGlossary } from './_glossary.js';
import { predictXI, isCupMatch } from './_lineup.js';
import { PARAMS, POS_LABEL, scoreProbs, blendRatio, decayedForm,
         homeEdgeFrom, restFactor, injuryFactors, lambdasFrom, predictAiKey } from './_predict.js';
import { PA, PA_COMP, EURO_LEAGUES, liveScore, withLive, pendingGoals, totwFromSummaries, paGet, leagueList, isOurs, seasonStartYear, seasonName, currentSeason,
         META_KEY, AGG_KEY, MS_KEY, SHOTS_KEY, POS4, posGroupOf, arsenalRosterFromAgg, totwOf, roundsFor,
         syncSeason, metaOf, emptyAgg, roleOfSlot as roleFromSlot, kvSetMany } from './_pitch.js';
const FPL_URL = 'https://fantasy.premierleague.com/api/bootstrap-static/';
const ARSENAL_FPL_ID = 1;
const ARSENAL_TEAM_ID = PA.ARSENAL; // PitchAPI 팀 ID (2026-12 Fotmob 9825에서 교체)
const FPL_POS = {1:'GK',2:'DF',3:'MF',4:'FW'};
const LOAN_KEYWORDS = /loan|loaned|joined|transferred|released|left the club/i;

const cache = {};
const TTL = 60 * 60 * 1000;
// 리더보드는 경기 끝나고 스탯 반영을 더 빨리 보여주기 위해 캐시를 짧게 둔다.
// 순위표도 경기 종료 후 순위 반영이 늦지 않게 5분(사용자 지정 — 원래 1시간이라 최대 1시간 늦었다).
const TTL_OVERRIDES = { leaders: 10 * 60 * 1000, standings: 5 * 60 * 1000 };
// CDN 보관 시간(초) 예외 — 기본은 min(서버 TTL, 5분). 순위표는 1분(사용자 지정). CDN이 앞에서
// 막아주므로 방문자가 몰려도 함수 실행은 1분에 한 번 수준이다.
const CDN_SEC_OVERRIDES = { standings: 60 };
const BROWSER_MAX_SEC = 180;
function getTTL(k){ return TTL_OVERRIDES[k] || TTL; }
function getCache(k){const c=cache[k];return(c&&Date.now()-c.ts<getTTL(k))?c.data:null;}
function getStale(k){const c=cache[k];return c?c.data:null;}
function setCache(k,d){cache[k]={data:d,ts:Date.now()};}

const FPL_HEADERS = {
  'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
  'Accept':'application/json',
  'Referer':'https://fantasy.premierleague.com/',
};

// Fotmob이 막혔을 때(x-mas 서명 요구) 리더보드 라운드 패널용 PL 시즌 일정을 FPL 공식 API로 만든다.
// roundResults 분기가 쓰는 것과 같은 경기 모양을 돌려준다. id는 'fpl:<fixtureId>'(Fotmob 경기 id와
// 섞이지 않게 접두). 크레스트는 PL 공식 배지(team.code 기준).
async function roundResultsFromFPL(){
  const [bRes, fRes] = await Promise.all([
    fetch(FPL_URL, {headers: FPL_HEADERS, signal: AbortSignal.timeout(10000)}),
    fetch('https://fantasy.premierleague.com/api/fixtures/', {headers: FPL_HEADERS, signal: AbortSignal.timeout(10000)}),
  ]);
  if(!bRes.ok) throw new Error(`FPL bootstrap: ${bRes.status}`);
  if(!fRes.ok) throw new Error(`FPL fixtures: ${fRes.status}`);
  const boot = JSON.parse(await bRes.text());
  const fixtures = JSON.parse(await fRes.text());
  const teamById = {};
  for(const t of (boot.teams || [])){
    teamById[t.id] = {
      id: t.id,
      name: t.name,
      crest: t.code ? `https://resources.premierleague.com/premierleague/badges/70/t${t.code}.png` : null,
    };
  }
  return (Array.isArray(fixtures) ? fixtures : []).map(fx => {
    const home = teamById[fx.team_h], away = teamById[fx.team_a];
    const started = !!fx.started, finished = !!(fx.finished || fx.finished_provisional);
    return {
      id: 'fpl:' + fx.id,
      utcDate: fx.kickoff_time || null,
      status: finished ? 'FINISHED' : started ? 'IN_PLAY' : 'TIMED',
      round: parseInt(fx.event, 10) || 0,
      homeTeam: home || {id: fx.team_h, name: '', crest: null},
      awayTeam: away || {id: fx.team_a, name: '', crest: null},
      score: {fullTime: {home: fx.team_h_score != null ? fx.team_h_score : null, away: fx.team_a_score != null ? fx.team_a_score : null}},
    };
  })
    .filter(m => m.utcDate && m.round)
    .sort((a,b) => new Date(a.utcDate) - new Date(b.utcDate));
}


// ── 선수 상세(라이브 fetch 결과) 영구 캐시 — Upstash Redis REST API ──
// players.json(스크래퍼 스냅샷)은 안 건드리고, 선수를 열어볼 때마다 받아온
// 라이브 데이터를 여기 같이 저장해둔다 — 다음에 누가 스쿼드탭을 열면(아래
// squad 분기) 이 캐시에 있는 값으로 정적 스냅샷을 덮어써서 "처음 뜨는
// 화면"도 점점 최신에 가까워진다. 환경변수가 없으면(로컬에서 KV 연결 전
// 등) 전부 조용히 건너뛰어 기존 동작 그대로 유지한다.
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
// 선수 상세 저장 형식 버전(player:* / playerSeason:*) — 올리면 저장된 값을 무시하고
// 다시 받아 같은 키에 덮어쓴다. playerSeason은 영구 저장이라 잘못 들어간 값이
// 스스로는 안 고쳐지고, player:*(7일 TTL)도 응답에 필드가 추가되면(예: seasons)
// 옛 스냅샷을 그대로 내보내는 동안 프론트가 그 필드 없이 그려야 해서 같이 건다.
const PLAYER_SEASON_SCHEMA = 7;
const KV_TTL_SEC = 7 * 24 * 60 * 60; // 일주일 지나면 자동 만료 — 안 쓰는 선수 데이터가 무한정 안 쌓이게

async function kvSetPlayer(id, data){
  if(!KV_URL || !KV_TOKEN) return;
  try {
    // 경로에 key/value/옵션을 다 늘어놓는 방식은 EX 같은 옵션과 궁합이
    // 안 좋아서(실측으로 확인), 커맨드 전체를 JSON 배열로 보내는 표준
    // 파이프라인 방식을 쓴다: ["SET", key, value, "EX", seconds]
    await fetch(KV_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      // cachedAt — 이 스냅샷을 받아온 시각. 상세모달을 열 때 KV 값을 먼저
      // 즉시 내려주고(아래 playerDetail 분기), 프론트는 이 시각이 오래됐을
      // 때만 백그라운드로 최신값을 다시 요청한다.
      body: JSON.stringify(['SET', `player:${id}`, JSON.stringify(Object.assign({}, data, {cachedAt: Date.now(), schemaV: PLAYER_SEASON_SCHEMA})), 'EX', String(KV_TTL_SEC)]),
      signal: AbortSignal.timeout(5000),
    });
  } catch(e){ /* 캐시 저장 실패는 무시 — 응답 자체엔 영향 없어야 함 */ }
}

// squad 목록 전체(최대 수십 명)를 한 번에 조회 — 명령 수를 아끼려고 개별
// GET 대신 MGET 하나로 묶는다.
async function kvMGetPlayers(ids){
  if(!KV_URL || !KV_TOKEN || !ids.length) return {};
  try {
    const path = ids.map(id => `player:${id}`).join('/');
    const r = await fetch(`${KV_URL}/mget/${path}`, {
      headers: {Authorization: `Bearer ${KV_TOKEN}`},
      signal: AbortSignal.timeout(5000),
    });
    if(!r.ok) return {};
    const { result } = await r.json();
    const out = {};
    (result||[]).forEach((raw, i) => {
      if(!raw) return;
      try { out[ids[i]] = JSON.parse(raw); } catch(e){ /* 손상된 값은 무시 */ }
    });
    return out;
  } catch(e){ return {}; }
}

// 완료된 과거 시즌(예: 25-26) 스탯은 다시 안 바뀌는 고정값이라, player:{id}와
// 달리 TTL 없이 영구 저장한다 — 한 번 긁어오면 그 다음부턴 Fotmob을 다시
// 안 부르고 KV에서 그대로 돌려준다.
async function kvGetPlayerSeason(id, seasonName){
  if(!KV_URL || !KV_TOKEN) return null;
  try {
    // 시즌명("2025/2026")에 '/'가 들어있어서 REST 경로 방식(/get/{key})으로
    // 쓰면 그 슬래시가 경로 구분자로 잘못 해석돼 키를 못 찾는다(실측
    // 확인 — kvSetPlayerSeason처럼 파이프라인(POST + 커맨드 배열)으로
    // 보내야 키 안의 슬래시가 안전하게 처리된다.
    const r = await fetch(KV_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(['GET', `playerSeason:${id}:${seasonName}`]),
      signal: AbortSignal.timeout(5000),
    });
    if(!r.ok) return null;
    const { result } = await r.json();
    return result ? JSON.parse(result) : null;
  } catch(e){ return null; }
}
// ttlSec을 주면 그만큼 뒤 자동 만료, 안 주면 영구 저장.
// 아스날 선수는 영구(시즌마다 쌓여서 그 자체가 우리 앱의 기록이 된다), 타팀 선수는 5년 —
// 리더보드 선수 순위에서 열어본 타팀 선수도 "최근 5년에 뭘 했나"는 볼 수 있게 두되,
// 무한정 쌓이지는 않게 한다. 키 하나가 130~164KB라 5년 누적이 60MB대(한도 256MB)다.
async function kvSetPlayerSeason(id, seasonName, data, ttlSec){
  if(!KV_URL || !KV_TOKEN) return;
  try {
    const key = `playerSeason:${id}:${seasonName}`;
    const cmd = ttlSec
      ? ['SET', key, JSON.stringify(data), 'EX', String(ttlSec)]
      : ['SET', key, JSON.stringify(data)];
    await fetch(KV_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(5000),
    });
  } catch(e){ /* 캐시 저장 실패는 무시 */ }
}
const PLAYER_SEASON_TTL_OTHER = 5 * 365 * 24 * 60 * 60; // 타팀 선수 5년

const FIRST_TEAM_ID = PA.ARSENAL;
const PL_LEAGUE_ID = PA.PL; // PitchAPI 프리미어리그 id

// 미리 묶어 읽은 값(kvPrefetch) — 승부 예측 하나가 팀 문맥·리그 강도·팀 색·다가오는 경기·결장자를 키마다 GET 해서
// 실행 한 번에 KV 12회였다(실측). 그 요청이 곧 읽을 키를 MGET 한 번으로 받아 두고 kvGetJSON이 먼저 여기를 본다.
// 10초만 유효하고, 같은 키를 쓰면 같이 고친다(없던 값을 원본에서 만들어 저장한 직후 다시 "없음"으로 읽지 않게).
const _kvPre = new Map(), KV_PRE_MS = 10 * 1000;
async function kvPrefetch(keys){
  const now = Date.now();
  const need = [...new Set(keys)].filter(k => { const e = _kvPre.get(k); return !(e && now - e.ts < KV_PRE_MS); });
  if(need.length){
    const vals = await kvMGetJSON(need);
    if(vals.length === need.length) need.forEach((k, i) => _kvPre.set(k, {v: vals[i], ts: now}));
  }
  return keys.map(k => (_kvPre.get(k) || {}).v ?? null);
}
async function kvGetJSON(key){
  if(!KV_URL || !KV_TOKEN) return null;
  const pre = _kvPre.get(key);
  if(pre && Date.now() - pre.ts < KV_PRE_MS) return pre.v;
  try {
    const r = await fetch(KV_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(['GET', key]),
      signal: AbortSignal.timeout(5000),
    });
    if(!r.ok) return null;
    const { result } = await r.json();
    return result ? JSON.parse(result) : null;
  } catch(e){ return null; }
}
// 여러 키를 한 번에(MGET) — 키마다 GET을 따로 보내면 예상 선발 XI 한 번에 KV 요청이 75번이라 Cloudflare 무료
// 플랜의 실행당 외부 요청 50번 한도를 넘었다(실측: 선수 포지션 44번 + 지난 경기 라인업 21번). 실패하면 전부 null.
async function kvMGetJSON(keys){
  if(!keys.length || !KV_URL || !KV_TOKEN) return keys.map(() => null);
  try {
    const r = await fetch(KV_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(['MGET', ...keys]),
      signal: AbortSignal.timeout(5000),
    });
    if(!r.ok) return keys.map(() => null);
    const { result } = await r.json();
    return keys.map((_, i) => { try { return result && result[i] ? JSON.parse(result[i]) : null; } catch(_){ return null; } });
  } catch(e){ return keys.map(() => null); }
}
// JSON이 아닌 값(예: AI 해설 문장)을 그대로 읽는다. kvGetJSON으로 읽으면 한글 문장을
// JSON.parse하다 실패하고, 그 실패를 조용히 null로 삼켜서 해설이 에러도 없이 사라졌다(실측).
async function kvGetRaw(key){
  if(!KV_URL || !KV_TOKEN) return null;
  try {
    const r = await fetch(KV_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(['GET', key]),
      signal: AbortSignal.timeout(5000),
    });
    if(!r.ok) return null;
    const { result } = await r.json();
    return typeof result === 'string' ? result : null;
  } catch(e){ return null; }
}
// ttlSec을 안 주면 만료 없이 영구 저장한다 — 끝난 시즌 결과처럼 두 번 다시
// 안 바뀌는 데이터용.
async function kvSetJSON(key, data, ttlSec){
  if(!KV_URL || !KV_TOKEN) return;
  if(_kvPre.has(key)) _kvPre.set(key, {v: data, ts: Date.now()});
  try {
    const cmd = ttlSec
      ? ['SET', key, JSON.stringify(data), 'EX', String(ttlSec)]
      : ['SET', key, JSON.stringify(data)];
    await fetch(KV_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(5000),
    });
  } catch(e){ /* 캐시 저장 실패는 무시 */ }
}

// fixtures/results 두 엔드포인트가 공유하는 조회 도구 모음
const ARSENAL_ESPN_ID = '359';
const SLUGS = [
  {slug:'eng.1',         name:'Premier League',   short:'PL'},
  {slug:'uefa.champions',name:'Champions League', short:'UCL'},
  {slug:'uefa.europa',   name:'Europa League',    short:'EL'},
  {slug:'eng.league_cup',name:'EFL Cup',          short:'EFL'},
  {slug:'eng.fa',        name:'FA Cup',           short:'FAC'},
  {slug:'eng.charity',   name:'Community Shield', short:'CS'},
  {slug:'club.friendly', name:'Friendly',         short:'FR'},
];
const parseEvent = (e, name, short) => {
  const comp = e.competitions?.[0];
  const home = comp?.competitors?.find(c => c.homeAway === 'home');
  const away = comp?.competitors?.find(c => c.homeAway === 'away');
  const status = comp?.status?.type;
  const finished = status?.completed || false;
  const live = status?.state === 'in';
  const homeScore = (finished||live) ? (parseInt(home?.score?.displayValue ?? home?.score ?? 0)||0) : null;
  const awayScore = (finished||live) ? (parseInt(away?.score?.displayValue ?? away?.score ?? 0)||0) : null;
  const homeId = home?.team?.id;
  const awayId = away?.team?.id;
  return {
    id:          e.id,
    utcDate:     e.date,
    competition: {name, short},
    round:       e.season?.slug||e.seasonType?.name?.toLowerCase()||null,
    neutralSite: !!comp?.neutralSite,
    venue:       comp?.venue?.fullName || null,
    status:      finished ? 'FINISHED' : live ? 'IN_PLAY' : 'SCHEDULED',
    clock:       live ? (() => {
      const raw = comp?.status?.displayClock || '';
      const period = comp?.status?.period || 1;
      const mm = raw.match(/^(\d{1,3}(?:\+\d+)?):/);
      if (mm) {
        const mins = parseInt(mm[1], 10);
        const base = period === 2 ? 45 : period === 3 ? 90 : period === 4 ? 105 : 0;
        return (base + mins) + "'";
      }
      return raw;
    })() : null,
    period:      live ? (comp?.status?.period||null) : null,
    isHT:        live && comp?.status?.type?.description === 'Halftime',
    tbd:         status?.id === '5' || status?.description === 'Postponed' ? 'postponed' : status?.id === '6' || status?.description === 'Canceled' ? 'canceled' : status?.id === '8' ? 'tbd' : null,
    homeTeam: {
      id:    homeId,
      name:  home?.team?.shortDisplayName || home?.team?.displayName || home?.team?.name,
      crest: home?.team?.logo || (homeId ? `https://a.espncdn.com/i/teamlogos/soccer/500/${homeId}.png` : null),
    },
    awayTeam: {
      id:    awayId,
      name:  away?.team?.shortDisplayName || away?.team?.displayName || away?.team?.name,
      crest: away?.team?.logo || (awayId ? `https://a.espncdn.com/i/teamlogos/soccer/500/${awayId}.png` : null),
    },
    score: {fullTime: {home: homeScore, away: awayScore}}
  };
};
const isArsenal = m =>
  m.homeTeam?.id === ARSENAL_ESPN_ID || m.awayTeam?.id === ARSENAL_ESPN_ID ||
  m.homeTeam?.name?.includes('Arsenal') || m.awayTeam?.name?.includes('Arsenal');

// 크론이 쌓는 시즌 키(pa:agg 약 270KB·pa:meta·pa:shots)는 한 화면(프리뷰 묶음 등)이 여러 함수에서 읽는다 — 인스턴스
// 메모리에 1분 두고 같은 키 동시 읽기는 하나로 합친다(실측: 프리뷰 한 번에 같은 합계를 GET 8회). 읽은 값은 고치지 말 것.
const _paKV = new Map();
function paKV(key){
  const hit = _paKV.get(key);
  if(hit && Date.now() - hit.ts < 60 * 1000) return hit.p;
  const p = kvGetJSON(key);
  _paKV.set(key, {p, ts: Date.now()});
  p.then(v => { if(v == null) _paKV.delete(key); }, () => _paKV.delete(key));
  return p;
}

// ── PitchAPI 일정·순위·명단 ────────────────────────────────────────────────
// Fotmob 팀 API 한 번에 들어 있던 일정·순위·스쿼드를 PitchAPI 리그 경기 목록(_pitch.js leagueList)과
// 크론이 쌓은 시즌 합계(pa:agg)에서 만든다. 리그 목록은 메모리 → KV → 원본 순이고 원본이 실패하면
// KV의 마지막 성공값으로 답한다.

async function recordBooks(){
  const seasons = [currentSeason(), seasonName(seasonStartYear()-1)];
  return Promise.all(seasons.map(async season => [season, await paKV(RECORD_KEY(season))]));
}

// 유럽대항전 라운드 표기 → 프론트 getRoundLabel이 읽는 토큰. 숫자는 리그페이즈 경기 차수.
function normalizeCupRound(raw){
  if(raw == null || raw === '') return null;
  const r = String(raw).toLowerCase().trim();
  if(/^\d+$/.test(r)) return 'leaguephase';
  if(r === 'final' || /^final/.test(r)) return 'final';
  if(r === '1/2' || /semi/.test(r)) return 'semifinals';
  if(r === '1/4' || /quarter/.test(r)) return 'quarterfinals';
  if(r === '1/8' || /16/.test(r)) return 'roundof16';
  if(r === '1/16' || /32/.test(r)) return 'roundof32';
  if(/play/.test(r)) return 'playoffround';
  return null;
}

// PL·유럽대항전만 Pitch 라이브 대상. ESPN 컵 일정은 그대로 둔다.
async function refreshLiveFromPitch(matches){
  const now = Date.now();
  await Promise.all(matches.map(async m => {
    const age = now - Date.parse(m.utcDate);
    if(!m.leagueId || !(m.status === 'IN_PLAY' || (m.status === 'SCHEDULED' && age >= 0 && age < 3 * 3600000))) return;
    const r = await liveScore(m.id).catch(() => null);
    if(!r || r.state === 'pre') return;
    Object.assign(m, {status: r.state === 'post' ? 'FINISHED' : 'IN_PLAY',
      clock: r.clock, isHT: r.isHT, period: r.period,
      score: {...m.score, fullTime: {home: r.home, away: r.away}}});
  }));
  return matches;
}

function mapPaFixture(m, league, meta){
  const comp = PA_COMP[league];
  const info = (meta || {})[m.id] || {};
  const played = m.st !== 'N';
  return {
    id:          m.id,
    utcDate:     m.t,
    competition: {name: comp.name, short: comp.short},
    // PL 라운드는 프론트(assignPlRounds)가 매긴다. 유럽대항전은 경기 정보의 round_name.
    round:       league === PA.PL ? null : normalizeCupRound(info.r),
    leagueId:    league,
    neutralSite: false,
    venue:       info.std || null,
    status:      m.st === 'F' ? 'FINISHED' : m.st === 'L' ? 'IN_PLAY' : 'SCHEDULED',
    clock: null, period: null, isHT: false,
    tbd:         null,
    homeTeam: {id: m.h.id, name: m.h.n, crest: m.h.img},
    awayTeam: {id: m.a.id, name: m.a.n, crest: m.a.img},
    score: {fullTime: {home: played ? m.sh : null, away: played ? m.sa : null}, penalties: null},
  };
}

// ── ESPN 컵대회(FA컵·리그컵·커뮤니티 실드·친선) ──────────────────────────
// PitchAPI엔 잉글랜드 컵대회·친선전이 없어서 ESPN 팀 일정으로 채운다(사용자 지정). 지난 경기는 schedule,
// 다가오는 경기는 schedule&fixture=true. 슬러그 4개 × 2 = ESPN 8회(무료·한도 없음), 10분 메모리 캐시.
const ESPN_CUP_SLUGS = [
  {slug: 'eng.league_cup', name: 'EFL Cup',          short: 'EFL'},
  {slug: 'eng.fa',         name: 'FA Cup',           short: 'FAC'},
  {slug: 'eng.charity',    name: 'Community Shield', short: 'CS'},
  {slug: 'club.friendly',  name: 'Friendly',         short: 'FR'},
];
const _cupMem = {};
async function espnCupFixtures(seasonYear){
  const hit = _cupMem[seasonYear];
  if(hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit.data;
  const isPast = seasonYear < seasonStartYear();
  const jobs = [];
  for(const s of ESPN_CUP_SLUGS){
    for(const fixture of (isPast ? [false] : [false, true])){
      jobs.push(fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${s.slug}/teams/359/schedule?season=${seasonYear}${fixture ? '&fixture=true' : ''}`,
        {signal: AbortSignal.timeout(8000)}).then(r => r.ok ? r.json() : {events: []}).catch(() => ({events: [], failed: true}))
        .then(j => ({s, j})));
    }
  }
  const got = await Promise.all(jobs);
  const seen = new Set(), out = [];
  for(const {s, j} of got) for(const e of (j.events || [])){
    const m = parseEvent(e, s.name, s.short);
    if(!isArsenal(m) || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  // ESPN이 전부 실패했으면 캐시하지 않는다(다음 요청이 다시 시도)
  if(!got.every(x => x.j.failed)) _cupMem[seasonYear] = {data: out, ts: Date.now()};
  return out;
}

// ESPN 팀 → PitchAPI 팀 id(이름으로). 컵 경기의 승부 예측·상대 결장자 조회가 PitchAPI id를 쓴다.
const TEAM_ALIAS = {mancity: 'manchestercity', manutd: 'manchesterunited', manunited: 'manchesterunited', spurs: 'tottenhamhotspur',
  tottenham: 'tottenhamhotspur', nottmforest: 'nottinghamforest', newcastle: 'newcastleunited', westham: 'westhamunited',
  brighton: 'brightonhovealbion', wolves: 'wolverhamptonwanderers', bournemouth: 'afcbournemouth', leeds: 'leedsunited',
  ipswich: 'ipswichtown', hull: 'hullcity', coventry: 'coventrycity', villa: 'astonvilla'};
const teamKey = s => { const n = String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, ''); return TEAM_ALIAS[n] || n; };
function paTeamIndex(lists){
  const idx = {};
  for(const list of lists) for(const m of (list || [])) for(const t of [m.h, m.a]) if(t.id) idx[teamKey(t.n)] = t;
  return idx;
}
function attachPaTeams(cups, idx){
  for(const m of cups) for(const side of ['homeTeam', 'awayTeam']){
    const t = m[side];
    const hit = t && (idx[teamKey(t.name)] || Object.entries(idx).find(([k]) => k.length >= 5 && teamKey(t.name).length >= 5 && (k.startsWith(teamKey(t.name)) || teamKey(t.name).startsWith(k)))?.[1]);
    if(hit){ t.espnId = t.id; t.id = hit.id; }
  }
  return cups;
}

// 아스날 한 시즌 일정(모든 대회). fresh면 리그 목록을 20초 안의 것으로(라이브 폴링).
async function arsenalSeasonFixtures(seasonYear, {fresh = false} = {}){
  const season = seasonName(seasonYear);
  const leagues = [PA.PL, ...EURO_LEAGUES];
  const lists = await Promise.all(leagues.map(lg => leagueList(lg, season, {maxAgeMs: fresh ? 20 * 1000 : 10 * 60 * 1000})
    .catch(e => (lg === PA.PL ? Promise.reject(e) : []))));
  const meta = (await paKV(META_KEY(season))) || {};
  const pa = [];
  lists.forEach((list, i) => list.filter(m => isOurs(m)).forEach(m => pa.push(mapPaFixture(m, leagues[i], meta))));
  const cups = attachPaTeams(await espnCupFixtures(seasonYear).catch(() => []), paTeamIndex(lists));
  return pa.concat(cups).filter(m => m.utcDate).sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
}

// ── 순위표 — PL 종료 경기 결과로 직접 계산(PitchAPI엔 순위표가 없다) ──────────
// 진출권·강등권 구간은 ESPN 순위표의 순위별 note를 쓴다(6시간 메모리). 실패하면 PL 기본 구간.
function standingsZoneColor(title){
  if(!title) return null;
  if(/champions/i.test(title)) return '#22C55E';
  if(/europa/i.test(title)) return '#3B82F6';
  if(/conference/i.test(title)) return '#F59E0B';
  if(/relegation/i.test(title)) return '#EF4444';
  return null;
}
let _zones = null;
async function espnZoneByRank(){
  if(_zones && Date.now() - _zones.ts < 6 * 3600 * 1000) return _zones.data;
  try {
    const r = await fetch('https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings', {signal: AbortSignal.timeout(6000)});
    if(!r.ok) throw new Error();
    const j = await r.json();
    const out = {};
    for(const e of (j.children?.[0]?.standings?.entries || [])){
      const rank = (e.stats || []).find(s => s.name === 'rank')?.value;
      if(rank && e.note?.description) out[rank] = e.note.description;
    }
    _zones = {data: out, ts: Date.now()};
    return out;
  } catch(_){
    return {1: 'Champions League', 2: 'Champions League', 3: 'Champions League', 4: 'Champions League',
            5: 'Europa League', 18: 'Relegation', 19: 'Relegation', 20: 'Relegation'};
  }
}
function tableFromMatches(matches){
  const rows = {};
  const touch = t => (rows[t.id] = rows[t.id] || {team: t, played: 0, won: 0, draw: 0, lost: 0, gf: 0, ga: 0, pts: 0,
    home: {played: 0, gf: 0, ga: 0, wins: 0, draws: 0, losses: 0}, away: {played: 0, gf: 0, ga: 0, wins: 0, draws: 0, losses: 0}, form: []});
  for(const m of matches){
    if(!m.h.id || !m.a.id) continue;
    touch(m.h); touch(m.a);
    // 진행 중 경기도 지금 점수로 넣는다(실시간 순위 — Fotmob 순위표가 그렇게 했다). 점수를 모르면 뺀다.
    if(m.st === 'N' || m.sh == null || m.sa == null) continue;
    const H = rows[m.h.id], A = rows[m.a.id];
    const res = m.sh > m.sa ? 1 : m.sh < m.sa ? -1 : 0;
    for(const [R, gf, ga, r, side] of [[H, m.sh, m.sa, res, 'home'], [A, m.sa, m.sh, -res, 'away']]){
      R.played++; R.gf += gf; R.ga += ga;
      R[side].played++; R[side].gf += gf; R[side].ga += ga;
      if(r > 0){ R.won++; R.pts += 3; R[side].wins++; } else if(r < 0){ R.lost++; R[side].losses++; } else { R.draw++; R.pts++; R[side].draws++; }
      R.form.push({at: m.t, r: r > 0 ? 'W' : r < 0 ? 'L' : 'D'});
    }
  }
  return Object.values(rows).sort((a, b) => b.pts - a.pts || (b.gf - b.ga) - (a.gf - a.ga) || b.gf - a.gf || a.team.n.localeCompare(b.team.n));
}
async function computeStandings(){
  const list = await withLive(await leagueList(PA.PL));
  const zones = await espnZoneByRank();
  return tableFromMatches(list).map((r, i) => ({
    position: i + 1,
    team: {id: r.team.id, name: r.team.n, shortName: r.team.n, crest: r.team.img},
    playedGames: r.played, won: r.won, draw: r.draw, lost: r.lost,
    points: r.pts, goalsFor: r.gf, goalsAgainst: r.ga, goalDifference: r.gf - r.ga,
    isArsenal: r.team.id === FIRST_TEAM_ID,
    zoneColor: standingsZoneColor(zones[i + 1]),
    zoneLabel: zones[i + 1] || null,
  }));
}

// 이주의 팀 — 합계에 들어간 그 라운드 PL 경기의 요약을 한 번에 읽는다. 경기가 더해질 때만 다시 읽는다.
const _totwMem = new Map();
async function totwTeam(agg, round){
  const meta = (await paKV(META_KEY(currentSeason()))) || {};
  const ids = Object.keys(agg.mx || {}).filter(id => Number((meta[id] || {}).r) === round).sort();
  if(!ids.length) return null;
  const sig = (agg.rv || 0) + ':' + ids.join(',');   // rv: 평점이 뒤늦게 채워지면 오른다
  const hit = _totwMem.get(round);
  if(hit && hit.sig === sig) return hit.team;
  const list = await kvMGetJSON(ids.map(MS_KEY));
  const team = totwFromSummaries(list);
  if(team && list.every(Boolean)) _totwMem.set(round, {sig, team});
  return team;
}

// ── 1군 명단 — 이번 시즌 경기 라인업(크론 합계)에서 아스날로 든 선수 ─────────
// 나간 선수는 다른 팀 경기에 나오면 마지막 소속이 바뀌어 빠진다. 외국 리그로 이적·임대 간 선수는 PitchAPI에
// 다시 안 잡힐 수 있어서, 마지막 이적시장 마감 전에 마지막으로 명단에 든 선수는 뺀다.
function mapLiveSquadMember(p){
  const pl = p.pl || {}, eu = p.euro || {};
  const sum = k => (pl[k] || 0) + (eu[k] || 0);
  const rn = (pl.rn || 0) + (eu.rn || 0);
  const bio = playerBio(p.id);
  return {
    id: p.id, fotmobId: p.id, paId: p.id,
    squadLevel: 'first', squadLevels: ['first'],
    name: p.n, fullName: p.n,
    nationality: '',
    posGroup: POS4[p.pos] || 'MF',
    position: '', positionLabel: '',
    jersey: p.num ? String(p.num) : '',
    age: bio.age ?? null, height: bio.heightCm ? bio.heightCm + ' cm' : '', preferredFoot: '', contractEnd: null, marketValue: null,
    goals: sum('g'), assists: sum('as'), appearances: sum('app'), starts: sum('st'), minutes: sum('min'),
    yellowCards: sum('yc'), redCards: sum('rc'),
    rating: rn ? Math.round(((pl.rs || 0) + (eu.rs || 0)) / rn * 100) / 100 : null,
    photo: p.img || null,
    stats: {}, traits: null, shotmap: [], heatmap: [], competitions: {}, career: [], season: currentSeason(),
  };
}
async function fetchFirstTeamRosterLive(){
  const agg = await paKV(AGG_KEY(currentSeason()));
  if(!agg) return [];
  const roster = arsenalRosterFromAgg(agg);
  // 이적시장이 닫힌 뒤에도 뛴 선수만(나간 선수 빼기). 합계가 아직 덜 찼으면(크론이 채우는 중)
  // 가장 최근 경기 기준 30일로 넓혀서 명단이 통째로 비지 않게 한다.
  const latest = Math.max(0, ...roster.map(p => Date.parse(p.last) || 0));
  const since = Math.min(predxiWindowClose() - 7 * 86400000, latest - 30 * 86400000);
  return roster
    .filter(p => p.last && Date.parse(p.last) >= since)
    .map(mapLiveSquadMember)
    .sort((a, b) => (Number(a.jersey) || 99) - (Number(b.jersey) || 99));
}
// 같은 배포에 올라간 정적 파일(public/data/players.json 등)의 주소.
// 도메인을 코드에 박아두면 주소를 바꾸거나 옛 주소를 지울 때 스쿼드 데이터가
// 조용히 비므로, 요청이 들어온 호스트를 그대로 쓴다(로컬 vercel dev는 http).
// 호스트 헤더가 없는 경우(Node에서 핸들러 직접 호출 등)만 Vercel이 넣어주는
// 프로덕션 도메인으로 폴백한다. VERCEL_URL(배포별 고유 주소)은 쓰지 않는다 —
// Deployment Protection이 걸려 있으면 401이 난다.
function selfOrigin(req){
  const h = (req && req.headers) || {};
  const host = h['x-forwarded-host'] || h.host || process.env.VERCEL_PROJECT_PRODUCTION_URL || '';
  const proto = /^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? 'http' : 'https';
  return proto + '://' + host;
}

// ── 경기 예측(포아송 + 디슨-콜스) ────────────────────────────────────────
// 계산 자체는 _predict.js에 있다 — scripts/backtest_predict.mjs(검증)와 같은
// 코드를 써야 백테스트로 고른 계수가 운영에서 그대로 재현된다. 여기서는 Fotmob
// 응답을 그 함수들이 먹는 모양으로 만들고 캐싱하는 일만 한다.
//
// 팀 강도에 들어가는 것: 이번 시즌 xG 집계 + 최근 경기 가중 득점 + 지난 시즌
// 기록(사전값). 거기에 일정(휴식일·밀집)과 결장(포지션별)을 곱해 λ를 만든다.
// 유럽대항전은 상대가 다른 리그라 자국 리그 기록을 리그 수준 계수로 환산한 뒤
// 그 대회 자체 기록과 섞는다.
const LEAGUE_STRENGTH_TTL_SEC = 6 * 60 * 60;
const LEAGUE_PRIOR_TTL_SEC = 30 * 24 * 60 * 60;   // 지난 시즌 기록은 안 바뀐다
const TEAM_CONTEXT_TTL_SEC = 3 * 60 * 60;
const TEAM_CTX_SCHEMA = 6;   // 6: PitchAPI 팀 id·대회 목록으로 교체        // 저장 형식(결장자 출처를 FPL/Fotmob squad로 교체) — 옆 캐시는 무시하고 다시 받는다
const LEAGUE_STRENGTH_SCHEMA = 3;   // 3: PitchAPI 리그 id·목록으로 교체

// 유럽대항전에서 자국 리그 기록을 환산할 때 쓰는 리그 수준 계수.
// 감으로 적은 값이 아니라 **실측값**이다 — UCL·유로파·컨퍼런스 리그페이즈의
// 교차리그 경기 511개(2024/25~2025/26)로 "자국 리그에서 이만큼 하는 팀이 다른 리그
// 팀을 만나면 실제로 몇 골 넣나"를 맞추는 배수를 최대우도로 적합했다
// (scripts/fit_league_coef.mjs). 경기 수가 적은 리그는 잘 적합된 리그들의 중앙값
// 쪽으로 당겼다.
//
// 두 가지 주의:
//  - 전체에 같은 수를 곱해도 λ에서 상쇄되므로(공격 ×coef, 상대 수비 ÷coef) 절대값이
//    아니라 **리그 간 비율**만 의미가 있다. EPL이 라리가보다 30% 높다는 게 요점.
//  - 이 값은 리그의 절대 수준만이 아니라 **리그 내 격차**도 같이 담는다. EPL은 상위·
//    하위 차이가 작아 강팀의 '리그 평균 대비 배수'가 실력을 과소평가하고, 격차가 큰
//    리그는 그 반대다. 모형이 필요로 하는 보정이 정확히 이것이라 의도된 성질이다.
const LEAGUE_COEF = {
  [PA.PL]: 0.96,   // PitchAPI PL id — 아래 숫자 id(Fotmob)는 계수 표 원본으로 남긴다
  47:  0.96,  // Premier League   (교차리그 159경기)
  87:  0.78,  // LaLiga           (120경기)
  53:  0.78,  // Ligue 1          (104경기)
  54:  0.77,  // Bundesliga       (108경기)
  55:  0.74,  // Serie A          (117경기)
  61:  0.68,  // Liga Portugal    (75경기)
  196: 0.68,  // Ekstraklasa      (30경기)
  67:  0.66,  // Allsvenskan      (24경기)
  59:  0.66,  // Eliteserien      (34경기)
  71:  0.66,  // Süper Lig        (48경기)
  57:  0.65,  // Eredivisie       (81경기)
  252: 0.65,  // HNL              (15경기)
  212: 0.73,  // Nemzeti Bajnokság I (10경기)
  173: 0.73,  // Prva Liga        (9경기)
  // 아래 둘은 유럽대항전에 안 나와서 실측이 안 된다 — 위 눈금에 맞춘 추정값이다.
  40:  0.68,  // Belgian Pro League (추정)
  48:  0.60,  // Championship       (추정, 컵대회에서만 만난다)
};
// 자국 리그 '평균 대비 배수'를 다른 리그와 견줄 때 log 공간에서 눌러주는 지수.
// 이게 없으면 약한 리그의 절대 강팀이 과대평가된다 — 바이에른의 분데스리가 배수는
// 2배가 넘는데, 그건 상대가 약해서 부풀려진 값이라 유럽 무대에서 그대로 통하지 않는다.
// 실효배수 = 배수^0.55 로 누른다(실측: 교차리그 511경기 포아송 우도가 압축 없음보다
// 17.2 높다 — 통계적으로 뚜렷한 차이다). 같은 리그끼리 붙는 경기엔 적용하지 않는다.
const CROSS_LEAGUE_GAMMA = 0.55;
const LEAGUE_COEF_DEFAULT = 0.65;
const leagueCoef = id => LEAGUE_COEF[id] != null ? LEAGUE_COEF[id] : LEAGUE_COEF_DEFAULT;

function parseScoresStr(str){
  const m = /^(\d+)\s*-\s*(\d+)$/.exec(String(str || '').trim());
  return m ? {gf: Number(m[1]), ga: Number(m[2])} : {gf: 0, ga: 0};
}
// "2026/2027" -> "2025/2026"
function seasonBefore(name){
  const m = /^(\d{4})\/(\d{4})$/.exec(String(name || ''));
  return m ? `${Number(m[1]) - 1}/${Number(m[2]) - 1}` : null;
}
// PitchAPI 리그 목록 → 종료 경기만 간단한 모양으로(decayedForm 입력)
function finishedMatchesOf(list){
  return (list || []).filter(m => m.st === 'F' && m.sh != null && m.sa != null && m.t)
    .map(m => ({utcTime: m.t, homeId: m.h.id, awayId: m.a.id, homeGoals: m.sh, awayGoals: m.sa}));
}

// 지난 시즌 팀별 "리그 평균 대비 배수" — 이번 시즌 사전값. 값이 안 바뀌니 길게 캐싱.
// PitchAPI 지난 시즌 목록(free 플랜은 직전 시즌까지 읽는다)의 득점·실점으로 낸다.
async function fetchLeaguePrior(leagueId, prevSeason){
  if(!prevSeason) return null;
  const key = `leaguePrior:${leagueId}:${prevSeason}`;
  const cached = await kvGetJSON(key);
  if(cached) return cached;
  const list = await leagueList(leagueId, prevSeason, {maxAgeMs: 30 * 86400000}).catch(() => null);
  if(!list) return null;
  const rows = tableFromMatches(list).filter(t => t.played > 0);
  if(!rows.length) return null;
  const teamMatches = rows.reduce((a, t) => a + t.played, 0);
  const avg = rows.reduce((a, t) => a + t.gf, 0) / teamMatches;
  const out = {season: prevSeason, avg, teams: {}};
  rows.forEach(t => { out.teams[t.team.id] = {attack: (t.gf / t.played) / avg, defence: (t.ga / t.played) / avg, played: t.played}; });
  await kvSetJSON(key, out, LEAGUE_PRIOR_TTL_SEC);
  return out;
}

// 리그/대회 경기 목록 한 번으로 팀별 기록·홈/원정·최근 결과를 만들고, xG는 크론 합계(pa:agg의 경기별 팀 xG)에서
// 붙인다(PL만 — 유럽대항전은 득점으로 대신한다). 지난 시즌 사전값은 별도 키로.
async function fetchLeagueStrength(leagueId){
  const key = `leagueStrength:${leagueId}`;
  const cached = await kvGetJSON(key);
  if(cached && cached.schemaV === LEAGUE_STRENGTH_SCHEMA) return cached;

  const season = currentSeason();
  const list = await leagueList(leagueId, season).catch(() => null);
  if(!list) return null;
  const agg = leagueId === PA.PL ? await paKV(AGG_KEY(season)) : null;
  const table = tableFromMatches(list);
  const teams = {};
  table.forEach((r, i) => {
    teams[r.team.id] = {id: r.team.id, name: r.team.n, shortName: r.team.n,
      played: r.played, gf: r.gf, ga: r.ga, wins: r.won, draws: r.draw, losses: r.lost, position: i + 1,
      home: r.home, away: r.away, xg: 0, xgConceded: 0};
  });
  // xG — 합계에 있는 경기는 xG, 아직 없는 경기(크론이 채우는 중·종료 직후)는 득점으로 메운다
  for(const m of list){
    if(m.st !== 'F' || m.sh == null || !teams[m.h.id] || !teams[m.a.id]) continue;
    const x = agg && agg.mx && agg.mx[m.id];
    const hx = x ? x[0] : m.sh, ax = x ? x[1] : m.sa;
    teams[m.h.id].xg += hx; teams[m.h.id].xgConceded += ax;
    teams[m.a.id].xg += ax; teams[m.a.id].xgConceded += hx;
  }
  const list2 = Object.values(teams).filter(t => (t.played || 0) > 0);
  if(!list2.length) return null;
  const sum = f => list2.reduce((a, t) => a + (f(t) || 0), 0);
  const totalTeamMatches = sum(t => t.played);
  const avgGoals = totalTeamMatches ? sum(t => t.gf) / totalTeamMatches : 1.4;
  const homeMatches = sum(t => (t.home || {}).played);
  const awayMatches = sum(t => (t.away || {}).played);
  const homeAvg = homeMatches ? sum(t => (t.home || {}).gf) / homeMatches : avgGoals;
  const awayAvg = awayMatches ? sum(t => (t.away || {}).gf) / awayMatches : avgGoals;
  const he = homeEdgeFrom(homeAvg, awayAvg, avgGoals, totalTeamMatches);
  const decay = decayedForm(finishedMatchesOf(list), Date.now());
  const perMatch = (total, played) => (played > 0 ? total / played : 0);
  list2.forEach(t => {
    t.xgFor = perMatch(t.xg, t.played);
    t.xgAgainst = perMatch(t.xgConceded, t.played);
    const d = decay[t.id];
    t.decayFor = d ? d.gfPerMatch : null;
    t.decayAgainst = d ? d.gaPerMatch : null;
  });
  [...list2].sort((a, b) => b.xgFor - a.xgFor).forEach((t, i) => { t.attackRank = i + 1; });
  [...list2].sort((a, b) => a.xgAgainst - b.xgAgainst).forEach((t, i) => { t.defenceRank = i + 1; });
  const prior = await fetchLeaguePrior(leagueId, seasonBefore(season)).catch(() => null);
  const payload = {
    schemaV: LEAGUE_STRENGTH_SCHEMA,
    leagueId,
    leagueName: (PA_COMP[leagueId] || {}).name || '',
    season,
    teamCount: list2.length,
    avgGoals,
    homeFactor: he.homeFactor, awayFactor: he.awayFactor, homeEdge: he.edge,
    coef: leagueCoef(leagueId),
    prior: prior ? {season: prior.season, teams: prior.teams} : null,
    teams: Object.fromEntries(list2.map(t => [t.id, t])),
    updatedAt: Date.now(),
  };
  await kvSetJSON(key, payload, LEAGUE_STRENGTH_TTL_SEC);
  return payload;
}
// 결장자 명단 — 출처가 둘이고 서로 놓치는 게 다르다(실측 2026-09-25 아스날):
//   FPL     : 살리바·화이트·라이스·하베르츠  (팀버·모스케라 없음)
//   Fotmob  : 살리바·화이트·모스케라·팀버·하베르츠  (라이스 없음)
// 프리미어리그 팀은 FPL을 쓴다 — 출전 확률(75%/50%/25%)까지 주므로 "출전 불확실"을
// 반반으로 뭉개지 않고 그대로 가중치에 넣을 수 있다. FPL에 없는 팀(유럽 클럽 등)은
// Fotmob을 본다.
//
// Fotmob 쪽은 lastLineupStats.unavailable이 아니라 squad를 봐야 한다 — 전자는 이름 그대로
// "직전 경기 시점"이라 그 뒤에 생긴 부상이 안 들어온다(실측: 하베르츠·팀버가 squad에만 있었다).
const FPL_ELEMENT_POS = {1: 0, 2: 1, 3: 2, 4: 3};          // GK/DF/MF/FW → 0~3
const SQUAD_GROUP_POS = {keepers: 0, defenders: 1, midfielders: 2, attackers: 3};
const normName = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const lastName = s => normName(s).split(/\s+/).pop();

// FPL 결장자 — chance_of_playing_next_round를 "빠질 확률"로 뒤집어 가중치로 쓴다.
// 75% 출전 가능 → 0.25만 빠진 것으로 계산. 값이 없으면(상태만 i/s) 통째로 빠진 것.
async function fplTeamOut(teamName, mvByName){
  try{
    const r = await fetch(FPL_URL, {headers: FPL_HEADERS, signal: AbortSignal.timeout(8000)});
    if(!r.ok) return null;
    const d = await r.json();
    const needle = normName(teamName);
    const team = (d.teams || []).find(t =>
      normName(t.name) === needle || normName(t.name).includes(needle) || needle.includes(normName(t.name)) ||
      normName(t.short_name) === needle);
    if(!team) return null;                       // 프리미어리그 팀이 아니다 → 호출부가 Fotmob으로 간다
    return (d.elements || [])
      .filter(p => p.team === team.id)
      .filter(p => p.chance_of_playing_next_round !== null && p.chance_of_playing_next_round < 100)
      .filter(p => !LOAN_KEYWORDS.test(p.news || ''))
      .map(p => {
        const full = `${p.first_name} ${p.second_name}`;
        const chance = p.chance_of_playing_next_round;
        return {
          name: p.web_name || full,
          pos: FPL_ELEMENT_POS[p.element_type] != null ? FPL_ELEMENT_POS[p.element_type] : 2,
          value: mvByName[lastName(p.second_name)] || mvByName[normName(full)] || 0,
          type: p.status === 's' ? 'suspension' : 'injury',
          expectedReturn: p.news || '',
          doubtful: chance != null && chance > 0,
          missWeight: chance == null ? 1 : Math.min(Math.max(1 - chance / 100, 0), 1),
        };
      });
  }catch(_){ return null; }
}

// 팀의 자국 리그·결장자·일정 — PitchAPI 대회 목록(PL·유럽대항전)과 크론 합계에서 모은다.
// 자국 리그는 PL만 안다(다른 나라 리그 팀은 대회 기록만으로 예측한다 — predictMatch의 'comp' 경로).
async function fetchTeamContext(teamId){
  const key = `teamCtx:${teamId}`;
  const cached = await kvGetJSON(key);
  if(cached && cached.schemaV === TEAM_CTX_SCHEMA) return cached;
  const season = currentSeason();
  const leagues = [PA.PL, ...EURO_LEAGUES, PA.UECL];
  const lists = await Promise.all(leagues.map(lg => leagueList(lg, season, {maxAgeMs: 30 * 60 * 1000}).catch(() => [])));
  const mine = [];
  lists.forEach((list, i) => list.forEach(m => { if(m.h.id === teamId || m.a.id === teamId) mine.push({m, lg: leagues[i]}); }));
  if(!mine.length) return null;
  const inPL = lists[0].some(m => m.h.id === teamId || m.a.id === teamId);
  const any = mine[0].m;
  const name = any.h.id === teamId ? any.h.n : any.a.n;
  const playedAt = [], recent = [];
  for(const {m, lg} of mine){
    if(m.st !== 'F' || m.sh == null) continue;
    playedAt.push(Date.parse(m.t));
    const isHome = m.h.id === teamId;
    const gf = isHome ? m.sh : m.sa, ga = isHome ? m.sa : m.sh;
    recent.push({at: m.t, venue: isHome ? '홈' : '원정', opp: (isHome ? m.a.n : m.h.n) || '', comp: (PA_COMP[lg] || {}).name || '',
      gf, ga, res: gf > ga ? '승' : gf === ga ? '무' : '패'});
  }
  playedAt.sort((a, b) => a - b);
  recent.sort((a, b) => new Date(a.at) - new Date(b.at));
  const agg = (await paKV(AGG_KEY(season))) || emptyAgg();
  // 결장 비중의 분모 "직전 경기 선발 11명" — 시장가치를 모르니 값은 0(injuryFactors가 평균의 0.6배로 잡는다)
  const xi = ((agg.teams || {})[teamId] || {}).xi || [];
  const mineLines = Object.entries(agg.pl || {}).filter(([, r]) => r.t === teamId);
  const top = (f, ok = () => true) => {
    const best = mineLines.filter(([, r]) => ok(r)).sort((a, b) => f(b[1]) - f(a[1]))[0];
    return best && f(best[1]) > 0 ? {name: ((agg.players || {})[best[0]] || {}).n || '', value: Math.round(f(best[1]) * 100) / 100} : null;
  };
  const out = inPL && name ? (await fplTeamOut(name, {})) || [] : [];
  const ctx = {
    id: String(teamId), name, schemaV: TEAM_CTX_SCHEMA,
    leagueId: inPL ? PA.PL : null,
    leagueName: inPL ? 'Premier League' : '',
    xiValue: 0,
    starters: xi.map(p => ({pos: p.pos != null ? p.pos : 2, value: 0})),
    out,
    playedAt,
    form: recent.slice(-5),
    topPlayers: {goals: top(r => r.g), assists: top(r => r.as), rating: top(r => r.rn ? r.rs / r.rn : 0, r => r.rn >= 3)},
    updatedAt: Date.now(),
  };
  await kvSetJSON(key, ctx, TEAM_CONTEXT_TTL_SEC);
  return ctx;
}

// 팀 색 — Fotmob만 주던 값이라 PitchAPI로는 없다. 프론트가 기본색으로 그린다.
async function fetchTeamColorsByMode(){ return {}; }
// 킥오프 시각 기준 휴식일·최근 2주 경기 수
function restFor(ctx, kickoffMs){
  if(!ctx || !(ctx.playedAt || []).length || !kickoffMs) return null;
  const before = ctx.playedAt.filter(t => t < kickoffMs);
  if(!before.length) return null;
  const last = before[before.length - 1];
  const win = before.filter(t => kickoffMs - t <= PARAMS.congestionWindowDays * 86400000).length;
  return restFactor((kickoffMs - last) / 86400000, win);
}

// 한 팀의 "절대 기대득점/실점"(= 이 대회 평균 상대를 만났을 때의 값).
// 자국 리그 기록(리그 수준 계수로 환산) + 그 대회 자체 기록을 경기 수로 섞는다.
function teamAbsStrength(teamId, compStrength, domStrength){
  const id = String(teamId);
  const inComp = compStrength && compStrength.teams[id];
  const inDom  = domStrength  && domStrength.teams[id];
  if(!inComp && !inDom) return null;

  const ratioOf = (strength, row, usePrior) => {
    const prior = usePrior && strength.prior ? strength.prior.teams[id] : null;
    const attack = blendRatio({
      curXgRate: row.xgFor, curDecayRate: row.decayFor, curPlayed: row.played,
      prevRatio: prior ? prior.attack : null, leagueAvg: strength.avgGoals, usePrior,
    });
    const defence = blendRatio({
      curXgRate: row.xgAgainst, curDecayRate: row.decayAgainst, curPlayed: row.played,
      prevRatio: prior ? prior.defence : null, leagueAvg: strength.avgGoals, isDefence: true, usePrior,
    });
    return {attack, defence};
  };

  // 자국 리그: 사전값(지난 시즌) 사용 → 절대값으로 환산(리그 평균 × 리그 수준 계수).
  // 다른 리그 팀과 붙는 경기에서만 배수를 압축한다(CROSS_LEAGUE_GAMMA 주석 참고) —
  // 같은 리그 경기는 애초에 같은 상대 풀에서 잰 값이라 누를 이유가 없다.
  let domAbs = null;
  if(inDom){
    const r = ratioOf(domStrength, inDom, true);
    const coef = domStrength.coef;
    const cross = !!(compStrength && compStrength.leagueId !== domStrength.leagueId);
    const squash = x => cross ? Math.pow(Math.max(x, 0.05), CROSS_LEAGUE_GAMMA) : x;
    domAbs = {att: squash(r.attack) * domStrength.avgGoals * coef,
              def: squash(r.defence) * domStrength.avgGoals / coef,
              played: inDom.played};
  }
  // 대회 자체: 지난 시즌 사전값이 의미 없어서(조 편성이 매년 다름) 평균 쪽으로만 보정
  let compAbs = null;
  if(inComp){
    const r = ratioOf(compStrength, inComp, false);
    compAbs = {att: r.attack * compStrength.avgGoals, def: r.defence * compStrength.avgGoals, played: inComp.played};
  }

  let att, def, played, source;
  if(compAbs && domAbs){
    const sameLeague = compStrength.leagueId === domStrength.leagueId;
    if(sameLeague){ att = domAbs.att; def = domAbs.def; played = domAbs.played; source = 'league'; }
    else {
      const w = compAbs.played / (compAbs.played + PARAMS.compBlendK);
      att = w * compAbs.att + (1 - w) * domAbs.att;
      def = w * compAbs.def + (1 - w) * domAbs.def;
      played = compAbs.played + domAbs.played;
      source = 'blend';
    }
  } else if(compAbs){ att = compAbs.att; def = compAbs.def; played = compAbs.played; source = 'comp'; }
  else { att = domAbs.att; def = domAbs.def; played = domAbs.played; source = 'domestic'; }

  // 화면·서술에 쓰는 수치와 순위는 표본이 큰 자국 리그 쪽으로 통일한다 —
  // 대회 기록(UCL 1경기)에서 뽑으면 "경기당 기대득점 4.05" 같은 값이 나온다.
  const info = inDom || inComp;
  return {att, def, played, source,
          name: info.name, shortName: info.shortName, position: info.position,
          xgFor: info.xgFor, xgAgainst: info.xgAgainst,
          attackRank: info.attackRank, defenceRank: info.defenceRank,
          hasPrior: !!(inDom && domStrength.prior && domStrength.prior.teams[id]),
          record: null, leagueName: (inDom ? domStrength : compStrength).leagueName};
}

function predictMatch(opts){
  const {compStrength, homeId, awayId, homeDom, awayDom, homeCtx, awayCtx, kickoffMs} = opts;
  const base = compStrength || homeDom || awayDom;
  if(!base) return {available: false, reason: '리그 데이터 없음'};

  const H = teamAbsStrength(homeId, compStrength, homeDom);
  const A = teamAbsStrength(awayId, compStrength, awayDom);
  if(!H || !A) return {available: false, reason: '순위표에 없는 팀'};

  // 홈/원정 성적은 국내 리그 표에서 가져온다(대회 표는 경기 수가 너무 적다).
  const homeRow = (homeDom && homeDom.teams[String(homeId)]) || (compStrength && compStrength.teams[String(homeId)]);
  const awayRow = (awayDom && awayDom.teams[String(awayId)]) || (compStrength && compStrength.teams[String(awayId)]);
  H.record = homeRow && homeRow.home ? homeRow.home : null;
  A.record = awayRow && awayRow.away ? awayRow.away : null;

  const avg = base.avgGoals;
  const injH = injuryFactors(homeCtx), injA = injuryFactors(awayCtx);
  const restH = restFor(homeCtx, kickoffMs), restA = restFor(awayCtx, kickoffMs);
  const lam = lambdasFrom({
    leagueAvg: avg,
    homeAttack: H.att / avg, homeDefence: H.def / avg,
    awayAttack: A.att / avg, awayDefence: A.def / avg,
    homeFactor: base.homeFactor, awayFactor: base.awayFactor,
    homeRest: restH, awayRest: restA, homeInj: injH, awayInj: injA,
  });
  const r = scoreProbs(lam.home, lam.away);

  const ctxOf = id => String(id) === String(homeId) ? homeCtx : awayCtx;
  const side = (T, dom, inj, rest, id) => ({
    form: (ctxOf(id) || {}).form || [],
    topPlayers: (ctxOf(id) || {}).topPlayers || null,
    id: String(id),
    name: T.name, shortName: T.shortName, position: T.position,
    xgFor: T.xgFor, xgAgainst: T.xgAgainst,
    attackRank: T.attackRank, defenceRank: T.defenceRank,
    leagueName: (dom && dom.leagueName) || T.leagueName || '',
    record: T.record, played: T.played, source: T.source, hasPrior: T.hasPrior,
    injury: {attackFactor: inj.attackFactor, concedeFactor: inj.concedeFactor,
             lines: inj.lines, attackImpact: inj.attackImpact, concedeImpact: inj.concedeImpact, out: inj.out},
    rest: rest ? {days: Math.round(rest.daysRest * 10) / 10, matches14: rest.matches, penalty: rest.penalty} : null,
  });

  return {
    available: true,
    competition: {leagueId: base.leagueId, name: base.leagueName, avgGoals: avg,
                  homeFactor: base.homeFactor, awayFactor: base.awayFactor,
                  homeEdge: base.homeEdge, teamCount: base.teamCount},
    crossLeague: !!(homeDom && awayDom && homeDom.leagueId !== awayDom.leagueId),
    home: side(H, homeDom, injH, restH, homeId),
    away: side(A, awayDom, injA, restA, awayId),
    expected: {home: lam.home, away: lam.away},
    probs: r.probs,
    scorelines: r.scorelines.slice(0, 5),
    over25: r.over25, under25: r.under25, overLines: r.overLines, btts: r.btts, bttsNo: r.bttsNo,
    sample: {played: Math.min(H.played, A.played), priorK: PARAMS.priorK,
             prior: !!(H.hasPrior && A.hasPrior)},
  };
}

// 계산된 숫자만으로 한국어 분석문을 조립한다(LLM 없음, 비용 0, 같은 입력이면
// 항상 같은 문장). 숫자 자체가 근거라, 여기서 새로운 사실을 지어내지 않는다.
function predictNarrative(p){
  if(!p.available) return [];
  const pct = v => Math.round(v * 100);
  const two = v => v.toFixed(2);
  const rec = r => r ? `${r.wins}승 ${r.draws}무 ${r.losses}패` : '';
  const out = [];
  const hn = p.home.shortName, an = p.away.shortName;
  // 다른 리그 팀끼리 붙는 경기(유럽대항전)는 "리그 n위"가 서로 다른 리그 기준이라
  // 어느 리그인지 같이 적어야 오해가 없다.
  const at = t => p.crossLeague && t.leagueName ? `${t.leagueName} ` : '리그 ';

  // 팀 이름이 영문이라 "Arsenal은(는)" 같은 조사를 붙이면 어색해서 콜론으로 뗀다.
  out.push(`${hn}: 경기당 기대득점 ${two(p.home.xgFor)}(${at(p.home)}${p.home.attackRank}위), 기대실점 ${two(p.home.xgAgainst)}(${at(p.home)}${p.home.defenceRank}위).`);
  out.push(`${an}: 경기당 기대득점 ${two(p.away.xgFor)}(${at(p.away)}${p.away.attackRank}위), 기대실점 ${two(p.away.xgAgainst)}(${at(p.away)}${p.away.defenceRank}위).`);

  if(p.home.record && p.home.record.played) out.push(`${hn} 홈 성적 ${rec(p.home.record)} — ${p.home.record.played}경기 ${p.home.record.gf}득점 ${p.home.record.ga}실점.`);
  if(p.away.record && p.away.record.played) out.push(`${an} 원정 성적 ${rec(p.away.record)} — ${p.away.record.played}경기 ${p.away.record.gf}득점 ${p.away.record.ga}실점.`);

  // 결장 — 득점/실점 중 하나라도 3% 넘게 움직일 때만 언급한다.
  const injLine = (t, n) => {
    const inj = t.injury; if(!inj) return;
    const dAtk = Math.round((1 - inj.attackFactor) * 100);
    const dDef = Math.round((inj.concedeFactor - 1) * 100);
    if(dAtk < 3 && dDef < 3) return;
    const names = inj.out.map(o => o.name + (o.posLabel ? '(' + o.posLabel + (o.doubtful ? ', 불투명' : '') + ')' : '')).join(', ');
    const hit = inj.lines.map((sh, p2) => ({label: POS_LABEL[p2], sh})).filter(x => x.sh >= 0.2)
      .map(x => `${x.label} ${pct(x.sh)}%`).join(' · ');
    out.push(`${n} 결장 — ${names}.${hit ? ' 선발 기준 ' + hit + ' 이탈로' : ''} 기대득점 −${dAtk}%, 기대실점 +${dDef}% 반영했습니다.`);
  };
  injLine(p.home, hn);
  injLine(p.away, an);

  // 일정 — 휴식이 짧거나 2주에 경기가 몰린 쪽만 짚는다.
  const restLine = (t, n) => {
    if(!t.rest || t.rest.penalty < 0.015) return;
    const bits = [];
    if(t.rest.days != null && t.rest.days < PARAMS.restRef) bits.push(`직전 경기 후 ${t.rest.days}일 휴식`);
    if(t.rest.matches14 > PARAMS.congestionRef) bits.push(`최근 2주 ${t.rest.matches14}경기`);
    if(!bits.length) return;
    out.push(`${n} 일정 — ${bits.join(', ')}. 기대득점 −${pct(t.rest.penalty)}% 반영했습니다.`);
  };
  restLine(p.home, hn);
  restLine(p.away, an);

  const homeEdge = Math.round((p.competition.homeFactor / p.competition.awayFactor - 1) * 100);
  if(homeEdge >= 5) out.push(`올 시즌 ${p.competition.name || '이 대회'} 홈팀은 원정팀보다 경기당 ${homeEdge}% 더 득점하고 있습니다.`);

  // 결론 — 확률 차이를 말로 옮기기만 한다(기대 스코어·오버·BTTS는 화면에 따로 있다).
  const diff = p.probs.home - p.probs.away;
  const favName = diff >= 0 ? hn : an;
  const favP = pct(Math.max(p.probs.home, p.probs.away));
  const underP = pct(Math.min(p.probs.home, p.probs.away));
  const gap = Math.abs(diff);
  if(gap >= 0.25)      out.push(`종합하면 ${favName} 우세가 뚜렷합니다(승리 ${favP}% 대 ${underP}%).`);
  else if(gap >= 0.12) out.push(`종합하면 우세는 ${favName} 쪽이지만(${favP}%) 뒤집힐 여지도 남아 있습니다.`);
  else                 out.push(`두 팀 전력이 팽팽해 무승부 확률(${pct(p.probs.draw)}%)이 승패 못지않게 높습니다.`);

  const foe = diff >= 0 ? p.away : p.home;
  const foeName = diff >= 0 ? an : hn;
  if(foe.attackRank <= 8)       out.push(`다만 ${foeName}의 기대득점이 ${at(foe)}${foe.attackRank}위라, 무실점으로 끝나긴 어려운 상대입니다.`);
  else if(foe.defenceRank <= 8) out.push(`다만 ${foeName}의 기대실점이 ${at(foe)}${foe.defenceRank}위로 탄탄해, 다득점은 쉽지 않아 보입니다.`);

  if(p.crossLeague){
    out.push(`두 팀이 다른 리그라 자국 리그 기록을 리그 수준 보정을 거쳐 비교했고, ${p.competition.name || '대회'} 자체 기록도 경기 수만큼 반영했습니다.`);
  }
  return out;
}

// ── 예상 선발 XI (예정 경기 전용) ──────────────────────────────────────────
// 이번 시즌 경기 기록으로 선수별 선발률·실제로 선 자리를 집계하고, 가장 많이 쓴 포메이션의
// 가장 최근 경기 좌표를 틀로 11자리를 한 번에 최적 배정한다. 계산 규칙과 그렇게 짠 이유는
// _lineup.js 머리말에 있다. 좌표는 Fotmob이 선발 명단에 같이 주는 horizontalLayout(x,y
// 모두 0~1)을 그대로 쓴다 — 포메이션 문자열을 좌표로 바꾸는 표를 들고 있을 필요가 없고,
// 같은 "4-3-3"이라도 팀마다 다르게 세우는 배치까지 Fotmob이 준 그대로 나온다.
// Fotmob의 usualPlayingPositionId를 앱 공용 포지션 문자열로 바꾼다. api/match.js에
// 같은 이름·같은 값의 표가 있다 — 서버가 숫자를 정규화해서 내보내는 게 이 앱의 규칙이라,
// 프론트는 어느 엔드포인트에서 오든 'GK'/'DF'/'MF'/'FW' 하나만 보면 된다.
const FM_POS_BY_ID = {0: 'GK', 1: 'DF', 2: 'MF', 3: 'FW'};
const PREDXI_TTL_SEC = 2 * 60 * 60;   // 아래 UNAVAIL_TTL_SEC과 같은 값으로 유지할 것 —
                                      // 한쪽만 먼저 만료되면 예상 XI와 부상자 명단이 다시 어긋난다
// 캐시 키에 버전을 박아두는 건 predxiFix/predxiRec/predxiPos 쪽이다 — 저장하는 모양이
// 바뀌면 v2로 올릴 것(특히 predxiRec는 TTL이 없어 안 올리면 옛 모양이 영원히 남는다).

// 경기 id로 그 경기를 찾는다 — 이번 시즌 PL·유럽대항전 목록(메모리/KV 캐시)에서. ESPN 컵 경기(숫자 id)는 없다.
async function findPaMatch(matchId){
  if(!/^m_/.test(String(matchId))) return null;
  for(const lg of [PA.PL, ...EURO_LEAGUES, PA.UECL]){
    const list = await leagueList(lg, currentSeason(), {maxAgeMs: 30 * 60 * 1000}).catch(() => []);
    const m = list.find(x => x.id === matchId);
    if(m) return {m, lg};
  }
  return null;
}

// 한 경기의 결장자. Fotmob 경기 상세의 결장자 목록(부상·정지)은 PitchAPI엔 없어서, 경기별 결장은 수동 입력
// (MANUAL_ABSENCES)만 남는다 — 부상은 FPL이 채운다. 대신 PitchAPI가 킥오프 전에 발표 라인업을 주면(confirmed)
// 그걸 예상 선발 자리에 그대로 쓴다. 예상 선발 XI·부상자 카드·승부 예측 세 곳이 이 캐시 하나를 같이 본다.
const UNAVAIL_TTL_SEC = 2 * 60 * 60;

// 수동 출장정지(사용자 지정) — 경기별로 직접 넣는다. 정지 경기 수를 코드로 추측하지 않으려고 자동 판정(직전
// 경기 퇴장 → 정지)은 뺐다. {PitchAPI 경기 id: [{team: PitchAPI 팀 id, id: 선수 id, name}]}.
// type: 'suspension'(출장 정지, 기본값) · 'absent'(그 밖의 결장 — 가족 사유 등, 화면엔 "결장"). note는 화면 설명.
// 2026-12 PitchAPI로 옮기며 id를 바꿨다(옛 Fotmob 키 6106238 = m_2Q8JBE). 경기가 끝나면 지워도 된다.
const MANUAL_ABSENCES = {
  'm_2Q8JBE': [
    // 챔스 바이에른–아스날(2026-10-21): 올리세, 직전 챔스 바이킹전 경고 2회 퇴장
    {team: 't_1cpjqO', id: 'p_2HDCEW', name: 'Michael Olise'},
    // 같은 경기: 키미히, 가족 별세로 명단 제외(바이에른 공식 발표 당일)
    {team: 't_1cpjqO', id: 'p_2OnWUq', name: 'Joshua Kimmich', type: 'absent', note: '개인 사유'},
  ],
};
const UNAVAIL_KEY = id => `unavail:v7:${id}`;   // v7: PitchAPI 경기 id·발표 라인업(옛 v6 Fotmob 키는 그대로 둔다)

const _unavailMem = {};
let _aiWantAt = 0;   // predict가 AI 해설 요청 표시(predAI:want)를 마지막으로 쓴 시각
async function fetchMatchUnavailable(matchId){
  const m = _unavailMem[matchId];
  if(m && Date.now() - m.ts < 60 * 1000) return m.data;
  const data = await fetchMatchUnavailableKV(matchId);
  _unavailMem[matchId] = {data, ts: Date.now()};
  return data;
}
async function fetchMatchUnavailableKV(matchId){
  const key = UNAVAIL_KEY(matchId);
  const hit = await kvGetJSON(key);
  if(hit) return hit;
  const found = await findPaMatch(matchId);
  const pick = t => ({id: (t && t.id) || '', name: (t && t.n) || '', out: []});
  const out = found ? {home: pick(found.m.h), away: pick(found.m.a)} : {home: pick(null), away: pick(null)};
  // 발표 라인업 — 킥오프 90분 전부터만 물어본다(그 전엔 없다). 홈은 x·y 그대로(가로 피치 좌표).
  const ko = found ? Date.parse(found.m.t) : NaN;
  let ttl = UNAVAIL_TTL_SEC;
  if(found && found.m.st === 'N' && ko - Date.now() < 90 * 60 * 1000 && ko - Date.now() > -3 * 3600 * 1000){
    ttl = 5 * 60;   // 발표 직전·직후엔 자주 다시 본다
    try {
      const lu = await paGet(`/matches/${matchId}/lineups`, {ms: 6000});
      const xi = t => ((t && t.starters) || []).filter(p => p.pitch_x || p.pitch_y).map(p => ({
        id: p.player_id, name: p.name || '', num: p.shirt_number ?? null,
        usual: posGroupOf(p.position_id), layout: {x: p.pitch_x, y: p.pitch_y}}));
      if(lu && lu.home && lu.away && lu.home.confirmed && lu.away.confirmed){
        out.home.lineup = {formation: lu.home.formation || null, xi: xi(lu.home)};
        out.away.lineup = {formation: lu.away.formation || null, xi: xi(lu.away)};
        ttl = UNAVAIL_TTL_SEC;
      }
    } catch(_){}
  }
  for(const m of MANUAL_ABSENCES[String(matchId)] || []){
    const t = [out.home, out.away].find(x => x.id === m.team);
    if(t && !t.out.some(o => o.id === m.id)) t.out.push({id: m.id, name: m.name, type: m.type || 'suspension', expectedReturn: m.note || '', upd: ''});
  }
  await kvSetJSON(key, out, ttl);
  return out;
}

// 한 경기에만 먼저 올라온 부상을 다른 화면에도 — Fotmob 시절 경기별 결장자의 갱신 시각(upd)으로 하던 일이다.
// PitchAPI엔 경기별 부상 목록이 없어 수동 입력뿐이고, 수동 입력은 경기마다 따로라 옮기지 않는다(출장정지는
// 대회마다 다르다). 호출부 모양을 지키려고 빈 목록을 돌려준다.
async function freshInjuriesFor(){ return []; }
async function fetchMatchUnavailableMerged(matchId){
  return fetchMatchUnavailable(matchId);
}
// 팀 이름으로 어느 쪽인지 고른다 — 프론트가 홈/원정을 따로 안 넘겨도 되게.
function unavailSideFor(unavail, teamName, teamId){
  if(!unavail) return null;
  // 팀 id가 있으면 그걸로 — 이름은 소스마다 달라서(일정 "Nottm Forest" ↔ 경기 상세 "Nottingham Forest") 못 찾는 팀이 있었다
  if(teamId) for(const side of ['home', 'away']) if(unavail[side] && String(unavail[side].id) === String(teamId)) return unavail[side];
  const n = normName(teamName || '');
  if(!n) return null;
  for(const side of ['home', 'away']){
    const t = unavail[side];
    if(!t) continue;
    const tn = normName(t.name || '');
    if(tn === n || tn.includes(n) || n.includes(tn)) return t;
  }
  return null;
}
const lastNameKey = s => String(s || '').trim().split(' ').pop().toLowerCase();
const normNm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
// 두 소스의 선수를 같은 사람으로 볼지 판정한다. id 체계가 서로 달라 이름으로만 맞출 수 있다.
// candNames에는 그 선수를 부를 수 있는 이름을 다 넣는다(FPL은 표시 이름과 전체 이름이 다르다).
function isSamePerson(candNames, uName){
  const u = normNm(uName);
  if(!u) return false;
  const uLast = lastNameKey(u);
  for(const c of candNames){
    const n = normNm(c);
    if(!n) continue;
    if(n === u) return true;
    if(uLast && lastNameKey(n) === uLast) return true;
    // 성을 둘 이상 쓰는 선수는 소스마다 다르게 적힌다 — FPL은 "Mateo Joseph"(표시) /
    // "Mateo Joseph Fernández-Regatillo"(전체)인데 Fotmob은 "Mateo Joseph"이라, 성 비교가
    // 빗나가 같은 선수가 목록에 두 번 실렸다(실측). 짧은 쪽이 긴 쪽의 앞부분이면 같게 본다.
    // 두 단어 이상일 때만 적용한다 — "Gabriel" 한 단어로는 마갈량이스·제주스·마르티넬리를
    // 구분할 수 없어서 엉뚱한 선수에게 붙는다.
    const short = n.length <= u.length ? n : u;
    const long  = n.length <= u.length ? u : n;
    if(short.split(' ').length >= 2 && long.startsWith(short + ' ')) return true;
  }
  return false;
}
// 부상자 목록(FPL 또는 Fotmob squad)에 경기 기준 결장자를 얹는다.
// 규칙은 "명단은 합집합, 상태 판정은 경기 기준 우선" — 이미 있는 선수는 정지일 때만
// 상태를 덮어쓰고(부상은 FPL의 출전 확률·의심 판정이 더 자세해서 그대로 둔다),
// 목록에 없던 선수는 새로 넣는다. 이래야 지금 보이던 부상자가 사라지지 않는다
// (실측: 아스날 기준 squad 7명 / 경기 기준 6명 — 콘사가 경기 쪽에만 빠져 있다).
function mergeMatchUnavailable(list, outArr){
  const merged = (list || []).slice();
  for(const u of (outArr || [])){
    const i = merged.findIndex(p => isSamePerson([p.fullName, p.name], u.name));
    if(i >= 0){
      if(u.type === 'suspension') merged[i] = Object.assign({}, merged[i], {status: 's', chance: null});
      else if(u.type === 'absent') merged[i] = Object.assign({}, merged[i], {status: 'u', chance: null, news: u.expectedReturn || merged[i].news});
      continue;
    }
    merged.push({
      id: 'fm' + u.id,
      name: u.name,
      fullName: u.name,
      position: '',
      photo: null,
      status: u.type === 'suspension' ? 's' : u.type === 'absent' ? 'u' : (/doubt/i.test(u.expectedReturn) ? 'd' : 'i'),
      news: u.expectedReturn || '',
      chance: null,
    });
  }
  return merged;
}
// 부상자 목록 두 개를 합집합한다. 같은 선수면 primary(FPL) 쪽 판정을 남긴다 —
// FPL만 출전 확률 %와 부상 부위를 주고, 다음 라운드 기준으로 갱신되기 때문이다
// (실측 충돌: 하베르츠 — FPL "75% 출전 가능" vs Fotmob "10월 말 복귀". 사용자 지정으로
// FPL의 '출전 의심'을 쓴다). extra에만 있는 선수는 그대로 덧붙인다.
function mergeInjuryLists(primary, extra){
  const merged = (primary || []).slice();
  let added = 0;
  for(const e of (extra || [])){
    if(merged.some(p => isSamePerson([p.fullName, p.name], e.fullName || e.name))) continue;
    merged.push(e);
    added++;
  }
  return {list: merged, added};
}
// 승부 예측용 — 팀 문맥(fetchTeamContext)의 결장자 목록에 같은 규칙으로 얹는다.
// ctx 자체는 팀 단위로 KV 캐시되므로(경기와 무관) 원본은 건드리지 않고 사본을 만든다.
function ctxWithMatchUnavailable(ctx, outArr){
  if(!ctx || !(outArr || []).length) return ctx;
  const list = (ctx.out || []).slice();
  for(const u of outArr){
    const i = list.findIndex(p => isSamePerson([p.name], u.name));
    if(i >= 0){
      if(u.type === 'suspension' || u.type === 'absent') list[i] = Object.assign({}, list[i], {type: u.type, doubtful: false, missWeight: 1});
      continue;
    }
    // 포지션을 안 줘서 미드필더(2)로 둔다 — injuryFactors가 모르는 포지션에 쓰는 기본값과 같다.
    // 시장가치도 없어서 r=0.6(평균 대비 보수적 추정)으로 계산된다.
    list.push({
      name: u.name, pos: 2, value: 0, type: u.type || 'injury',
      expectedReturn: u.expectedReturn || '',
      doubtful: /doubt/i.test(u.expectedReturn),
      missWeight: /doubt/i.test(u.expectedReturn) ? 0.5 : 1,
    });
  }
  return Object.assign({}, ctx, {out: list});
}

// ── 예상 XI 재료 수집 ────────────────────────────────────────────────────
// 계산은 _lineup.js(백테스트와 공용)가 하고, 여기는 PitchAPI에서 재료만 모은다.
//  - 팀 일정 — 이번 시즌 PL·유럽대항전 목록(메모리/KV 캐시)
//  - 경기별 라인업 기록 — 끝난 경기는 안 바뀌므로 영구(predxiRec, PitchAPI 경기 id). 크론 요약(pa:ms)에 있으면
//    원본을 안 부르고, 없으면 /lineups 한 번. 한 요청에 원본은 팀당 PREDXI_FETCH_CAP번까지(실행당 30회 기준).
//  - 겸업 포지션 — Fotmob 선수 프로필 대신, 이번 시즌 실제로 선 슬롯(포메이션 자리 코드)들의 역할 분포.
const PREDXI_MIN_MATCHES = 3;
export const PREDXI_MAX_MATCHES = 20;
const PREDXI_FETCH_CAP = 6;

function predxiSeasonStart(now = new Date()){
  const y = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return Date.UTC(y, 6, 1);
}
// 마지막 이적시장 마감 — 여름 9월 1일, 겨울 2월 2일 무렵(나라마다 하루이틀 차이는 하루 여유로 덮는다).
function predxiWindowClose(now = new Date()){
  const y = now.getUTCFullYear(), t = now.getTime();
  const summer = Date.UTC(y, 8, 2), winter = Date.UTC(y, 1, 3);
  return t >= summer ? summer : t >= winter ? winter : Date.UTC(y - 1, 8, 2);
}

async function predxiFixtures(teamId){
  const season = currentSeason();
  const leagues = [PA.PL, ...EURO_LEAGUES, PA.UECL];
  const lists = await Promise.all(leagues.map(lg => leagueList(lg, season, {maxAgeMs: 30 * 60 * 1000}).catch(() => [])));
  const all = [];
  lists.forEach((list, i) => list.forEach(m => { if(m.h.id === teamId || m.a.id === teamId)
    all.push({id: m.id, at: m.t, leagueId: leagues[i], tournament: PA_COMP[leagues[i]].name, finished: m.st === 'F'}); }));
  all.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let done = all.filter(f => f.finished);
  if(done.length < PREDXI_MIN_MATCHES){
    // 시즌 초 — 지난 시즌 PL 끝 경기로 채운다
    const prev = await leagueList(PA.PL, seasonBefore(season), {maxAgeMs: 30 * 86400000}).catch(() => []);
    const old = prev.filter(m => m.st === 'F' && (m.h.id === teamId || m.a.id === teamId))
      .map(m => ({id: m.id, at: m.t, leagueId: PA.PL, tournament: 'Premier League', finished: true}));
    done = old.concat(done).slice(-PREDXI_MIN_MATCHES);
  }
  const agg = (await paKV(AGG_KEY(season))) || emptyAgg();
  const squad = Object.entries(agg.players || {}).filter(([, p]) => p.t === teamId).map(([id]) => id);
  return {done: done.slice(-PREDXI_MAX_MATCHES), upcoming: all.filter(f => !f.finished), squad};
}

// 한 경기에서 한 팀의 선발(좌표 포함)·벤치. 끝난 경기라 영구 캐시.
const predxiRecKey = (fx, teamId) => `predxiRec:v1:${fx.id}:${teamId}`;
function recFromLineup(fx, side){
  const mp = p => ({id: p.player_id, name: p.name || '', num: p.shirt_number ?? null, usual: posGroupOf(p.position_id), slot: p.position_id});
  const starters = ((side && side.starters) || []).filter(p => p.pitch_x || p.pitch_y)
    .map(p => ({...mp(p), layout: {x: p.pitch_x, y: p.pitch_y}}));
  if(starters.length < 10) return null;
  return {id: fx.id, at: fx.at, leagueId: fx.leagueId, tournament: fx.tournament,
    formation: side.formation || null, starters, bench: (side.subs || []).map(mp), out: []};
}
export function recFromSummary(fx, ms, teamId){
  const side = Object.values(ms.lu || {}).find(s => s.team === teamId);
  if(!side) return null;
  const byId = Object.fromEntries((ms.ps || []).map(p => [p.id, p]));
  const mp = id => { const p = byId[id] || {}; return {id, name: p.n || '', num: p.num ?? null, usual: p.pos ?? null, slot: p.slot ?? null}; };
  const starters = side.xi.map(id => ({...mp(id), layout: byId[id] && byId[id].x != null ? {x: byId[id].x, y: byId[id].y} : null}))
    .filter(p => p.layout);
  if(starters.length < 10) return null;
  return {id: fx.id, at: fx.at, leagueId: fx.leagueId, tournament: fx.tournament,
    formation: side.f || null, starters, bench: side.bench.map(mp), out: []};
}
async function predxiMatchRecords(fixtures, teamId){
  const hits = await kvMGetJSON(fixtures.map(fx => predxiRecKey(fx, teamId)));
  const recs = fixtures.map((fx, i) => hits[i]);
  const miss = fixtures.map((fx, i) => i).filter(i => !recs[i]);
  if(miss.length){
    const sums = await kvMGetJSON(miss.map(i => MS_KEY(fixtures[i].id)));
    const writes = [];
    let fetched = 0;
    // 최근 경기부터 채운다 — 원본 호출에 상한이 있어 오래된 경기는 다음 요청으로 넘어간다
    for(const k of [...miss.keys()].reverse()){
      const i = miss[k], fx = fixtures[i];
      // 크론 요약에서 만든 기록은 다시 저장하지 않는다(요약이 영구라 다음에도 MGET 한 번으로 만든다)
      let rec = sums[k] ? recFromSummary(fx, sums[k], teamId) : null;
      if(rec){ recs[i] = rec; continue; }
      if(!sums[k] && fetched < PREDXI_FETCH_CAP){
        fetched++;
        try {
          const lu = await paGet(`/matches/${fx.id}/lineups`, {ms: 6000});
          rec = recFromLineup(fx, lu && (lu.home_team && lu.home_team.id === teamId ? lu.home : lu.away));
          if(!rec) writes.push([predxiRecKey(fx, teamId), {none: true}]);
        } catch(_){ continue; }
      }
      if(rec){ recs[i] = rec; writes.push([predxiRecKey(fx, teamId), rec]); }
    }
    await kvSetMany(writes);   // 원본에서 받은 것만, 파이프라인 한 번
  }
  return recs.filter(r => r && !r.none);
}

// 이번 시즌 선발로 선 슬롯 → 역할 분포(겸업 판단용 posInfo)
export function posInfoFromRecs(recs){
  const cnt = {};
  recs.forEach(r => r.starters.forEach(p => {
    const role = roleFromSlot(p.slot);
    if(!role) return;
    (cnt[p.id] = cnt[p.id] || {})[role] = (cnt[p.id][role] || 0) + 1;
  }));
  const out = {};
  for(const [id, roles] of Object.entries(cnt)){
    const max = Math.max(...Object.values(roles));
    const main = Object.entries(roles).sort((a, b) => b[1] - a[1])[0][0];
    out[id] = Object.entries(roles).map(([role, n]) => ({role, main: role === main, share: n / max}));
  }
  return out;
}

async function predxiTeam(teamId, outIds, matchId){
  const {done: fixtures, upcoming, squad} = await predxiFixtures(teamId);
  const recs = await predxiMatchRecords(fixtures, teamId);
  if(!recs.length) return null;
  const banned = new Set((outIds || []).map(String));
  // 이적생 거르기: 시즌 합계 명단에 마지막 소속이 이 팀이 아니고, 마지막 이적시장 마감 뒤 경기 명단에도 없으면 나간 선수
  if(squad && squad.length){
    const inSquad = new Set(squad), since = predxiWindowClose(), recent = new Set();
    recs.filter(r => r.at && new Date(r.at).getTime() >= since)
      .forEach(r => r.starters.concat(r.bench).forEach(p => recent.add(p.id)));
    recs.forEach(r => r.starters.concat(r.bench).forEach(p => { if(!inSquad.has(p.id) && !recent.has(p.id)) banned.add(p.id); }));
  }
  const posInfo = posInfoFromRecs(recs);
  // 예측할 경기가 국내 컵대회면 로테이션 모드 — PitchAPI 목록에 없는 경기(ESPN 컵 id)는 컵이다
  const target = (upcoming || []).find(f => f.id === String(matchId));
  const cup = target ? isCupMatch(target) : /^\d+$/.test(String(matchId));
  const pred = predictXI(recs, [...banned], posInfo, {cup});
  return pred ? {pred, recs, cup} : null;
}

async function buildPredictedXI(matchId, fallback = {}){
  const unavail = await fetchMatchUnavailableMerged(matchId);
  const sides = [
    {side: 'home', id: unavail.home.id || fallback.home, name: unavail.home.name, out: unavail.home.out},
    {side: 'away', id: unavail.away.id || fallback.away, name: unavail.away.name, out: unavail.away.out},
  ];
  // 발표 라인업이 있으면 그대로(두 팀 다 11명일 때만)
  const fm = [unavail.home.lineup, unavail.away.lineup];
  if(fm.every(l => l && l.xi && l.xi.length === 11)){
    return {available: true, source: 'lineup', teams: sides.map((s, i) => ({
      side: s.side, id: String(s.id), name: s.name, formation: fm[i].formation,
      outCount: (s.out || []).length,
      suspendedCount: (s.out || []).filter(o => o.type === 'suspension').length,
      replacedCount: 0,
      xi: fm[i].xi.map(p => ({id: p.id, name: p.name, num: p.num, layout: p.layout,
        pos: FM_POS_BY_ID[p.usual] || '', replaced: false, replacedFor: null})),
    }))};
  }
  const teams = await Promise.all(sides.map(async s => {
    if(!s.id || !/^t_/.test(String(s.id))) return null;
    const out = s.out || [];
    const got = await predxiTeam(String(s.id), out.map(o => o.id), matchId).catch(() => null);
    if(!got) return null;
    const {pred, recs, cup} = got;
    return {
      side: s.side, id: String(s.id), name: s.name || '',
      formation: pred.formation, matches: recs.length, cup,
      basis: recs.slice(-5).map(h => h.formation).filter(Boolean),
      outCount: out.length,
      suspendedCount: out.filter(o => o.type === 'suspension').length,
      replacedCount: pred.xi.filter(p => p.replaced).length,
      xi: pred.xi.map(p => ({
        id: p.id, name: p.name, num: p.num, layout: p.layout,
        pos: FM_POS_BY_ID[p.usual] || '',
        role: p.role, rate: p.rate,
        replaced: !!p.replaced, replacedFor: p.replacedFor || null,
      })),
    };
  }));
  const ok = teams.filter(Boolean);
  return ok.length === 2
    ? {available: true, window: Math.min(...ok.map(t => t.matches)), cup: ok.some(t => t.cup), teams: ok}
    : {available: false, reason: '최근 선발 라인업을 확보하지 못했습니다'};
}
// 메인 화면 묶음(type=home) — 첫 화면이 따로 부르던 8종을 한 응답으로(사용자 지정, Cloudflare 요청 수 줄이기).
// 항목마다 이 핸들러를 그대로 불러 같은 메모리·KV 캐시를 탄다. 1.5초 안에 못 만든 항목은 빼고 보내며(화면이 그 항목만
// 따로 받는다), 늦은 항목도 끝까지 만들어 캐시에 넣는다(Cloudflare는 waitUntil로 응답 뒤에도 돈다). 빠진 게 있는 묶음은
// 가장자리 캐시에 넣지 않는다 — 넣으면 1분 동안 모두가 그 항목을 따로 받는다.
const HOME_TYPES = ['fixtures','transfers','standings','leaders','roundResults','teamOfTheWeek','squad','injuries'];
const HOME_WAIT_MS = 1500;
async function homeBundle(req, res){
  const runs = HOME_TYPES.map(t => new Promise(resolve => {
    let status = 200;
    const fake = { setHeader(){ return fake; }, getHeader(){}, status(c){ status = c; return fake; },
      json(d){ resolve(status === 200 && d && !d.error ? d : null); return fake; }, send(d){ return fake.json(d); }, end(){ resolve(null); return fake; } };
    Promise.resolve(handler({ ...req, query: { type: t } }, fake)).catch(() => resolve(null));
  }));
  const timeout = new Promise(r => setTimeout(r, HOME_WAIT_MS, undefined));
  const got = await Promise.all(runs.map(p => Promise.race([p, timeout])));
  const parts = {}, missing = [];
  HOME_TYPES.forEach((t, i) => { if(got[i]) parts[t] = got[i]; else missing.push(t); });
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Cache-Control', missing.length ? 'no-store' : 'public, max-age=60, s-maxage=60, stale-while-revalidate=600');
  res.json({ parts, missing });
  await Promise.allSettled(runs);
}

// 경기 프리뷰 묶음(type=preview) — 다음 두 경기 상세모달이 따로 부르던 승부 예측·예상 XI·양 팀 결장자 4종을 한 응답으로
// (사용자 지정 — KV 줄이기). 따로 부르면 요청마다 다른 인스턴스에서 돌아 결장자·다음 경기 키를 각자 읽었다(실측: 프리뷰
// 한 번에 unavail 10회·nextm 6회). 한 인스턴스에서 차례로 돌려 메모리 캐시(_unavailMem·_kvPre)를 같이 쓰고, 같은 주소라
// 가장자리 캐시를 보는 사람끼리 나눠 쓴다. 항목 하나가 실패해도 그 항목만 null(화면은 그 카드만 비운다).
const PREVIEW_PARTS = q => [
  ['prediction',  {type: 'predict', home: q.home, away: q.away, league: q.league, date: q.date, match: q.match}],
  ['predictedXI', {type: 'predxi', match: q.match, home: q.home, away: q.away}],
  ['arsInjuries', {type: 'injuries', match: q.match}],
  ['oppInjuries', q.team ? {type: 'injuries', team: q.team, tid: q.tid, match: q.match} : null],
];
const runSub = (req, query) => new Promise(resolve => {
  let status = 200;
  const fake = { setHeader(){ return fake; }, getHeader(){}, status(c){ status = c; return fake; },
    json(d){ resolve(status === 200 && d && !d.error ? d : null); return fake; }, send(d){ return fake.json(d); }, end(){ resolve(null); return fake; } };
  const clean = Object.fromEntries(Object.entries(query).filter(([, v]) => v != null && v !== ''));
  Promise.resolve(handler({ ...req, query: clean }, fake)).catch(() => resolve(null));
});
async function previewBundle(req, res){
  res.setHeader('Access-Control-Allow-Origin','*');
  const q = req.query;
  if(!/^(m_\w{1,20}|\d{1,12})$/.test(String(q.match || ''))){ res.setHeader('Cache-Control', 'no-store'); return res.status(400).json({error: 'match 필요'}); }
  const out = {}, failed = [];
  // 차례로 — 동시에 돌리면 메모리 캐시가 차기 전에 넷이 같은 키를 각자 읽는다
  for(const [k, query] of PREVIEW_PARTS(q)){
    out[k] = query ? await runSub(req, query) : null;
    // 예상 XI는 실패해도 {available:false}로 온다 — 그것도 실패로 센다(배포 직후 빈 카드가 3분+ 캐시됐다)
    if(query && (!out[k] || (k === 'predictedXI' && out[k].available === false))) failed.push(k);
  }
  // 실패한 항목이 있는 응답은 가장자리 캐시에 넣지 않는다(3분 동안 모두가 빈 카드를 본다)
  res.setHeader('Cache-Control', failed.length ? 'no-store' : 'public, max-age=0, s-maxage=180, stale-while-revalidate=300');
  res.json(out);
}

// 시즌 PL 공격 지표를 같은 포지션 그룹 내 백분위로 비교한다. 표본이 작으면 표시하지 않는다.
export function attackingRadar(agg, id){
  const pos = agg.players?.[id]?.pos, me = agg.pl?.[id];
  if(![1, 2, 3].includes(pos) || !me || me.min < 270 || !me.sh) return null;
  const peers = Object.entries(agg.pl).filter(([pid, s]) =>
    pid !== String(id) && agg.players?.[pid]?.pos === pos && s.min >= 270 && s.sh > 0).map(([, s]) => s);
  if(peers.length < 9) return null;
  const metrics = [['g', '득점'], ['xg', '기대 득점'], ['as', '도움'], ['xa', '기대 도움'], ['sh', '슈팅'], ['sot', '유효슛률']];
  const items = metrics.map(([key, title]) => {
    const metric = s => key === 'sot' ? s.sot / s.sh : s[key] * 90 / s.min;
    const v = metric(me);
    const below = peers.reduce((n, p) => n + (metric(p) < v ? 1 : metric(p) === v ? 0.5 : 0), 0);
    return {key: 'pa_' + key, title, value: Math.round(100 * below / peers.length)};
  });
  return {title: 'PL ' + POS4[pos] + ' 공격 백분위 · 270분 이상 슈팅 기록 보유자 · 유효슛률 외 90분당', items};
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin','*');

  const type = req.query.type || 'fixtures';
  if(type === 'home') return homeBundle(req, res);
  if(type === 'preview') return previewBundle(req, res);
  const nocache = req.query.nocache;
  // injuries는 team 파라미터로 아스날 외 다른 팀도 조회할 수 있어 캐시 키에
  // team을 같이 섞는다 — 안 그러면 아스날 조회 캐시를 상대팀 조회가 그대로
  // 돌려받거나 덮어써버린다.
  const teamParam = req.query.team || '';
  // 상대 팀 PitchAPI id(injuries) — 경기 결장자에서 어느 쪽인지 이름 비교 없이 찾는다
  const tidParam = /^t_\w{1,20}$/.test(String(req.query.tid || '')) ? String(req.query.tid) : '';
  // playerDetail은 선수마다 응답이 다르므로 id도 캐시 키에 섞는다 — 안 그러면
  // 첫 번째로 조회된 선수의 데이터를 다른 선수 조회가 그대로 돌려받는다.
  const idParam = req.query.id || '';
  // season=prev(지난 시즌)와 기본(이번 시즌) 요청이 id가 같다는 이유로 같은
  // cacheKey를 쓰면, 둘 중 먼저 도착한 쪽 응답을 서버 메모리 캐시가 그대로
  // 돌려버려서 시즌 토글이 실제로는 캐시된 "이번 시즌" 값만 반복해서 받는
  // 버그가 있었다(로컬에서는 파일 저장마다 함수가 다시 로드돼 안 드러났지만,
  // 실제 배포에서는 같은 인스턴스가 두 요청을 다 받아서 재현됐다).
  const seasonParam = req.query.season || '';
  // predxi는 경기마다 응답이 다르다 — id 파라미터를 안 쓰는 타입이라 따로 섞는다.
  const matchParam = req.query.match || '';
  // predict는 두 팀·대회·킥오프가 요청마다 다르다 — 이걸 키에 안 넣으면 처음 계산된
  // 한 경기의 예측이 1시간 동안 모든 경기에 그대로 재사용된다(실측: 릴전 예측이
  // 뮌헨전 카드에 그대로 나왔다. 팀 이름은 모달 쪽 데이터라 뮌헨인데 내용만 릴).
  const predictKey = type === 'predict'
    ? ['', req.query.home || '', req.query.away || '', req.query.league || '', req.query.date || '', req.query.match || ''].join('_')
    : '';
  const cacheKey = type + (teamParam ? ('_'+teamParam) : '') + (idParam ? ('_'+idParam) : '') + (seasonParam ? ('_'+seasonParam) : '') + (matchParam ? ('_m'+matchParam) : '') + predictKey;
  // playerDetail(이번 시즌)의 changedOther/changedTraits는 "지금 이 순간 KV
  // 기준으로 바뀌었는가"를 매 요청마다 새로 판정해야 하는 값이라, 응답
  // 자체를 1시간짜리 일반 캐시(서버 메모리 + 브라우저 Cache-Control)에
  // 태우면 안 된다 — 한 번 changed=true로 응답하고 나면(그 시점에 KV엔 이미
  // 새 기준값이 저장됐는데도) 캐시된 그 응답이 그대로 최대 1시간 동안
  // 재사용돼서, 그 사이 몇 번을 다시 열어도 "바뀜" 응답이 계속 재생되며
  // 페이드가 반복되는 버그가 있었다(직전 시즌 조회는 kvGetPlayerSeason으로
  // 별도의 영구 캐시를 쓰므로 영향 없음).
  const isLivePlayerDiff = type === 'playerDetail' && seasonParam !== 'prev';
  // predict도 1시간 메모리 캐시에 태우지 않는다 — 크론이 AI 해설을 새로 만들어도, 그 전에
  // 캐시된 "해설 없는" 응답이 최대 1시간 동안 계속 나간다. 무거운 부분(리그 강도·팀 문맥)은
  // 이미 KV에 캐시돼 있어서 매번 계산해도 KV 몇 번 읽는 게 전부다.
  // predxi와 "경기별" 부상자 조회도 1시간 메모리 캐시에 태우지 않는다 — 한쪽만 캐시에 눌어붙으면
  // 결장자가 갱신됐을 때 피치와 부상자 명단이 최대 1시간 어긋난다. 무거운 부분(팀별 선발 이력)은
  // 이미 KV에 있어서 매번 계산해도 KV 몇 번 읽는 게 전부다. 선수단 탭이 쓰는 경기 없는 조회는
  // 특정 경기와 무관하므로 기존대로 캐시한다.
  const noMemCache = isLivePlayerDiff || type === 'predict' || type === 'predxi'
    || (type === 'injuries' && !!matchParam);
  // CDN 캐시 — 같은 응답을 Vercel CDN이 잠깐 보관했다가 방문자들에게 나눠준다(외부 공유로 5분에
  // 7천 건이 몰렸을 때 /api/football은 전부 캐시 미적중이라 매번 함수가 돌았다). 브라우저는
  // max-age=0으로 매번 CDN에 확인만 하고(재방문 시 옛 데이터가 브라우저에 눌어붙지 않게),
  // CDN은 최대 5분(s-maxage) + 만료 뒤 10분은 옛 응답을 주면서 뒤에서 갱신(stale-while-revalidate).
  // 캐시하면 안 되는 것: nocache=1(라이브 폴링 등 "지금 값"이 필요한 호출), 이번 시즌 playerDetail
  // (요청마다 "바뀌었나"를 새로 판정). predict는 메모리 캐시는 안 타지만 CDN 5분은 괜찮다 —
  // 크론이 만든 AI 해설이 늦어도 5분 안에 반영된다.
  const cdnSec = CDN_SEC_OVERRIDES[type] || Math.min(Math.floor(getTTL(type)/1000), 300);
  // 브라우저도 최대 3분(CDN보다 길지 않게)은 다시 묻지 않는다(사용자 지정 — 하루 CDN 요청 9.5만 건,
  // 방문 한 번에 이 엔드포인트만 8건). 앱 전환·새로고침·탭 이동으로 짧은 시간에 다시 들어오면 요청 0건.
  // 화면은 원래 localStorage 직전 값을 먼저 보여 주므로 최악이어도 몇 분 늦게 바뀌는 정도다.
  const browserSec = Math.min(cdnSec, BROWSER_MAX_SEC);
  // 라이브 폴링(일정 nocache=1)은 보는 사람마다 30초마다 오는데, no-store면 매번 핸들러가 돌아 Fotmob을 받고
  // KV에 일정·순위·선수단을 다시 썼다(한 번에 KV 약 5회 — 50명이 90분 보면 수만 회). 모두에게 같은 응답이라
  // 가장자리 캐시에 20초만 둔다: 데이터센터마다 20초에 한 번만 실제로 돌고, 점수는 최대 20초 늦다.
  const livePoll = nocache && type === 'fixtures';
  res.setHeader('Cache-Control', livePoll
    ? 'public, max-age=0, s-maxage=20'
    : (nocache || isLivePlayerDiff)
    ? 'no-store'
    : `public, max-age=${browserSec}, s-maxage=${cdnSec}, stale-while-revalidate=600`);

  if(!nocache && !noMemCache){
    const hit = getCache(cacheKey);
    if(hit) return res.json(hit);
  }

  const now = new Date();
  try {
    let result;

    if(type === 'fixtures'){
      // 이번 시즌 아스날 전 경기 — PL·유럽대항전은 PitchAPI 리그 목록, 컵대회·친선은 ESPN 팀 일정.
      // 리그 목록은 원본이 실패하면 KV의 마지막 성공값으로 답하고(_pitch.js leagueList), 화면은 R2 파일이 먼저다.
      // 새 시즌 시작 직후(8월)엔 아직 경기가 없을 수 있어 직전 시즌도 함께 받는다.
      const cur = seasonStartYear(now);
      const seasonsToFetch = now.getUTCMonth() === 7 ? [cur, cur - 1] : [cur];
      const lists = await Promise.all(seasonsToFetch.map(y => arsenalSeasonFixtures(y, {fresh: !!nocache})
        .catch(e => (y === cur ? Promise.reject(e) : []))));
      const seen = new Set();
      const matches = lists.flat().filter(m => !seen.has(m.id) && seen.add(m.id))
        .sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
      if(!matches.length) throw new Error('일정 없음');
      await refreshLiveFromPitch(matches);
      return res.json({
        matches,
        finished: matches.filter(m => m.status === 'FINISHED'),
        upcoming: matches.filter(m => m.status !== 'FINISHED'),
        seasonsFetched: seasonsToFetch,
        source: 'pitchapi',
      });

    } else if(type === 'results'){
      // 연도·월 브라우징용 — 특정 시즌 하나의 종료된 경기만. PitchAPI는 이번·직전 시즌만 읽을 수 있어서
      // 그보다 옛 시즌은 KV에 저장된 옛 결과(results:v3, Fotmob 시절) → ESPN 순으로 간다.
      const requestedSeason = parseInt(req.query.season, 10);
      if(!requestedSeason) return res.status(400).json({error:'season 파라미터가 필요합니다'});
      const cacheKey = `results_${requestedSeason}`;
      const curSeasonYear = seasonStartYear(now);
      const isPastSeason = requestedSeason < curSeasonYear;
      const paSeason = requestedSeason >= curSeasonYear - 1;
      // 끝난 시즌은 브라우저에도 영구 캐싱시킨다 — 두 번째 방문부터는 네트워크 요청 자체가 안 나간다.
      if(isPastSeason) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      if(!nocache){
        const hit = getCache(cacheKey);
        if(hit) return res.json(hit);
        if(isPastSeason){
          // v4: PitchAPI 경기 id. 옛 v3(Fotmob id)는 지우지 않고, PitchAPI가 못 읽는 옛 시즌에서만 쓴다.
          const kvHit = await kvGetJSON(`results:v4:${requestedSeason}`)
            || (!paSeason ? await kvGetJSON(`results:v3:${requestedSeason}`) : null);
          if(kvHit){ setCache(cacheKey, kvHit); return res.json(kvHit); }
        }
      }

      if(paSeason){
        try {
          const all = await arsenalSeasonFixtures(requestedSeason);
          const finished = all.filter(m => m.status === 'FINISHED');
          if(finished.length){
            const payload = {matches: finished, season: requestedSeason, source: 'pitchapi'};
            setCache(cacheKey, payload);
            if(isPastSeason) await kvSetJSON(`results:v4:${requestedSeason}`, payload);
            return res.json(payload);
          }
        } catch(_){ /* ESPN 폴백으로 진행 */ }
      }

      const fetchSeasonSlug = async ({slug, name, short}) => {
        try {
          const r = await fetch(
            `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams/${ARSENAL_ESPN_ID}/schedule?season=${requestedSeason}`,
            {signal: AbortSignal.timeout(8000)}
          );
          const j = r.ok ? await r.json() : {events:[]};
          return (j.events||[]).map(e => parseEvent(e, name, short)).filter(isArsenal);
        } catch(_){ return []; }
      };

      // 프리시즌 브랜드 친선전(에미레이츠컵 등) 보강 조회는 위 type==='fixtures'와 같은 이유로
      // 삭제했다 — ESPN이 날짜 범위 요청을 막았고 월 단위는 1000경기 상한에 걸려 잘린다.
      const seasonResults = await Promise.all(SLUGS.map(fetchSeasonSlug));
      const seenSeason = new Set();
      const seasonMatches = seasonResults.flat().filter(m => {
        if(m.status !== 'FINISHED') return false;
        if(seenSeason.has(m.id)) return false;
        seenSeason.add(m.id);
        return true;
      });
      seasonMatches.sort((a,b) => new Date(a.utcDate) - new Date(b.utcDate));

      const payload = {season: requestedSeason, matches: seasonMatches};
      // ESPN 쪽 일시적 장애/타임아웃으로 SLUGS 전부(또는 대부분) 실패하면
      // seasonMatches가 통째로 비어버리는데, 그걸 그대로 캐시해버리면 실제로는
      // 존재하는 시즌 데이터가 1시간(TTL) 동안 "경기 없음"으로 고정돼버린다.
      // 이미 끝난 시즌이 진짜로 0경기일 일은 사실상 없으므로, 빈 결과는
      // 캐시하지 않고 다음 요청 때 다시 시도하게 둔다.
      if(seasonMatches.length > 0){
        setCache(cacheKey, payload);
        // 끝난 시즌 결과는 두 번 다시 안 바뀌므로 만료 없이 영구 저장 —
        // 이후 누가 그 달을 열어도 ESPN을 아예 안 부른다. 시즌당 30KB 수준이라
        // 수십 시즌을 모아도 1MB가 안 된다.
        if(isPastSeason) await kvSetJSON(`results:v3:${requestedSeason}`, payload);
      }
      return res.json(payload);

    } else if(type === 'teamOfTheWeek'){
      // 선수 순위 우측 패널용 "이주의 팀" — Fotmob의 자체 선정 대신, 그 라운드 경기 요약(pa:ms, MGET 1회)의 평점·실제
      // 포지션으로 포메이션까지 고른다(_pitch.js totwFromSummaries). 요약을 못 읽으면 합계의 4-3-3(totwOf).
      // 크론 합계가 아직 없으면 실패 → 화면·R2는 직전 값을 쓴다.
      const agg = await paKV(AGG_KEY(currentSeason()));
      const rounds = Object.entries((agg && agg.totwPool) || {}).filter(([, l]) => l.length >= 8).map(([r]) => Number(r)).filter(Boolean);
      if(!rounds.length) throw new Error('이주의 팀 집계 없음');
      const maxRound = Math.max(...rounds), minRound = Math.min(...rounds);
      const requestedRound = rounds.includes(parseInt(req.query.round, 10)) ? parseInt(req.query.round, 10) : maxRound;
      const pl = await leagueList(PA.PL).catch(() => []);
      const crest = {};
      pl.forEach(m => { crest[m.h.id] = m.h.img; crest[m.a.id] = m.a.img; });
      const team = await totwTeam(agg, requestedRound).catch(() => null);
      const players = (team ? team.players : totwOf(agg, requestedRound)).map(p => ({...p, teamCrest: crest[p.teamId] || null}));
      return res.json({ round: requestedRound, maxRound, minRound, formation: team ? team.formation : '4-3-3', players });

    } else if(type === 'roundResults'){
      // 순위표 옆 "라운드별 EPL 전체 결과" 패널 — PitchAPI PL 목록 + 라운드 번호(경기 정보 round_name을 크론이
      // pa:meta에 쌓는다. 아직 없는 경기는 같은 시즌 다른 경기 날짜로 추정 — roundsFor).
      // 라이브가 섞이면 목록을 1분 안의 것으로 받는다. PitchAPI가 막히면 FPL 공식 일정으로 같은 모양을 만든다.
      let allSeasonMatches;
      try {
        const season = currentSeason();
        const list = (await withLive(await leagueList(PA.PL, season, {maxAgeMs: 60 * 1000}))).slice().sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
        const meta = (await paKV(META_KEY(season))) || {};
        const rnd = roundsFor(list, meta);
        allSeasonMatches = list.map(m => ({
          id: m.id,
          utcDate: m.t,
          status: m.st === 'F' ? 'FINISHED' : m.st === 'L' ? 'IN_PLAY' : 'TIMED',
          round: rnd[m.id] || 0,
          homeTeam: {id: m.h.id, name: m.h.n, crest: m.h.img},
          awayTeam: {id: m.a.id, name: m.a.n, crest: m.a.img},
          score: {fullTime: {home: m.st !== 'N' ? m.sh : null, away: m.st !== 'N' ? m.sa : null}},
        })).filter(m => m.utcDate && m.round);
        if(!allSeasonMatches.length) throw new Error('PitchAPI 빈 일정');
      } catch(paErr){
        allSeasonMatches = await roundResultsFromFPL().catch(() => []);
        if(!allSeasonMatches.length) throw paErr;
      }
      let maxRound = 0, latestFinishedRound = 0, hasLive = false;
      for(const m of allSeasonMatches){
        if(m.round > maxRound) maxRound = m.round;
        if(m.status === 'FINISHED' && m.round > latestFinishedRound) latestFinishedRound = m.round;
        if(m.status === 'IN_PLAY') hasLive = true;
      }
      const seasonData = {matches: allSeasonMatches, maxRound: maxRound || 38, latestFinishedRound: latestFinishedRound || 1, hasLive};
      // 라이브일 땐 CDN도 짧게 — 서버만 줄이면 앞에서 CDN이 5분짜리 응답을 계속 나눠준다
      if(!nocache){
        const liveNow = !!seasonData.hasLive;
        res.setHeader('Cache-Control',
          `public, max-age=${liveNow ? 0 : BROWSER_MAX_SEC}, s-maxage=${liveNow ? 60 : 300}, stale-while-revalidate=${liveNow ? 30 : 600}`);
      }
      const requestedRound = parseInt(req.query.round, 10) || seasonData.latestFinishedRound;
      const roundMatches = seasonData.matches.filter(m => m.round === requestedRound);
      // 앞으로 8일 안(진행 중 포함)의 PL 킥오프 시각 — 데이터 파일 크론이 순위표를 경기 시간대에만
      // 1분마다 다시 만들 때 쓴다(cloudflare/snapshots.js). 화면은 안 쓴다.
      const nowMs = Date.now();
      const kickoffs = seasonData.matches.filter(m => {
        if(m.status === 'FINISHED' || m.status === 'CANCELED') return false;
        const d = Date.parse(m.utcDate) - nowMs;
        return d > -3 * 3600 * 1000 && d < 8 * 86400 * 1000;
      }).map(m => m.utcDate);
      return res.json({
        round: requestedRound,
        maxRound: seasonData.maxRound,
        latestFinishedRound: seasonData.latestFinishedRound,
        matches: roundMatches,
        kickoffs: [...new Set(kickoffs)],
      });

    } else if(type === 'team'){
      // 순위표에서 팀을 누르면 뜨는 간략 팀 정보 — PL 목록(순위·폼·다음 경기)과 크론 합계(감독·포메이션·주요 선수·
      // 명단)로 만든다. 원본 호출 없음. 팀 색·점유율·빅찬스·우승 이력은 PitchAPI에 없어서 빈 값(화면이 그 줄을 숨긴다).
      const teamId = String(req.query.id || '');
      if(!/^t_\w+$/.test(teamId)) return res.status(400).json({error:'id 파라미터가 필요합니다'});
      const teamCacheKey = `teamInfo_${teamId}`;
      const cached = nocache ? null : getCache(teamCacheKey);
      if(cached) return res.json(cached);
      const season = currentSeason();
      const [list, agg, meta] = await Promise.all([leagueList(PA.PL, season), paKV(AGG_KEY(season)), paKV(META_KEY(season))]);
      const table = tableFromMatches(list);
      const idx = table.findIndex(r => r.team.id === teamId);
      if(idx < 0) return res.status(404).json({error:'팀 없음'});
      const row = table[idx];
      // 리그 전체 순위를 같이 담는다(값·순위)
      const rankBy = (val, asc) => {
        const vals = table.map(r => ({id: r.team.id, v: val(r)})).filter(x => x.v != null);
        vals.sort((a, b) => asc ? a.v - b.v : b.v - a.v);
        const me = vals.find(x => x.id === teamId);
        return me ? {value: Math.round(me.v * 100) / 100, rank: vals.indexOf(me) + 1} : null;
      };
      const mine = list.filter(m => m.st === 'F' && isOurs(m, teamId));
      const cs = {};
      table.forEach(r => { cs[r.team.id] = 0; });
      const xg = {};
      list.filter(m => m.st === 'F').forEach(m => {
        if(m.sa === 0) cs[m.h.id] = (cs[m.h.id] || 0) + 1;
        if(m.sh === 0) cs[m.a.id] = (cs[m.a.id] || 0) + 1;
        const x = agg && agg.mx && agg.mx[m.id];
        if(x){ xg[m.h.id] = (xg[m.h.id] || 0) + x[0]; xg[m.a.id] = (xg[m.a.id] || 0) + x[1]; }
      });
      const plStats = (agg && agg.pl) || {};
      const players = (agg && agg.players) || {};
      const topOf = (val, minApp) => {
        const c = Object.entries(plStats).filter(([, s]) => s.t === teamId && s.app >= (minApp || 1))
          .map(([id, s]) => ({id, name: (players[id] || {}).n || '', photo: (players[id] || {}).img || null, value: val(s)})).filter(x => x.value != null && x.value > 0)
          .sort((a, b) => b.value - a.value)[0];
        return c || null;
      };
      const maxApp = Math.max(1, ...Object.values(plStats).filter(s => s.t === teamId).map(s => s.app));
      const next = list.filter(m => m.st === 'N' && isOurs(m, teamId)).sort((a, b) => Date.parse(a.t) - Date.parse(b.t))[0];
      const homeGame = list.filter(m => m.h.id === teamId).find(m => meta && meta[m.id] && meta[m.id].std);
      const t = (agg && agg.teams && agg.teams[teamId]) || {};
      const squadIds = Object.entries(players).filter(([, p]) => p.t === teamId);
      const payload = {
        id: teamId,
        name: row.team.n, shortName: row.team.n,
        crest: row.team.img,
        color: null, fontColor: null,
        table: {
          position: idx + 1, points: row.pts, played: row.played,
          won: row.won, draw: row.draw, lost: row.lost,
          goalsFor: row.gf, goalsAgainst: row.ga, goalDifference: row.gf - row.ga,
        },
        form: row.form.slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-5).map(f => f.r),
        nextMatch: next ? {
          opponent: (next.h.id === teamId ? next.a : next.h).n, opponentId: (next.h.id === teamId ? next.a : next.h).id,
          opponentCrest: (next.h.id === teamId ? next.a : next.h).img || null,
          competition: 'Premier League', utcDate: next.t, home: next.h.id === teamId,
        } : null,
        venue: homeGame ? {name: meta[homeGame.id].std, city: '', capacity: null} : null,
        coach: t.coach ? {id: null, name: t.coach, age: null, country: ''} : null,
        stats: {
          goalsPerMatch: rankBy(r => r.played ? r.gf / r.played : null),
          concededPerMatch: rankBy(r => r.played ? r.ga / r.played : null, true),
          possession: null,
          cleanSheets: rankBy(r => cs[r.team.id] || 0),
          xg: Object.keys(xg).length ? rankBy(r => xg[r.team.id] != null ? xg[r.team.id] : null) : null,
          bigChances: null,
        },
        topPlayers: {
          rating: topOf(s => s.rn ? Math.round(s.rs / s.rn * 100) / 100 : null, Math.ceil(maxApp * 0.4)),
          goals: topOf(s => s.g), assists: topOf(s => s.as),
        },
        squad: [0, 1, 2, 3].map(g => ({
          group: POS4[g],
          players: squadIds.filter(([, p]) => p.pos === g).map(([id, p]) => ({
            id, name: p.n, number: p.num ?? null, age: null, country: '', position: POS4[g], injured: false,
          })).sort((a, b) => (a.number ?? 99) - (b.number ?? 99)),
        })).filter(g => g.players.length),
        trophies: [],
        played: mine.length,
      };
      setCache(teamCacheKey, payload);
      return res.json(payload);

    } else if(type === 'standings'){
      // 순위표 — PL 종료 경기 결과로 직접 계산(computeStandings, 진출권 구간은 ESPN note). 리그 목록이 원본·KV
      // 둘 다 실패하면 ESPN 순위표로 간다. 표시 색은 우리 팔레트로 통일한다.
      try {
        const st = await computeStandings();
        if(st.length){
          result = {season: st.reduce((mx, s) => Math.max(mx, s.playedGames || 0), 0), standings: st, source: 'pitchapi'};
          if(!nocache) setCache(cacheKey, result);
          return res.json(result);
        }
      } catch(_){ /* ESPN 폴백으로 진행 */ }

      const r = await fetch('https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings', {signal:AbortSignal.timeout(8000)});
      if(!r.ok) throw new Error(`ESPN standings: ${r.status}`);
      const json = await r.json();
      const entries = json.children?.[0]?.standings?.entries || [];
      const statVal = (stats, name) => stats?.find(s => s.name === name)?.value ?? 0;
      const maxGamesPlayed = entries.reduce((max, e) => Math.max(max, statVal(e.stats, 'gamesPlayed')), 0);
      result = {
        season: maxGamesPlayed,
        standings: entries.map(e => ({
          position: statVal(e.stats, 'rank'),
          team: {id:e.team?.id, name:e.team?.displayName||'', shortName:e.team?.shortDisplayName||'', crest:e.team?.logos?.[0]?.href||''},
          playedGames: statVal(e.stats,'gamesPlayed'), won: statVal(e.stats,'wins'), draw: statVal(e.stats,'ties'), lost: statVal(e.stats,'losses'),
          points: statVal(e.stats,'points'), goalsFor: statVal(e.stats,'pointsFor'), goalsAgainst: statVal(e.stats,'pointsAgainst'),
          goalDifference: statVal(e.stats,'pointDifferential'), isArsenal: e.team?.id===ARSENAL_ESPN_ID,
          // ESPN이 가끔 "##RRGGBB"처럼 #을 중복으로 내려주는 경우가 있어 정리한다
          zoneColor: standingsZoneColor(e.note?.description) || (e.note?.color ? '#'+e.note.color.replace(/^#+/,'') : null),
          zoneLabel: e.note?.description || null,
        })).sort((a,b)=>a.position-b.position)
      };

    } else if(type === 'leaders'){
      // EPL 선수 순위 — 크론이 경기별 /players를 합산한 시즌 합계(pa:agg)로 낸다(원본 호출 없음).
      // 합계가 아직 없으면(크론 시작 직전) 직전에 성공한 응답을 쓰고, 화면은 R2 파일이 먼저다.
      try {
        const season = currentSeason();
        const [agg, list0] = await Promise.all([paKV(AGG_KEY(season)), leagueList(PA.PL, season).catch(() => [])]);
        const rows = Object.entries((agg && agg.pl) || {});
        if(!rows.length) throw new Error('시즌 합계 없음');
        // 득점·도움은 진행 중·합계 전 경기분을 더한다(pendingGoals). 실패하면 합계만.
        const list = await withLive(list0).catch(() => list0);
        const pend = await pendingGoals(list, agg).catch(() => ({}));
        const gaRows = Object.entries({...Object.fromEntries(rows), ...Object.fromEntries(Object.keys(pend).filter(id => !(agg.pl || {})[id]).map(id => [id, {t: pend[id].t, g: 0, as: 0}]))})
          .map(([id, s]) => pend[id] ? [id, {...s, g: (s.g || 0) + pend[id].g, as: (s.as || 0) + pend[id].as, _live: 1}] : [id, s]);
        const teams = {};
        list.forEach(m => { teams[m.h.id] = m.h; teams[m.a.id] = m.a; });
        const players = agg.players || {};
        const maxRn = Math.max(1, ...rows.map(([, s]) => s.rn));
        const mapRow = (id, s, value) => {
          const p = players[id] || pend[id] || {}, t = teams[s.t] || {};
          return {
            id, name: p.n || '', fullName: p.n || '',
            team: {name: t.n || '', shortName: t.n || '', id: s.t, crest: t.img || null},
            photo: p.img || null,
            ...(s._live ? {live: true} : {}),
            position: p.pos === 0 ? 'GK' : '',
            isArsenal: s.t === ARSENAL_TEAM_ID,
            value,
          };
        };
        const top = (val, {filter = () => true, decimals = 0, n = 10, from = rows} = {}) => from
          .filter(([, s]) => filter(s))
          .map(([id, s]) => [id, s, val(s)])
          .filter(([, , v]) => v != null && v > 0)
          .sort((a, b) => b[2] - a[2])
          .slice(0, n)
          .map(([id, s, v]) => mapRow(id, s, decimals ? Number(v).toFixed(decimals) : Math.round(v)));
        result = {
          goals:       top(s => s.g, {from: gaRows}),
          assists:     top(s => s.as, {from: gaRows}),
          cleanSheets: top(s => s.cs),
          rating:      top(s => s.rn ? s.rs / s.rn : null, {filter: s => s.rn >= Math.max(3, Math.floor(maxRn * 0.4)), decimals: 2}),
          xg:          top(s => s.xg, {decimals: 1}),
          // 90분당 슈팅 — 450분 이상
          shots:       top(s => s.min ? s.sh / s.min * 90 : null, {filter: s => s.min >= 450, decimals: 1}),
          // 슈팅 전환율(골/슈팅, %) — 슈팅 15개 이상
          shotConv:    top(s => s.sh ? s.g / s.sh * 100 : null, {filter: s => s.sh >= 15, decimals: 1}),
          saves:       top(s => s.sv),
          // 선방률(선방/(선방+실점), %) — 유효슈팅 20개 이상 맞은 골키퍼
          saveRate:    top(s => (s.sv + s.gc) ? s.sv / (s.sv + s.gc) * 100 : null, {filter: s => s.sv + s.gc >= 20, decimals: 1}),
          cards:       top(s => s.yc),
        };
      } catch(err) {
        const stale = getStale('leaders');
        if(stale) return res.json(stale);
        throw err;
      }

    } else if(type === 'injuries'){
      // team 파라미터(ESPN 팀명, 예: "Coventry")가 오면 아스날 대신 그 팀의
      // FPL 부상 데이터를 찾는다 — 상대가 프리미어리그 소속이 아니면(챔피언십
      // 이하, 유럽 클럽 등) FPL에 해당 팀이 없어서 빈 목록을 돌려준다.
      let targetFplId = ARSENAL_FPL_ID;
      let isOpponentTeam = false;
      if(teamParam){
        isOpponentTeam = true;
        targetFplId = null; // 아래서 fplData.teams 조회 후 채움
      }

      // 현재 스쿼드 이름 목록 확보 — 아스날 조회일 때만 의미 있다(스쿼드에
      // 있는 선수인지 교차검증하는 용도). 상대팀은 이 스쿼드 데이터가 없으니
      // 필터를 건너뛴다. 1군은 players.json에 더 이상 없으므로(라이브 로스터로
      // 이관) 별도로 Fotmob 팀 API 조회 결과도 합쳐야 한다 — 안 그러면 1군
      // 부상자가 전부 "스쿼드에 없는 선수"로 걸러져 사라진다.
      let squadNames = new Set();
      if(!isOpponentTeam){
        const addName = name => {
          squadNames.add(name.toLowerCase());
          const parts = name.split(' ');
          if(parts.length > 1) squadNames.add(parts[parts.length-1].toLowerCase());
        };
        try {
          const [liveFirstTeam, pjRes] = await Promise.all([
            fetchFirstTeamRosterLive().catch(() => []),
            fetch(selfOrigin(req) + '/data/players.json', {signal: AbortSignal.timeout(8000)}),
          ]);
          liveFirstTeam.forEach(p => addName(p.name));
          if(pjRes.ok) {
            const pjData = await pjRes.json();
            (pjData.players || []).forEach(p => addName(p.name));
          }
        } catch(_){}
      }

      // FPL API에서 부상 선수 데이터
      let fplData;
      try {
        const fplRes = await fetch(FPL_URL, {headers: FPL_HEADERS, signal: AbortSignal.timeout(10000)});
        if(!fplRes.ok) throw new Error(`FPL API: ${fplRes.status}`);
        const fplText = await fplRes.text();
        if(!fplText || fplText.trim() === '') throw new Error('FPL 응답 빈 값');
        fplData = JSON.parse(fplText);
      } catch(fplErr) {
        // stale 캐시 fallback
        const stale = getStale(cacheKey);
        if(stale) return res.json(stale);
        throw fplErr;
      }

      if(isOpponentTeam){
        // 글자·숫자만 남겨 비교한다 — FPL은 "Nott'm Forest", 일정은 "Nottm Forest"라 아포스트로피 하나로 못 찾았다
        const az = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const needle = az(teamParam);
        const match = needle ? (fplData.teams || []).find(t =>
          az(t.name).includes(needle) || needle.includes(az(t.name)) || az(t.short_name) === needle
        ) : null;
        targetFplId = match ? match.id : null;
      }

      // match(Fotmob 경기 id)가 오면 그 경기 기준 결장자를 얹는다 — FPL도 Fotmob squad도
      // 못 잡는 출장정지(특히 챔스 경고누적)가 여기서만 들어온다. 예상 선발 XI·승부
      // 예측과 같은 캐시를 보므로 한 모달 안에서 세 카드의 명단이 항상 같다.
      const matchOut = matchParam ? await fetchMatchUnavailableMerged(matchParam)
        .then(u => {
          const side = unavailSideFor(u, isOpponentTeam ? teamParam : 'Arsenal', isOpponentTeam ? tidParam : FIRST_TEAM_ID);
          return side ? side.out : [];
        }).catch(() => []) : [];

      if(targetFplId === null){
        // 프리미어리그 소속이 아닌 상대 — FPL에 데이터가 없다. Fotmob 스쿼드 부상 목록은 PitchAPI에 없어서
        // 경기별 수동 결장자만 남는다.
        result = matchOut.length
          ? { injured: mergeMatchUnavailable([], matchOut), availableCount: 0, teamFound: true, source: 'match' }
          : { injured: [], availableCount: 0, teamFound: false };
      } else {
        const teamPlayers = (fplData.elements || []).filter(p => p.team === targetFplId);
        const squadFilter = (p) => {
            if(squadNames.size === 0) return true;
            const webName = p.web_name.toLowerCase();
            const lastName = p.second_name.split(' ').pop().toLowerCase();
            const fullName = `${p.first_name} ${p.second_name}`.toLowerCase();
            return squadNames.has(webName) || squadNames.has(lastName) || squadNames.has(fullName);
        };
        const squadPlayers = isOpponentTeam ? teamPlayers : teamPlayers.filter(squadFilter);
        const availableCount = squadPlayers.filter(p => p.chance_of_playing_next_round === null || p.chance_of_playing_next_round === 100).length;
        const injured = squadPlayers
          .filter(p => p.chance_of_playing_next_round !== null && p.chance_of_playing_next_round < 100)
          .filter(p => !LOAN_KEYWORDS.test(p.news || ''))
          .map(p => ({
            id:       p.id,
            name:     p.web_name,
            fullName: `${p.first_name} ${p.second_name}`,
            position: FPL_POS[p.element_type] || '',
            photo:    `https://resources.premierleague.com/premierleague/photos/players/250x250/p${p.code}.png`,
            status:   p.status === 'i' ? 'i' : p.status === 'd' ? 'd' : p.status === 's' ? 's' : 'u',
            news:     p.news || '',
            chance:   p.chance_of_playing_next_round,
          }));
        // 경기 없는 아스날 조회(선수단 탭)엔 다가오는 경기에 먼저 올라온 부상을 얹는다(경기 조회는 matchOut에 이미 들어 있다)
        const freshOut = (!isOpponentTeam && !matchParam) ? await freshInjuriesFor(FIRST_TEAM_ID).catch(() => []) : [];
        result = { injured: mergeMatchUnavailable(injured, matchOut.concat(freshOut)),
                   availableCount, teamFound: true };
      }

    } else if(type === 'squad'){
      // 아카데미 명단은 players.json에서 읽고 Pitch 경기 명단은 1군 후보로 사용한다.
      const liveFirstTeamPromise = fetchFirstTeamRosterLive().catch(() => []); // 실패하면 아래 academy만이라도 노출
      const pjPromise = fetch(selfOrigin(req) + '/data/players.json', {signal: AbortSignal.timeout(8000)})
        .then(r => { if(!r.ok) throw new Error('players.json 로드 실패'); return r.json(); });
      const [matchRoster, pjData] = await Promise.all([liveFirstTeamPromise, pjPromise.catch(() => ({players:[]}))]);
      // 경기 명단에 포함된 오닐, 하시, 새먼, 포터는 아카데미에 표시한다.
      const academyPitchIds = new Set(['p_2FEEMn', 'p_1iX1UO', 'p_4NmCnH', 'p_0N9xIf']);
      const liveFirstTeam = matchRoster.filter(p => !academyPitchIds.has(p.id));
      const nameKey = n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');
      const firstNames = new Set(liveFirstTeam.map(p => nameKey(p.name)));
      const academyOnly = (pjData.players || []).filter(p => {
        const levels = p.squadLevels || [p.squadLevel || 'first'];
        return levels.indexOf('academy') !== -1 && levels.indexOf('first') === -1 && !firstNames.has(nameKey(p.name));
      });
      // 예전에 누군가(1군이든 아카데미든) 선수 상세를 열어봐서 KV에 라이브
      // 데이터가 남아있으면, 목록 단계에서부터 그걸 얹어서 내려준다 —
      // 안 하면 상세모달을 열 때마다 "목록엔 빈 값 → 상세 fetch로 처음
      // 채움" 과정을 거치는 동안 화면이 텅 빈 채로 몇 초씩 떠 있는다.
      // MGET 하나로 몰아서 선수 수만큼 명령을 안 쓰게 한다.
      const liveById = await kvMGetPlayers(academyOnly.map(p => p.id).concat(liveFirstTeam.map(p => p.id)));
      const liveFirstTeamFilled = liveFirstTeam.map(p => {
        const live = liveById[p.id];
        if(!live) return p;
        return Object.assign({}, p, {
          competitions: (live.competitions && Object.keys(live.competitions).length) ? live.competitions : p.competitions,
          traits: live.traits || p.traits,
          shotmap: (live.shotmap && live.shotmap.length) ? live.shotmap : p.shotmap,
          heatmap: (live.heatmap && live.heatmap.length) ? live.heatmap : p.heatmap,
          career: (live.career && live.career.length) ? live.career : p.career,
          // 계약만료/주사용발은 Fotmob 팀 API(1군 라이브 목록)엔 아예 없는
          // 값이라, 예전에 상세모달을 한 번이라도 열어봐서 KV에 남아있는
          // 경우에만 목록 카드 뱃지에 채울 수 있다 — 안 그러면 계약만료
          // 임박 뱃지가 "한 번도 안 열어본 선수는 영영 안 뜨는" 상태가 된다.
          contractEnd: live.contractEnd || p.contractEnd,
          preferredFoot: live.preferredFoot || p.preferredFoot,
        });
      });

      result = {
        rosterVersion: 3,
        squad: liveFirstTeamFilled.concat(academyOnly.map(p => {
          const live = liveById[p.id];
          if(live){
            p = Object.assign({}, p, {
              competitions: (live.competitions && Object.keys(live.competitions).length) ? live.competitions : p.competitions,
              traits: live.traits || p.traits,
              shotmap: (live.shotmap && live.shotmap.length) ? live.shotmap : p.shotmap,
              heatmap: (live.heatmap && live.heatmap.length) ? live.heatmap : p.heatmap,
              career: (live.career && live.career.length) ? live.career : p.career,
              youthCareer: (live.youthCareer && live.youthCareer.length) ? live.youthCareer : p.youthCareer,
            });
            // 실제 소속(Arsenal U21/U18) — 스냅샷엔 "아카데미"만 있어서, 상세모달이 처음엔 "Arsenal FC"로
            // 그렸다가 상세 응답이 오면 "Arsenal U21"로 바뀌었다. 한 번이라도 열린 선수는 KV에 프로필이
            // 있으니 목록에 실어 보내 처음부터 맞게 그린다. 유스팀 이름일 때만(출전 대회·나이로는
            // U21/U18이 구분되지 않아 추정은 하지 않는다 — 실측으로 둘 다 PL2·UYL에 17~18세가 섞여 있다).
            const lt = live.profile && live.profile.team;
            if(lt && /^Arsenal U\d\d$/.test(String(lt.name || '').trim())) p = Object.assign({}, p, {team: lt});
          }
          return p;
        }).map(p => ({
          ...(p.team ? {team: p.team} : {}),
          id:          p.id,
          fotmobId:    p.id,
          squadLevel:  p.squadLevel || 'first',
          squadLevels: p.squadLevels || [p.squadLevel || 'first'],
          name:        p.name,
          fullName:    p.name,
          nationality: p.nationality || '',
          posGroup:    p.posGroup || 'MF',
          position:    p.position || '',
          positionLabel: p.positionLabel || '',
          jersey:      p.jersey || '',
          age:         p.age || null,
          height:      p.height || '',
          preferredFoot: p.preferredFoot || '',
          contractEnd: p.contractEnd || null,
          marketValue: p.marketValue || null,
          goals:       p.stats?.goals?.value || 0,
          assists:     p.stats?.assists?.value || 0,
          appearances: p.stats?.matches_uppercase?.value || 0,
          starts:      p.stats?.player_started_matches?.value || 0,
          minutes:     p.stats?.minutes_played?.value || 0,
          yellowCards: p.stats?.yellow_cards?.value || 0,
          redCards:    p.stats?.red_cards?.value || 0,
          rating:      p.stats?.rating?.value || null,
          photo:       p.fotmobPhoto || `https://images.fotmob.com/image_resources/playerimages/${p.id}.png`,
          stats:       p.stats || {},
          traits:      p.traits || null,
          shotmap:     p.shotmap || [],
          heatmap:     p.heatmap || [],
          competitions: p.competitions || {},
          career:      p.career || [],
          // 유스 경력 — 시즌별 소속 표기에 쓴다(1군 경력만 보면 시즌 중간의 1군 등록 때문에
          // 그 시즌 내내 1군이었던 것처럼 보인다).
          youthCareer: p.youthCareer || [],
          season:      p.season || '',
          // 임대 나간 선수만 값이 있다(스크래퍼가 Fotmob primaryTeam.onLoan으로 판정) —
          // 카드의 "임대" 뱃지와 상세모달 소속 표기에 쓴다.
          loan:        p.loan || null,
        })))
      };
    } else if(type === 'playerDetail'){
      // 선수 상세모달(기록 탭) — 크론이 쌓은 시즌 합계(pa:agg: PL 전 선수 + 아스날 유럽대항전)와 아스날 슈팅
      // (pa:shots)로 만든다. 공격 레이더는 PL 기록으로 계산한다. 활동 히트맵은 경기별 구역 합계를 읽는다.
      // PitchAPI에는 계약·시장가치가 없다. 경력은 이번·직전 시즌의 확인된 출전 기록으로 구성한다.
      // 옛 Fotmob 숫자 id(아카데미 정적 스냅샷 등)는 KV에 남은 마지막 값으로만 답한다.
      const playerId = String(req.query.id || '');
      if(!playerId) throw new Error('id 파라미터 필요');
      const curName = currentSeason();
      const prevName = seasonBefore(curName);
      const seasonReq = String(req.query.season || '').trim();
      const requestedSeasonName = seasonReq === 'prev' ? prevName : (/^\d{4}\/\d{4}$/.test(seasonReq) ? seasonReq : '');
      const wantPrevSeason = !!requestedSeasonName && requestedSeasonName !== curName;
      if(!/^p_\w+$/.test(playerId)){
        const old = wantPrevSeason ? await kvGetPlayerSeason(playerId, requestedSeasonName) : await kvGetJSON('player:' + playerId);
        if(old) return res.json(Object.assign({}, old, {changedOther: false, changedTraits: false, fromCache: true}));
        res.setHeader('Cache-Control', 'no-store');
        return res.json({id: playerId, profile: null, season: requestedSeasonName || curName, seasons: [], competitions: {},
          shotmap: [], heatmap: [], traits: null, career: [], youthCareer: [], changedOther: false, changedTraits: false});
      }
      const seasonName_ = wantPrevSeason ? requestedSeasonName : curName;
      const bio = playerBio(playerId);
      const archivePromise = legacyPlayerArchive(playerId, curName, kvMGetJSON);
      if(wantPrevSeason && seasonName_ !== prevName){
        const archive = await archivePromise;
        const saved = archive.seasons[seasonName_];
        if(!saved) return res.status(404).json({error:'시즌 없음'});
        return res.json({id:playerId, season:seasonName_, src:'archive',
          competitions:saved.competitions, shotmap:saved.shotmap || [],
          heatmap:saved.heatmap || [], traits:saved.traits || null, archivedCareer:saved.career || []});
      }
      const [books, heat, archive, aggCur, aggPrev, traitBook, cached] = await Promise.all([
        recordBooks(), paKV(HEAT_KEY(seasonName_)), archivePromise, paKV(AGG_KEY(curName)),
        paKV(AGG_KEY(prevName)), paKV(TRAITS_KEY(seasonName_)),
        wantPrevSeason ? kvGetPlayerSeason(playerId, seasonName_) :
          (!nocache ? kvGetJSON('player:' + playerId) : null),
      ]);
      const heatmap = playerHeatmap(heat, playerId);
      const career = careerRows(books, playerId);
      const seasonAgg = wantPrevSeason ? aggPrev : aggCur;
      const traits = seasonAgg ? positionRadar(seasonAgg, traitBook, playerId) || attackingRadar(seasonAgg, playerId) : null;
      const available = new Set(Object.keys(archive.seasons));
      for(const [name, agg] of [[curName,aggCur],[prevName,aggPrev]]){
        if(agg?.pl?.[playerId] || agg?.euro?.[playerId]) available.add(name);
      }
      const seasons = [...available].sort().reverse().slice(0,5)
        .map(name => ({name, senior:true, youth:false}));
      if(wantPrevSeason && !seasonAgg?.pl?.[playerId] && !seasonAgg?.euro?.[playerId] && archive.seasons[seasonName_]){
        const saved = archive.seasons[seasonName_];
        return res.json({id:playerId, season:seasonName_, src:'archive', seasons,
          competitions:saved.competitions, shotmap:saved.shotmap || [],
          heatmap:saved.heatmap || [], traits:saved.traits || null, archivedCareer:saved.career || []});
      }
      if(cached?.schemaV===PLAYER_SEASON_SCHEMA && cached.src==='pa' && cached.season===seasonName_ && cached.competitions &&
        ![...available].some(name => !archive.seasons[name] && !cached.seasons?.some(row => row.name===name))){
        return res.json({...cached, seasons, career, heatmap, traits, preferredFoot:archive.preferredFoot,
          profile:{...cached.profile,...bio}, changedOther:false, changedTraits:false, fromCache:true});
      }
      const [shotsAll, prof, ucl] = await Promise.all([
        paKV(SHOTS_KEY(seasonName_)),
        paGet(`/players/${playerId}`, {ms:6000, ttlMs:6*3600000}).catch(() => null),
        leagueList(PA.UCL, seasonName_, {maxAgeMs:6*3600000}).catch(() => []),
      ]);
      const agg = (wantPrevSeason ? aggPrev : aggCur) || emptyAgg();
      const reg = (aggCur && aggCur.players && aggCur.players[playerId]) || (aggPrev && aggPrev.players && aggPrev.players[playerId]) || {};
      // 리그 전체 대비 백분위(90분 이상 뛴 선수 중) — Fotmob이 주던 percentileRank를 같은 합계로 계산한다
      const pool = Object.values(agg.pl || {}).filter(s => s.min >= 90);
      const pct = (val, me) => {
        if(me == null || !pool.length) return undefined;
        const vs = pool.map(val).filter(v => v != null);
        return Math.round(vs.filter(v => v < me).length / vs.length * 100);
      };
      const per90 = (s, k) => s.min ? s[k] / s.min * 90 : 0;
      const line = (title, s, k, fmt) => ({
        title, statValue: fmt === 'f' ? Math.round(s[k] * 100) / 100 : s[k], per90: Math.round(per90(s, k) * 100) / 100,
        percentileRank: pct(x => x[k], s[k]), percentileRankPer90: pct(x => per90(x, k), per90(s, k)),
        statFormat: fmt === 'f' ? 'fraction' : 'integer'});
      const compOf = (s, name, withPct) => {
        const gk = reg.pos === 0 || s.sv + s.gc > 0;
        const groups = [
          {title: 'Shooting', items: [line('Goals', s, 'g'), line('Expected goals (xG)', s, 'xg', 'f'), line('Shots', s, 'sh'), line('Shots on target', s, 'sot')]},
          {title: 'Passing', items: [line('Assists', s, 'as'), line('Expected assists (xA)', s, 'xa', 'f')]},
        ];
        if(gk) groups.push({title: 'Goalkeeping', items: [line('Saves', s, 'sv'), line('Goals conceded', s, 'gc'), line('Clean sheets', s, 'cs')]});
        groups.push({title: 'Discipline', items: [line('Yellow cards', s, 'yc'), line('Red cards', s, 'rc')]});
        if(!withPct) groups.forEach(g => g.items.forEach(it => { delete it.percentileRank; delete it.percentileRankPer90; }));
        return {
          name, appearances: s.app, starts: s.st, goals: s.g, assists: s.as, yellowCards: s.yc, redCards: s.rc,
          minutesPlayed: s.min, cleanSheets: s.cs, goalsConceded: s.gc,
          avgRating: s.rn ? Math.round(s.rs / s.rn * 100) / 100 : undefined,
          perfGroups: groups,
        };
      };
      const competitions = {};
      const plLine = (agg.pl || {})[playerId], euLine = (agg.euro || {})[playerId];
      if(plLine && (plLine.app || plLine.st)) competitions.PL = compOf(plLine, 'Premier League', true);
      if(euLine && (euLine.app || euLine.st)){
        const euCode = ucl.some(m => isOurs(m)) ? 'UCL' : 'UEL';
        competitions[euCode] = compOf(euLine, PA_COMP[euCode === 'UCL' ? PA.UCL : PA.UEL].name, false);
      }
      // 기존 슈팅 캐시에는 이미지가 없어 같은 시즌의 일정으로 보완한다.
      const teamId = reg.t || null;
      const pl = teamId ? await leagueList(PA.PL).catch(() => []) : [];
      const shots = (shotsAll || {})[playerId] || [];
      const crests = new Map();
      function addCrests(list){
        for(const m of list) for(const t of [m.h, m.a]) if(t.img) crests.set(t.id, t.img);
      }
      addCrests(pl);
      addCrests(ucl);
      const missing = s => (!s.hi && !crests.has(s.hid)) || (!s.ai && !crests.has(s.aid));
      if(wantPrevSeason && shots.some(s => s.comp === 'PL' && missing(s)))
        addCrests(await leagueList(PA.PL, seasonName_).catch(() => []));
      if(shots.some(s => s.comp === 'UEL' && missing(s)))
        addCrests(await leagueList(PA.UEL, seasonName_).catch(() => []));
      const shotmap = shots.map(s => ({
        comp: s.comp, x: s.x, y: s.y, min: s.min, shotType: s.type, situation: s.sit,
        event: s.og ? 'ownGoal' : /goal/i.test(s.ev) ? 'goal' : s.blk ? 'blocked' : s.on ? 'onTarget' : 'miss',
        ...(s.blk ? {endX: s.bx, endY: s.by} : {endX: 105, endY: s.gy}),
        xg: s.xg, xgot: s.xgot,
        match: {home: s.h, away: s.a, homeId: s.hid, awayId: s.aid,
          homeCrest: s.hi || crests.get(s.hid), awayCrest: s.ai || crests.get(s.aid), homeScore: s.hs, awayScore: s.as, date: s.d},
      }));
      const tm = pl.map(m => (m.h.id === teamId ? m.h : m.a.id === teamId ? m.a : null)).find(Boolean);
      const profile = {
        name: (prof && prof.name) || reg.n || '',
        age: bio.age ?? null,
        nationality: (prof && prof.country_code) || '',
        shirtNumber: prof && prof.shirt_number ? Number(prof.shirt_number) || null : (reg.num || null),
        heightCm: bio.heightCm ?? null, marketValue: '',
        position: POS4[posGroupOf(prof && prof.position_id) ?? reg.pos] || '',
        photo: (prof && prof.image_url) || reg.img || null,
        team: teamId ? {id: teamId, name: tm ? tm.n : '', crest: tm ? tm.img : null, color: null} : null,
        isArsenal: teamId === ARSENAL_TEAM_ID,
      };
      result = {
        id: playerId, src: 'pa', profile,
        season: seasonName_, seasons,
        preferredFoot: archive.preferredFoot, contractEnd: null,
        competitions, shotmap, heatmap, traits, youthCareer: [], career,
      };
      if(!Object.keys(competitions).length && !prof) throw new Error('선수 기록 없음');
      if(!wantPrevSeason){
        const prevResult = await kvGetJSON('player:' + playerId);
        const strip = c => JSON.stringify(c, (k, v) => (k === 'percentileRank' || k === 'percentileRankPer90') ? undefined : v);
        result.changedOther = !prevResult || prevResult.season !== curName ||
          JSON.stringify(prevResult.seasons) !== JSON.stringify(seasons) || strip(prevResult.competitions) !== strip(result.competitions)
          || JSON.stringify(prevResult.career) !== JSON.stringify(career)
          || JSON.stringify(prevResult.shotmap) !== JSON.stringify(result.shotmap);
        result.changedTraits = JSON.stringify(prevResult?.traits) !== JSON.stringify(result.traits);
        // 바뀌었을 때만 쓴다(같은 값을 열 때마다 다시 쓰지 않는다)
        if(result.changedOther || result.changedTraits || prevResult?.schemaV !== PLAYER_SEASON_SCHEMA || prevResult?.src !== 'pa') await kvSetPlayer(playerId, result);
      } else if(aggPrev && Object.keys(competitions).length){
        // 직전 시즌 합계가 다 쌓였을 때만 영구 저장(크론이 아직 채우는 중이면 반쪽이 굳는다)
        const prevList = await leagueList(PA.PL, prevName, {maxAgeMs: 30 * 86400000}).catch(() => []);
        const complete = aggPrev.recordsReady && prevList.length && prevList.filter(m => m.st === 'F').every(m => aggPrev.done[m.id]);
        if(complete){
          result.schemaV = PLAYER_SEASON_SCHEMA;
          await kvSetPlayerSeason(playerId, seasonName_, result, teamId === ARSENAL_TEAM_ID ? null : PLAYER_SEASON_TTL_OTHER);
        }
      }
    } else if(type === 'predict'){
      // 예정 경기 승부 예측 — 프론트(예정 경기 상세모달)가 두 팀의 Fotmob 팀
      // id와 그 경기 대회의 leagueId를 넘긴다. 리그 강도표(6시간)·팀 문맥(3시간)
      // 모두 KV 캐시라, 보통은 외부 호출 없이 KV만 읽고 끝난다.
      const homeId = req.query.home, awayId = req.query.away;
      if(!homeId || !awayId) throw new Error('home/away 파라미터 필요');
      // 대회 — PitchAPI 리그 id(l_…). 컵대회(ESPN 경기)는 id가 없어 PL 강도표로 본다(두 팀 다 PL이 대부분).
      const compLeagueId = /^l_\w+$/.test(String(req.query.league || '')) ? String(req.query.league) : PL_LEAGUE_ID;
      const predMatch = /^(m_\w+|\d{1,12})$/.test(String(req.query.match || '')) ? String(req.query.match) : '';
      // 아래에서 읽을 KV 키를 두 번의 MGET으로 미리 받는다(12회 → 3회, kvPrefetch 참고).
      // 두 번째는 다가오는 경기들의 결장자 — 어느 경기인지가 첫 번째 결과(nextm)에 있다.
      try {
        await kvPrefetch([`teamCtx:${homeId}`, `teamCtx:${awayId}`, `leagueStrength:${compLeagueId}`,
          ...(predMatch ? [UNAVAIL_KEY(predMatch)] : [])]);
      } catch(_){ /* 못 받으면 아래가 키마다 읽는다 */ }
      const [homeCtx, awayCtx] = await Promise.all([
        fetchTeamContext(homeId).catch(() => null),
        fetchTeamContext(awayId).catch(() => null),
      ]);
      // 대회 순위표 + 두 팀의 자국 리그 순위표(같은 리그면 한 번만 받는다).
      const leagueIds = [...new Set([
        compLeagueId,
        (homeCtx || {}).leagueId,
        (awayCtx || {}).leagueId,
      ].filter(Boolean))];
      const tables = {};
      (await Promise.all(leagueIds.map(id => fetchLeagueStrength(id).catch(() => null))))
        .forEach((t, i2) => { if(t) tables[leagueIds[i2]] = t; });

      // 킥오프 시각 — 휴식일·최근 2주 경기 수 계산에 쓴다(없으면 일정 변수 생략).
      const kickoffMs = req.query.date ? new Date(req.query.date).getTime() : null;
      // 결장자는 예상 선발 XI·부상자 카드와 같은 캐시를 본다 — 세 카드가 같은 모달에
      // 나란히 뜨는데 명단이 다르면 사용자가 어느 쪽을 믿어야 할지 알 수 없다.
      // 팀 문맥(ctx)은 팀 단위로 KV 캐시되므로 원본은 두고 사본에만 얹는다.
      let homeCtx2 = homeCtx, awayCtx2 = awayCtx;
      if(predMatch){
        try {
          const u = await fetchMatchUnavailableMerged(predMatch);
          homeCtx2 = ctxWithMatchUnavailable(homeCtx, (u.home || {}).out);
          awayCtx2 = ctxWithMatchUnavailable(awayCtx, (u.away || {}).out);
        } catch(_){ /* 못 받으면 기존 FPL/Fotmob 결장자만으로 계산한다 */ }
      }
      result = predictMatch({
        compStrength: tables[compLeagueId] || null,
        homeId, awayId,
        homeDom: tables[(homeCtx || {}).leagueId] || null,
        awayDom: tables[(awayCtx || {}).leagueId] || null,
        homeCtx: homeCtx2, awayCtx: awayCtx2,
        kickoffMs: Number.isFinite(kickoffMs) ? kickoffMs : null,
      });
      if(result.available){
        result.analysis = predictNarrative(result);
        // 확률 막대를 팀색으로 칠하는 데 쓴다 — 실패해도 프론트가 기본색으로 그린다.
        try {
          const colors = await fetchTeamColorsByMode([homeId, awayId]);
          if(colors[String(homeId)]) result.home.colors = colors[String(homeId)];
          if(colors[String(awayId)]) result.away.colors = colors[String(awayId)];
        } catch(_){}
        // AI 해설은 크론(api/preview_ai.js)이 미리 만들어 KV에 넣어둔다 — 여기선 읽기만
        // 한다. 없으면 없는 대로 두고, 프론트가 위 analysis(템플릿 문장)를 그대로 쓴다.
        try {
          let aiText = await kvGetRaw(predictAiKey(result));
          // 결장자·확률이 바뀌면 해시가 달라져 새 해설이 생기기 전까지 빈다 — 그 사이는
          // 직전 해설을 보여준다(포아송 템플릿보다 읽을 거리가 있다). 조금 낡은 값이라 표시만 달아둔다.
          if(!(typeof aiText === 'string' && aiText.trim())){
            const last = await kvGetRaw(`predAI:last:${result.home.id}:${result.away.id}`);
            if(typeof last === 'string' && last.trim()){ aiText = last; result.aiStale = true; }
          }
          // 표기 통일(아스널→아스날, 외데가르드→외데고르 등)은 번역과 같은 사전을 쓰고,
          // 저장할 때가 아니라 내보낼 때 적용한다 — 사전을 고치면 이미 만든 해설까지
          // 재생성 없이 바로 교정된다(번역 파이프라인과 같은 원칙).
          if(typeof aiText === 'string' && aiText.trim()) result.aiText = applyGlossary(aiText.trim());
          // 해설이 없거나 낡았고 킥오프가 24시간 안이면 크론에 "새로 만들어 줘" 표시를 남긴다 — 5분 크론은 이
          // 표시가 있을 때만 예측을 다시 계산한다(preview_ai.js flag). 같은 인스턴스에선 5분에 한 번만 쓴다.
          const koMs = req.query.date ? Date.parse(req.query.date) : NaN;
          if((!result.aiText || result.aiStale) && !req.query.cron && koMs - Date.now() > 0 && koMs - Date.now() < 24 * 3600 * 1000
            && Date.now() - _aiWantAt > 5 * 60 * 1000){
            _aiWantAt = Date.now();
            await kvSetJSON('predAI:want', 1, 3600);
          }
        } catch(e){ /* 해설 없음은 정상 동작 */ }
      }
    } else if(type === 'predxi'){
      // 예상 선발 XI — 프론트(가장 가까운 예정 경기 상세모달)가 경기 id(PitchAPI m_…, 컵대회는 ESPN 숫자)를 넘긴다.
      // ESPN 컵 경기는 PitchAPI에 없어서 두 팀 PitchAPI id(home/away — 일정이 이름으로 붙여 준다)로 계산한다.
      const predxiMatch = String(req.query.match || '');
      if(!/^(m_\w+|\d{1,12})$/.test(predxiMatch)) throw new Error('match 파라미터 필요');
      const teamQ = v => /^t_\w+$/.test(String(v || '')) ? String(v) : null;
      result = await buildPredictedXI(predxiMatch, {home: teamQ(req.query.home), away: teamQ(req.query.away)});
      // 못 만든 결과(대개 캐시가 빈 직후 한도·시간 초과)는 가장자리 캐시에 두지 않는다 — 두면 몇 분 동안 모두가 빈 카드를 본다
      if(!result.available) res.setHeader('Cache-Control', 'no-store');
    } else if(type === 'transfers'){
      // 이적시장 IN/OUT·루머 — Fotmob 팀 API·루머 엔드포인트에서 받던 값이라 PitchAPI로는 대체가 없다(사용자 지정:
      // 숨긴다). 응답 모양은 그대로 두고 빈 목록·창 없음으로 내려 화면이 이적시장 카드를 감춘다.
      result = {window: null, in: [], out: [], rumourIn: [], rumourOut: []};
    } else if(type === 'managerStats'){
      const coachId = String(req.query.id || '');
      if(!coachId) throw new Error('id 파라미터 필요');
      if(coachId === '24011'){
        // 선수 기록의 부분 합계와 분리해 FA컵·리그컵·커뮤니티 실드까지 포함한다.
        result = artetaStats((await kvGetJSON(ARTETA_KEY)) || {});
      } else {
        result = await kvGetJSON('mgrStats:last:' + coachId);
        if(!result) throw new Error('감독 기록 없음');
      }
    }

    if(!nocache && !noMemCache) setCache(cacheKey, result);
    return res.json(result);

  } catch(err){
    // 에러 응답은 CDN에 보관되면 안 된다(위에서 public 헤더를 먼저 붙여 두었다).
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({error: err.message});
  }
}

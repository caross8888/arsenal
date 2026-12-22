// api/match.js — ESPN 경기 상세
import { espnToMatch } from '../public/live/espn-match.js';
import { PA, PA_COMP, EURO_LEAGUES, paGet, leagueList, isOurs, currentSeason, posGroupOf, h2hFromLists, MS_KEY, kvGet as paKvGet } from './_pitch.js';
import { ownRatings } from './_rating.js';
const SLUG_MAP = {
  PL:  'eng.1',
  UCL: 'uefa.champions',
  EFL: 'eng.league_cup',
  FAC: 'eng.fa',
};

const cache = {};
const TTL = 5 * 60 * 1000;

// 종료된 경기의 상세는 다시는 안 바뀐다 — 메모리 캐시(5분, 인스턴스별)로는
// 같은 경기를 계속 다시 받게 되므로 KV에 사실상 영구 저장한다. 한 번 누가
// 열어본 경기는 이후 모든 사용자에게 스피너 없이 즉시 뜬다.
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
async function kvGet(key){
  if(!KV_URL || !KV_TOKEN) return null;
  try {
    const r = await fetch(KV_URL, {
      method:'POST',
      headers:{Authorization:`Bearer ${KV_TOKEN}`,'Content-Type':'application/json'},
      body: JSON.stringify(['GET', key]),
      signal: AbortSignal.timeout(5000),
    });
    if(!r.ok) return null;
    const {result} = await r.json();
    return result ? JSON.parse(result) : null;
  } catch(_){ return null; }
}
// 아스날 경기인지 — 보존 기간을 가르는 기준(아래 kvSet 주석 참고).
// id로 비교하지 않는다: 소스마다 번호 체계가 달라 엉뚱한 팀과 겹칠 수 있다(football.js의
// isArsenalTeam이 같은 이유로 이름을 쓴다). 동명 클럽(Arsenal de Sarandí, Arsenal Tula)을
// 거르려고 "Arsenal" 또는 "Arsenal U##"만 우리로 본다.
function isArsenalMatch(data){
  const ours = n => /^arsenal(\s+u\d+)?$/i.test(String(n || '').trim());
  return ours(data?.homeTeam?.name) || ours(data?.awayTeam?.name);
}

// 경기가 끝나고 하루가 지나면 평점·스탯이 확정된 것으로 보고 불변 취급한다.
// 진행 중 경기 — 라이브 상세는 보는 사람마다 30초마다 오므로 모두에게 같은 응답을 가장자리 캐시에 20초 둔다
// (데이터센터마다 20초에 한 번만 실제로 돈다). 브라우저는 매번 묻는다.
const LIVE_TTL = 20 * 1000, LIVE_CC = 'public, max-age=0, s-maxage=20';
const isLiveData = d => !!d && d.status === 'In Progress';
// 자체 평점도 못 낸 경기(선수 기록이 덜 온 경우) — 영구 보관하면 나중에 채워져도 빈 채로 굳는다. 6시간만 보관하고,
// 크론(_pitch.js syncSeason)이 평점을 채우면 KV의 match:{id}를 지운다.
const UNRATED_SEC = 6 * 60 * 60;
function missingRatings(d){
  if(!d || d.source !== 'pitchapi' || !d.players) return false;
  const all = [...(d.players.home || []), ...(d.players.away || [])];
  return all.length > 0 && !all.some(p => p.rating != null);
}
// 확정 전 종료 경기의 보관 시간 — 갓 끝났으면 10분, 하루 지났는데 평점만 없으면 6시간
function pendingSec(d){
  return missingRatings(d) && Date.now() - new Date(d.utcDate).getTime() > 24 * 60 * 60 * 1000 ? UNRATED_SEC : 600;
}
function setPending(res, d){
  const sec = pendingSec(d);
  res.setHeader('Cache-Control', `public, max-age=${sec}, s-maxage=${sec}`);
}
function isSettled(data){
  if(!data || data.status !== 'Full Time' || !data.utcDate || missingRatings(data)) return false;
  return Date.now() - new Date(data.utcDate).getTime() > 24 * 60 * 60 * 1000;
}
// 브라우저가 다시 요청조차 안 하게 만드는 헤더 — 불변 데이터에만 쓴다. s-maxage는 가장자리 캐시(cloudflare/worker.js)용 —
// 빠져 있으면 공유 캐시에 안 남아, 방문자마다 메인 화면이 미리 받는 지난 경기를 서버가 다시 읽었다(실측: 하루 KV GET 약 800회).
// 종료 직후(평점 확정 전)의 10분 캐시도 같은 이유로 s-maxage를 같이 붙인다.
function setImmutable(res){
  res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=2592000, immutable');
}

// ttlSec이 없으면 만료 없이 영구 저장
async function kvSet(key, data, ttlSec){
  if(!KV_URL || !KV_TOKEN) return;
  try {
    const cmd = ttlSec
      ? ['SET', key, JSON.stringify(data), 'EX', String(ttlSec)]
      : ['SET', key, JSON.stringify(data)];
    await fetch(KV_URL, {
      method:'POST',
      headers:{Authorization:`Bearer ${KV_TOKEN}`,'Content-Type':'application/json'},
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(5000),
    });
  } catch(_){}
}

// 날짜·양 팀 이름으로 ESPN 경기 id를 찾는다 — ESPN 폴백(옛 Fotmob id·FPL 일정)과 라이브 코멘트(ESPN만 준다)에 쓴다.
// FPL 팀 이름과 ESPN 표기가 다른 경우(정규화 후) — 한쪽을 상대 표기로도 비교한다.
const META_TEAM_ALIAS = {
  spurs: ['tottenham', 'tottenhamhotspur'],
  wolves: ['wolverhampton', 'wolverhamptonwanderers'],
  manutd: ['manchesterunited'],
  mancity: ['manchestercity'],
  nottmforest: ['nottinghamforest'],
  newcastle: ['newcastleunited'],
  westham: ['westhamunited'],
  brighton: ['brightonhovealbion'],
  leeds: ['leedsunited'],
};
async function resolveEspnIdFromMeta(dateISO, homeName, awayName){
  if(!dateISO || !homeName || !awayName) return null;
  const t = Date.parse(dateISO);
  if(!Number.isFinite(t)) return null;
  const norm = s => String(s||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().replace(/[^a-z]/g,'');
  // 각 팀을 "받아들일 수 있는 정규화 표기 집합"으로 — 별칭을 양방향으로 넣는다.
  const expand = raw => {
    const n = norm(raw);
    const set = new Set([n]);
    if(META_TEAM_ALIAS[n]) META_TEAM_ALIAS[n].forEach(a => set.add(a));
    for(const [k, vs] of Object.entries(META_TEAM_ALIAS)) if(vs.includes(n)) { set.add(k); vs.forEach(a => set.add(a)); }
    return set;
  };
  const want = [expand(homeName), expand(awayName)];
  if(want.some(s => s.size === 0 || [...s][0] === '')) return null;
  // 킥오프가 UTC 자정 근처면 ESPN 스코어보드의 날짜 버킷이 하루 어긋날 수 있어 전날·당일·다음날을 본다.
  const days = [...new Set([t - 86400000, t, t + 86400000].map(ms => new Date(ms).toISOString().slice(0,10).replace(/-/g,'')))];
  const namesOf = c => new Set([c.team?.shortDisplayName, c.team?.displayName, c.team?.name].map(norm).filter(Boolean));
  const hit = (wantSet, espnSet) => [...wantSet].some(n => espnSet.has(n));
  const loose = (wantSet, espnSet) => [...wantSet].some(n => [...espnSet].some(c => c === n || (c.length >= 4 && n.length >= 4 && (n.includes(c) || c.includes(n)))));
  for(const dateStr of days){
    let sj;
    try {
      const sr = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${dateStr}&limit=1000`,
        {headers: {'User-Agent':'Mozilla/5.0'}, signal: AbortSignal.timeout(8000)});
      if(!sr.ok) continue;
      sj = await sr.json();
    } catch(_){ continue; }
    const evs = (sj.events || []).map(e => ({id: e.id, cs: (e.competitions?.[0]?.competitors || []).map(namesOf)})).filter(e => e.cs.length === 2);
    for(const e of evs){ if(want.every(w => e.cs.some(set => hit(w, set)))) return e.id; }
    for(const e of evs){ if(want.every(w => e.cs.some(set => loose(w, set)))) return e.id; }
  }
  return null;
}

// ── 팀 스탯 라벨(PitchAPI /stats가 Fotmob과 같은 영문 제목을 준다) ─────────
// ESPN엔 없는 xG·큰 기회·박스 내 터치·선수 평점이 여기서 들어온다.
// 출력 모양은 아래 ESPN 경로와 동일하게 맞춘다 — 프론트가 둘을 구분하지 않도록.
const FM_STAT_LABEL = {
  'Ball possession':'점유율', 'Expected goals (xG)':'xG', 'Total shots':'슈팅',
  'Shots on target':'유효슈팅', 'Shots off target':'유효슈팅 외', 'Blocked shots':'막힌 슈팅',
  'Shots inside box':'박스 안 슈팅', 'Shots outside box':'박스 밖 슈팅', 'Hit woodwork':'골대 강타',
  'Touches in opposition box':'박스 내 터치', 'Big chances':'큰 기회', 'Big chances missed':'큰 기회 놓침',
  'Accurate passes':'정확한 패스', 'Passes':'패스', 'Own half':'자기 진영 패스', 'Opposition half':'상대 진영 패스',
  'Accurate long balls':'정확한 롱볼', 'Accurate crosses':'정확한 크로스', 'Throws':'스로인',
  'Offsides':'오프사이드', 'Corners':'코너킥', 'Fouls committed':'반칙',
  'Yellow cards':'경고', 'Red cards':'퇴장', 'Tackles':'태클', 'Interceptions':'인터셉트',
  'Blocks':'블록', 'Clearances':'클리어링', 'Keeper saves':'선방',
  'Duels won':'경합 승리', 'Ground duels won':'지상 경합', 'Aerial duels won':'공중 경합',
  'Successful dribbles':'드리블 성공', 'xG open play':'xG(오픈플레이)', 'xG set play':'xG(세트피스)',
  'xG non-penalty':'xG(PK 제외)', 'xG on target (xGOT)':'xGOT',
  'Distance covered':'활동량', 'Walking distance':'걷기 거리', 'Running distance':'러닝 거리',
  'Sprinting distance':'스프린트 거리', 'Number of sprints':'스프린트 횟수',
};
const FM_GROUP_LABEL = {
  'Top stats':'주요 스탯', 'Shots':'슈팅', 'Expected goals (xG)':'기대 득점',
  'Passes':'패스', 'Defence':'수비', 'Duels':'경합', 'Discipline':'징계',
  'Physical performance':'활동량',
};
// 값이 낮을수록 좋은 항목(반칙·카드류)만 별도 표기 — 나머지는 높은 쪽이 우세
const FM_LOWER_IS_BETTER = new Set(['반칙','경고','퇴장','큰 기회 놓침']);
// 많고 적음으로 우열을 따질 수 없는 항목 — 걷기 거리는 많으면 덜 뛰었다는 뜻도
// 되고 경기 전개에 따라 달라져서, 어느 쪽도 강조하지 않는다(사용자 지정).
const FM_NO_WINNER = new Set(['걷기 거리']);
const FM_POS_BY_ID = {0:'GK', 1:'DF', 2:'MF', 3:'FW'};
// 거리 항목은 미터로 온다(팀 합계 116576 = 116.6km) — 그대로 두면 숫자가 의미
// 없으니 km로 환산해서 보여준다.
const FM_DISTANCE_LABELS = new Set(['활동량','걷기 거리','러닝 거리','스프린트 거리']);
const fmFormatStat = (label, v) => FM_DISTANCE_LABELS.has(label) && !isNaN(parseFloat(v))
  ? (parseFloat(v)/1000).toFixed(1)+'km'
  : String(v);

function fmStatWinner(label, hv, av){
  const num = v => parseFloat(String(v).replace('%','').replace(/[()]/g,' ').trim().split(' ')[0]);
  const h = num(hv), a = num(av);
  if(isNaN(h) || isNaN(a) || h === a || FM_NO_WINNER.has(label)) return null;
  return FM_LOWER_IS_BETTER.has(label) ? (h < a ? 'home' : 'away') : (h > a ? 'home' : 'away');
}

// ── PitchAPI 경기 상세(m_… id) ────────────────────────────────────────────
// Fotmob matchDetails 한 번에 들어 있던 것을 PitchAPI 7개 엔드포인트로 모은다(정보·팀 스탯·선수·라인업·이벤트·
// 모멘텀·상대전적 — 예정 경기는 정보·라인업·상대전적만). 팀 스탯 제목·키가 Fotmob과 같아서 FM_STAT_LABEL을
// 그대로 쓴다. 팀 색은 PitchAPI에 없어 null(화면 기본색). 최근 폼은 리그 경기 목록(PL·유럽대항전)에서 만든다.
const PA_STAT = (p, key) => {
  for(const g of (p?.stats || [])) for(const [title, v] of Object.entries(g.stats || {})) if(v && (v.key === key || title === key)) return v.stat?.value;
  return undefined;
};
const PA_STATUS = {not_started: 'Scheduled', started: 'In Progress', finished: 'Full Time'};
async function formFromLists(teamIds, beforeIso){
  const lgs = [PA.PL, ...EURO_LEAGUES];
  const lists = await Promise.all(lgs.map(lg => leagueList(lg, currentSeason(), {maxAgeMs: 30 * 60 * 1000}).catch(() => [])));
  const before = beforeIso ? Date.parse(beforeIso) : Date.now();
  return teamIds.map(tid => {
    const ms = [];
    lists.forEach((l, i) => l.forEach(m => { if(m.st === 'F' && isOurs(m, tid.id) && Date.parse(m.t) < before) ms.push({m, lg: lgs[i]}); }));
    ms.sort((a, b) => Date.parse(a.m.t) - Date.parse(b.m.t));
    const events = ms.slice(-5).map(({m, lg}) => {
      const home = m.h.id === tid.id, gf = home ? m.sh : m.sa, ga = home ? m.sa : m.sh;
      const opp = home ? m.a : m.h;
      return {date: m.t, opponent: {name: opp.n, crest: opp.img || null}, isHome: home,
        score: `${m.sh}-${m.sa}`, result: gf > ga ? 'W' : gf < ga ? 'L' : 'D', competition: PA_COMP[lg].name};
    });
    return events.length ? {teamId: tid.id, teamName: tid.name, events} : null;
  }).filter(Boolean);
}
async function buildFromPitch(matchId){
  const info = await paGet(`/matches/${matchId}`, {ms: 8000});
  if(!info || !info.home_team) return null;
  const status = PA_STATUS[info.status] || 'Scheduled';
  const played = status !== 'Scheduled';
  const opt = p => paGet(p, {ms: 8000}).catch(() => null);
  const [st, pl, lu, ev, mo, h2h0, ms] = await Promise.all([
    played ? opt(`/matches/${matchId}/stats`) : null,
    played ? opt(`/matches/${matchId}/players`) : null,
    opt(`/matches/${matchId}/lineups`),
    played ? opt(`/matches/${matchId}/events`) : null,
    played ? opt(`/matches/${matchId}/momentum`) : null,
    opt(`/matches/${matchId}/h2h`),
    status === 'Full Time' ? paKvGet(MS_KEY(matchId)) : null,
  ]);
  let h2hRaw = h2h0;
  const mkTeam = (t, score) => ({id: t.id, name: t.name || '', crest: t.image_url || null,
    score: played && typeof score === 'number' ? score : null, stats: {}, color: null, alternateColor: null});
  const home = mkTeam(info.home_team, info.score_home), away = mkTeam(info.away_team, info.score_away);
  const sideOf = tid => tid === home.id ? 'home' : 'away';

  // ── 팀 스탯 ──
  const teamStats = [];
  const allPeriod = ((st && st.periods) || []).find(p => p.period === 'All') || ((st && st.periods) || [])[0];
  for(const grp of ((allPeriod && allPeriod.groups) || [])){
    const cat = FM_GROUP_LABEL[grp.group_name] || grp.group_name || '';
    for(const it of (grp.items || [])){
      const hv = it.home, av = it.away;
      if(hv == null || av == null) continue;
      const label = FM_STAT_LABEL[it.title] || it.title;
      if(!label || home.stats[label] != null) continue;   // 주요 스탯과 그룹에 같은 항목이 두 번 온다
      const hs = fmFormatStat(label, hv), as_ = fmFormatStat(label, av);
      teamStats.push({label, cat, home: hs, away: as_, better: fmStatWinner(label, hv, av)});
      home.stats[label] = hs; away.stats[label] = as_;
    }
  }

  // ── 이벤트(골/퇴장)·교체·카드 ──
  const evs = (ev && ev.events) || [];
  const minuteOf = e => `${e.minute}${e.minute_added ? '+' + e.minute_added : ''}'`;
  const isShootout = e => /penalt|shoot/i.test(String(e.period || ''));
  const events = [], cards = {}, swap = {}, subMin = {};
  const shirt = {};
  for(const s of ['home', 'away']) for(const p of [...((lu && lu[s] && lu[s].starters) || []), ...((lu && lu[s] && lu[s].subs) || [])]) shirt[p.player_id] = p.shirt_number;
  for(const e of evs){
    const t = String(e.event_type || ''), pid = e.player && e.player.id;
    if(isShootout(e)) continue;
    if(t === 'goal' || t === 'owngoal' || /^goal/.test(t)){
      events.push({minute: minuteOf(e), type: e.is_own_goal ? 'own_goal' : e.is_penalty ? 'pen_goal' : 'goal',
        player: (e.player && e.player.name) || '', homeAway: sideOf(e.team_id)});
    } else if(/red/i.test(t)){
      events.push({minute: minuteOf(e), type: 'red_card', player: (e.player && e.player.name) || '', homeAway: sideOf(e.team_id)});
    }
    if(pid && /yellow|red/i.test(t)){
      const c = cards[pid] = cards[pid] || {yellow: 0, red: 0};
      if(/red/i.test(t)) c.red++; else c.yellow++;
    }
    if(t === 'substitution' && pid && e.sub_in_player){
      const inId = e.sub_in_player.id;
      const mk = (id, name) => ({name, jersey: shirt[id] != null ? String(shirt[id]) : ''});
      swap[pid] = mk(inId, e.sub_in_player.name); swap[inId] = mk(pid, e.player.name);
      subMin[pid] = {out: minuteOf(e)}; subMin[inId] = {in: minuteOf(e)};
    }
  }
  // 승부차기 — 이벤트의 period로 구분(PitchAPI 표기 미확인: 없으면 null)
  const kicks = evs.filter(isShootout);
  const shootout = kicks.length ? {
    score: null,
    kicks: kicks.map(e => ({side: sideOf(e.team_id), player: (e.player && e.player.name) || '', scored: /goal/i.test(e.event_type) && !/miss/i.test(e.event_type), score: null})),
  } : null;

  // ── 선수 ──
  const psById = {};
  (Array.isArray(pl) ? pl : []).forEach(r => { if(r.player) psById[r.player.id] = r; });
  // 평점: 원본 → 크론이 저장해 둔 경기 요약(2026-12-19까지는 실제 평점) → 자체 평점. 진행 중엔 자체 평점을 내지 않는다.
  let kept = {}, ownRated = false;
  if(status === 'Full Time' && !Object.values(psById).some(r => PA_STAT(r, 'rating_title') != null)){
    for(const p of (ms && ms.ps) || []) if(p.r != null) kept[p.id] = p.r;
    ownRated = !!(ms && ms.own);
    if(!Object.keys(kept).length){
      const pos = {}, start = {};
      for(const s of ['home', 'away']) for(const [k, on] of [['starters', 1], ['subs', 0]]) for(const p of ((lu && lu[s] && lu[s][k]) || [])){ pos[p.player_id] = posGroupOf(p.position_id); start[p.player_id] = on; }
      kept = ownRatings(pl, (id, t) => { const h = t === home.id; return {pos: pos[id], st: start[id], yc: (cards[id] || {}).yellow, rc: (cards[id] || {}).red,
        gf: h ? home.score : away.score, ga: h ? away.score : home.score}; });
      ownRated = Object.keys(kept).length > 0;
    }
  }
  const mapPlayer = (p, starter) => {
    const ps = psById[p.player_id];
    const sm = subMin[p.player_id] || {};
    const pg = posGroupOf(p.position_id);
    return {
      name: p.name, jersey: p.shirt_number != null ? String(p.shirt_number) : '',
      position: pg != null ? ['GK', 'DF', 'MF', 'FW'][pg] : '',
      starter, formationPlace: null,
      // 세로 피치 좌표 — pitch_x는 깊이(GK 0.1 → FW 0.87), pitch_y는 가로(오른쪽 0.88 → 왼쪽 0.13)
      layout: starter && (p.pitch_x || p.pitch_y) ? {x: 1 - p.pitch_y, y: p.pitch_x} : null,
      rating: PA_STAT(ps, 'rating_title') ?? kept[p.player_id] ?? null,
      ...(ownRated && kept[p.player_id] != null ? {ratingOwn: true} : {}),
      subbedOut: !!sm.out, subbedIn: !!sm.in, subTime: sm.in || sm.out || null,
      subFor: swap[p.player_id] || null,
      stats: {
        goals: PA_STAT(ps, 'goals'), assists: PA_STAT(ps, 'assists'),
        shots: PA_STAT(ps, 'total_shots'), shotsOnTarget: PA_STAT(ps, 'ShotsOnTarget'),
        fouls: PA_STAT(ps, 'fouls'),
        yellowCards: cards[p.player_id]?.yellow, redCards: cards[p.player_id]?.red,
      },
    };
  };
  const side = s => {
    const t = (lu && lu[s]) || {};
    return [...(t.starters || []).map(p => mapPlayer(p, true)), ...(t.subs || []).map(p => mapPlayer(p, false))].filter(p => p.name);
  };
  const players = {home: side('home'), away: side('away'),
    homeFormation: (lu && lu.home && lu.home.formation) || '', awayFormation: (lu && lu.away && lu.away.formation) || ''};

  // ── 상대 전적(두 팀 기준 통산 + 최근 5경기) ──
  // PitchAPI /h2h는 끝난 경기에만 값이 있어서, 비면 리그 목록(이번·직전 시즌)으로 만든다
  if(!h2hRaw || !h2hRaw.total_matches) h2hRaw = await h2hFromLists(home.id, away.id, info.time_utc, {archive: !played}).catch(() => h2hRaw);
  const rec = ((h2hRaw && h2hRaw.recent_matches) || []).filter(m => m.finished && m.score_home != null && m.score_away != null &&
      Date.parse(m.time_utc) < (Date.parse(info.time_utc) || Date.now()))
    .sort((a,b) => Date.parse(b.time_utc) - Date.parse(a.time_utc)).slice(0, 5);
  const crestOf = t => (t && (t.id === home.id ? home.crest : t.id === away.id ? away.crest : t.image_url)) || null;
  const h2h = rec.length ? {
    summary: h2hRaw.total_matches ? `${h2hRaw.home_wins}승 ${h2hRaw.draws}무 ${h2hRaw.away_wins}패` : '',
    seriesScore: '',
    events: rec.map(m => ({
      date: m.time_utc,
      homeTeam: {id: m.home.id, name: m.home.name, crest: crestOf(m.home)},
      awayTeam: {id: m.away.id, name: m.away.name, crest: crestOf(m.away)},
      homeScore: m.score_home ?? null, awayScore: m.score_away ?? null,
    })),
  } : null;

  const recentForm = await formFromLists([{id: home.id, name: home.name}, {id: away.id, name: away.name}], info.time_utc).catch(() => []);
  const momentum = mo && Array.isArray(mo.points) && mo.points.length ? mo.points.map(d => ({minute: d.minute, value: d.value})) : null;
  return {
    eventId: String(matchId), source: 'pitchapi',
    utcDate: info.time_utc || null,
    momentum, shootout,
    venue: info.stadium || null, referee: info.referee || null, attendance: null,
    homeTeam: home, awayTeam: away,
    teamStats, events, commentary: [], players, h2h, recentForm,
    status,
  };
}

// Fotmob은 텍스트 중계를 공개 API로 주지 않는다(라이브 경기에서도 liveticker가
// 비어 있고, 실제 데이터가 있는 S3 경로는 403). 그래서 코멘터리만 ESPN에서
// 따로 가져온다 — 라이브 경기의 "코멘트" 탭을 열 때만 호출된다.
async function fetchEspnCommentary(eventId, meta = {}){
  let espnId = /^\d{9,}$/.test(String(eventId)) ? String(eventId) : null;
  if(!espnId && /^m_/.test(String(eventId))){
    // PitchAPI 경기 → 날짜·팀 이름(경기 정보, 메모리 10분)으로 ESPN 경기를 찾는다
    const info = await paGet(`/matches/${eventId}`, {ms: 6000, ttlMs: 10 * 60 * 1000}).catch(() => null);
    if(info) meta = {date: info.time_utc, h: info.home_team?.name, a: info.away_team?.name};
  }
  if(!espnId) espnId = await resolveEspnIdFromMeta(meta.date, meta.h, meta.a).catch(() => null);
  if(!espnId) return [];
  for(const s of Object.values(SLUG_MAP)){
    try {
      const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${s}/summary?event=${espnId}`,
        {headers: {'User-Agent':'Mozilla/5.0'}, signal: AbortSignal.timeout(7000)});
      if(!r.ok) continue;
      const raw = await r.json();
      if(!raw?.commentary) continue;
      const comp = raw.header?.competitions?.[0];
      const teamNameToSide = {};
      for(const c of (comp?.competitors || [])){
        const nm = c.team?.displayName || c.team?.name;
        if(nm) teamNameToSide[nm] = c.homeAway;
      }
      return raw.commentary
        .filter(c => c.text)
        .map(c => ({
          minute: c.play?.clock?.displayValue || c.time?.displayValue || null,
          text: c.text,
          homeAway: c.play?.team?.displayName ? (teamNameToSide[c.play.team.displayName] || null) : null,
        }))
        .reverse();
    } catch(_){}
  }
  return [];
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json');

  const { id: eventId, slug } = req.query;
  if (!eventId) return res.status(400).json({ error: 'event id required' });
  // Fotmob 없이 ESPN id를 환산하기 위한 메타(리더보드 라운드=FPL 일정이 넘긴다): 날짜·양 팀 이름.
  const metaDate = req.query.date || null, metaHome = req.query.h || null, metaAway = req.query.a || null;

  // 코멘터리만 따로 (라이브 경기 "코멘트" 탭 전용, 지연 로드)
  if (req.query.commentary) {
    const ck = `commentary:${eventId}`;
    if (cache[ck] && Date.now() - cache[ck].ts < 60 * 1000) return res.json(cache[ck].data);
    const commentary = await fetchEspnCommentary(eventId, {date: metaDate, h: metaHome, a: metaAway});
    const payload = { commentary };
    cache[ck] = { data: payload, ts: Date.now() };
    return res.json(payload);
  }

  const cacheKey = eventId;
  // 진행 중 경기는 메모리 20초만 — 5분 그대로 두면 30초마다 받는 라이브 상세가 같은 인스턴스에선 최대 5분 같은 값이었다
  const memTtl = cache[cacheKey] && isLiveData(cache[cacheKey].data) ? LIVE_TTL : TTL;
  if (cache[cacheKey] && Date.now() - cache[cacheKey].ts < memTtl) {
    // 메모리 캐시로 답할 때도 KV·Fotmob 경로와 같은 브라우저 캐시 헤더를 붙인다. 빠뜨렸을 땐
    // 인스턴스가 따뜻할수록(=자주 쓰일수록) 헤더 없는 응답이 나가서, 메인 화면이 미리 받는
    // 지난 8경기가 브라우저에 안 남고 방문할 때마다 다시 요청됐다(실측: 새로고침마다 match 8건+).
    const hit = cache[cacheKey].data;
    if (isSettled(hit)) setImmutable(res);
    else if (hit && hit.status === 'Full Time') setPending(res, hit);
    else if (isLiveData(hit)) res.setHeader('Cache-Control', LIVE_CC);
    return res.json(hit);
  }

  try {
    // 종료 경기는 KV에 영구 보관되어 있으면 그대로 — 원본을 아예 안 부른다.
    const kvHit = await kvGet(`match:${eventId}`);
    // 옛 Fotmob 캐시(승부차기 필드 없음·거리 라벨 미번역)는 예전엔 Fotmob에서 다시 받아 덮어썼지만, 이제 Fotmob을
    // 못 부르므로 있는 그대로 쓴다(빈 것보다 낫다).
    const kvStale = false;
    if (kvHit && !kvStale) {
      cache[cacheKey] = { data: kvHit, ts: Date.now() };
      if (isSettled(kvHit)) setImmutable(res);
      else if (kvHit.status === 'Full Time') setPending(res, kvHit);
      return res.json(kvHit);
    }

    // PitchAPI 경기(m_…) — 실패하면 아래 ESPN 경로로 흘러간다(폴백, 날짜·팀 이름 메타로 찾는다).
    // 옛 Fotmob 숫자 id는 위 KV(match:{Fotmob id}, 지우지 않는다)에 있으면 그걸로, 없으면 ESPN으로 간다.
    if (/^m_\w+$/.test(String(eventId))) try {
      const fm = await buildFromPitch(eventId);
      if (fm) {
        cache[cacheKey] = { data: fm, ts: Date.now() };
        // 종료 경기만 KV에 보관하되, 끝난 직후에는 선수 평점·스탯이 아직
        // 확정 전이라 그대로 굳히면 미완성 데이터가 영구히 남는다. 하루가
        // 지난 경기만 영구 저장하고, 갓 끝난 경기는 1시간짜리로 둔다.
        if (fm.status === 'Full Time') {
          const settled = isSettled(fm);
          // 보존 기간은 "우리 경기냐"로 갈린다. 아스날 경기는 최근 결과 브라우저에서 과거
          // 시즌까지 다시 열 수 있으니 영구. 타팀 경기는 리더보드 라운드 패널에서만 닿는데
          // 그 패널이 이번 시즌만 보여줘서 다음 시즌이면 진입점이 사라진다 — 1년이면 충분하다.
          await kvSet(`match:${eventId}`, fm,
            settled ? (isArsenalMatch(fm) ? null : 365 * 24 * 60 * 60) : Math.max(60 * 60, pendingSec(fm)));
          // 확정 전(종료 24시간 이내)이라도 스코어는 안 바뀌고 평점만 미세
          // 조정되므로, 브라우저엔 10분짜리 캐시를 준다 — 영구 저장은 막되
          // 다시 열 때 스피너는 안 뜨게.
          if (settled) setImmutable(res);
          else setPending(res, fm);
        } else if (isLiveData(fm)) res.setHeader('Cache-Control', LIVE_CC);
        return res.json(fm);
      }
    } catch (_) {}

    let raw = null;
    let espnId = eventId;
    const slugsToTry = slug ? [slug] : Object.values(SLUG_MAP);
    for (const s of slugsToTry) {
      try {
        const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${s}/summary?event=${espnId}`;
        const r = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(7000),
        });
        if (!r.ok) continue;
        const data = await r.json();
        if (data && (data.header || data.boxscore || data.plays)) { raw = data; break; }
      } catch (_) {}
    }
    // ESPN id로 못 찾았으면 호출자가 넘긴 날짜·팀명 메타로 ESPN에서 찾아 한 번 더 시도한다.
    if (!raw) {
      let resolved = null;
      try { resolved = await resolveEspnIdFromMeta(metaDate, metaHome, metaAway); } catch (_) {}
      if (resolved) {
        espnId = resolved;
        for (const s of slugsToTry) {
          try {
            const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${s}/summary?event=${espnId}`, {
              headers: { 'User-Agent': 'Mozilla/5.0' },
              signal: AbortSignal.timeout(7000),
            });
            if (!r.ok) continue;
            const data = await r.json();
            if (data && (data.header || data.boxscore || data.plays)) { raw = data; break; }
          } catch (_) {}
        }
      }
    }
    if (!raw) return res.status(404).json({ error: 'match not found - tried slugs: ' + slugsToTry.join(',') + ' for event: ' + eventId });

    // ESPN summary → 화면 모양 변환은 브라우저와 같이 쓴다(라이브 상세를 브라우저가 ESPN에서 바로 받을 때)
    const result = espnToMatch(raw, eventId);

    cache[cacheKey] = { data: result, ts: Date.now() };
    return res.json(result);

  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

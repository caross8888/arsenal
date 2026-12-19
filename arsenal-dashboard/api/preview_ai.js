// api/preview_ai.js — 다가오는 경기의 AI 해설을 미리 만들어 두는 크론
//
// vercel.json의 crons가 하루 두 번 부른다(06시·23시, 한국시간). 무료 플랜은 크론 하나당
// 하루 1회가 상한이라, 같은 엔드포인트를 가리키는 항목을 두 개 둔다(프로젝트당 100개까지 허용).
// 시각은 실측으로 정했다 — 부상 소식은 한국시간 저녁~밤(18~23시)에 가장 많고(최근 1주 기준 18건 중 7건,
// 단일 최다는 22시), 오전 6~11시가 가장 한산하다(2건). 영국 근무시간이 한국시간 17~02시이기 때문.
// 크론은 ±59분 오차가 있어서 23시 크론은 23:00~23:59 사이에 돌고, 22시대 소식까지 받아간다. 모달을 열 때 생성하면 그 경기를 처음 여는
// 사람이 매번 1~3초를 기다리는데, 이 앱은 사용자가 사실상 한 명이라 "처음 여는 사람"이
// 늘 본인이다. 그래서 미리 만들어 KV에 넣어두고, 모달은 읽기만 한다.
//
// 키(predAI:*)에는 생성에 쓴 수치의 해시가 같이 들어간다 — 부상자나 일정이 바뀌어
// 예측 숫자가 달라지면 해시가 달라져서 다음 크론 때 자연히 다시 만들어진다.
//
// 삭제는 안 하지만 외부 API(Gemini) 할당량을 쓰는 엔드포인트라 maintenance.js와
// 같은 기준으로 CRON_SECRET을 요구한다(미설정이면 거부).

import { paGet, h2hFromLists } from './_pitch.js';
import { generatePreview, AI_ENABLED, aiCandidates } from './_ai.js';
import { predictAiKey } from './_predict.js';
import footballHandler from './football.js';

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const AI_TTL_SEC = 14 * 24 * 60 * 60;   // 경기가 지나면 쓸모없다
// 가장 가까운 두 경기만 만든다 — 화면에도 그 두 경기에만 예측 카드가 뜬다(index.html의
// _predictMatchIds). 그 뒤 경기는 사이에 치를 경기 결과·부상에 따라 변수가 너무 많다
// (사용자 지정). 날짜 기준(예: 10일 안)이 아니라 개수 기준인 이유: A매치 휴식기엔 다음
// 경기가 18일 뒤라 날짜로 자르면 대상이 0건이 됐다(실측).
const PREVIEW_MATCHES = 2;
const RUN_LOG_KEY = 'predAI:_lastrun';
const WANT_KEY = 'predAI:want';   // "해설을 새로 만들어 줘" 표시 — football.js predict가 남긴다
// Vercel·Cloudflare 크론이 같은 키를 덮어써 어느 쪽이 돌았는지 구분이 안 됐다 — 사이트별 키에도 남긴다.
const SITE = process.env.VERCEL ? 'vercel' : 'cf';
async function saveRunLog(rec){
  const v = JSON.stringify({site: SITE, ...rec}), ex = String(30 * 24 * 60 * 60);
  await kv('SET', RUN_LOG_KEY, v, 'EX', ex);
  await kv('SET', `${RUN_LOG_KEY}:${SITE}`, v, 'EX', ex);
}
// 해시 없는 폴백 키 — 같은 대진의 가장 최근 해설을 한 벌 든다.
const lastKey = p => `predAI:last:${p.home.id}:${p.away.id}`;

// football.js를 HTTP로 다시 부르지 않고 함수로 직접 호출한다.
// 처음엔 `https://${req.headers.host}/api/football`로 자기 자신을 불렀는데, 크론이
// 배포 URL(arsenal-xxxx.vercel.app)에서 돌면 그 호스트는 Deployment Protection이
// 걸려 있어서 JSON 대신 로그인 페이지가 돌아온다 → 파싱 실패 → 500(실측).
// 직접 호출하면 인증도, 네트워크 왕복도, 자기 자신에 대한 부하도 없다.
async function callFootball(query){
  let payload = null;
  const res = {
    setHeader(){}, status(){ return this; },
    json(d){ payload = d; return this; },
  };
  await footballHandler({query, headers: {}}, res);
  return payload;
}

// 맞대결 — PitchAPI 경기 상대전적(/matches/{id}/h2h: 통산 홈팀 승·무·원정팀 승 + 최근 경기). 예측 계산엔 안 쓰는
// 값이라 크론에서만 가져와 해설 재료로 붙인다. 실패하거나 PitchAPI 경기가 아니면(ESPN 컵 경기) 맞대결 없이 만든다.
// summary는 Fotmob 시절과 같은 [홈팀 승, 무, 원정팀 승] 모양.
async function fetchH2H(matchId, homeId, awayId, kickoff){
  if(!/^m_\w+$/.test(String(matchId))) return null;
  try {
    let h = await paGet(`/matches/${matchId}/h2h`, {ms: 8000}).catch(() => null);
    // 예정 경기 응답이 비면 이전 종료 경기의 맞대결을 우선 보강한다.
    if(!h?.total_matches) h = await h2hFromLists(homeId, awayId, kickoff, {archive:true});
    if(!h || !h.total_matches) return null;
    const matches = (h.recent_matches || [])
      .filter(m => m.finished && m.score_home != null && m.score_away != null &&
        Date.parse(m.time_utc) < (Date.parse(kickoff) || Date.now()))
      .sort((a,b) => Date.parse(b.time_utc) - Date.parse(a.time_utc))
      .slice(0, 3)
      .map(m => ({
        year: new Date(m.time_utc).getUTCFullYear(),
        home: (m.home || {}).name || '', away: (m.away || {}).name || '',
        score: `${m.score_home}-${m.score_away}`,
      }));
    return {summary: [h.home_wins || 0, h.draws || 0, h.away_wins || 0], matches};
  } catch(e){ return null; }
}

async function kv(...args){
  const r = await fetch(KV_URL, {
    method: 'POST',
    headers: {Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if(j.error) throw new Error(`KV ${args[0]}: ${j.error}`);
  return j.result;
}

export default async function handler(req, res){
  // on=1은 화면이 "해설이 낡았다"를 발견했을 때 던지는 즉시 생성 요청이다. 크론은 한 시간에
  // 한 번뿐이라 그 사이 결장자가 바뀌면 최대 한 시간 동안 옛 해설이 걸려 있었다.
  // 비밀키를 안 받지만 안전하다 — (1) 생성 대상은 크론과 똑같이 "가장 가까운 두 경기"뿐이고,
  // (2) 그 경기의 현재 해시에 해설이 이미 있으면 아무것도 안 하며, (3) 키마다 잠금을 걸어
  // 동시에 여러 명이 열어도 제미나이는 한 번만 부른다. 즉 어차피 일어날 생성 한 번을
  // 앞당기는 것 외에는 아무것도 못 한다.
  const onDemand = req.query.on === '1';
  const secret = process.env.CRON_SECRET;
  if(!onDemand){
    if(!secret) return res.status(503).json({error: 'CRON_SECRET 미설정'});
    if(req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({error: 'unauthorized'});
  }
  if(!KV_URL || !KV_TOKEN) return res.status(503).json({error: 'KV 자격증명 없음'});
  if(!AI_ENABLED) return res.status(503).json({error: 'GEMINI_API_KEY 미설정'});
  res.setHeader('Cache-Control', 'no-store');

  const dry = !!req.query.dry;
  const report = {checked: 0, generated: 0, cached: 0, failed: 0, matches: []};

  // flag=1은 "요청 표시가 있을 때만" — 매시 정각 외의 5분 크론이 경기 24시간 안일 때 이렇게 부른다
  // (cloudflare/worker.js). 표시는 승부 예측이 해설이 낡은 걸 발견했을 때 남긴다(football.js predict).
  // 표시 확인은 GET 1회라, 바뀐 게 없으면 예측 계산(KV 9회)을 하지 않는다.
  if(req.query.flag === '1' && !dry){
    if(!await kv('GET', WANT_KEY)) return res.json({skip: '요청 표시 없음'});
    await kv('DEL', WANT_KEY);   // 먼저 지운다 — 생성 중에 새로 바뀌면 다음 크론이 다시 받는다
    report.flagged = true;
  }

  try {
    const fx = await callFootball({type: 'fixtures'});
    const now = Date.now();
    // 킥오프가 아직 안 온 경기만(진행 중인 경기는 제외). 연기·취소도 뺀다 — 화면 쪽 기준과 같다.
    const future = (fx.matches || [])
      .filter(m => m.status !== 'FINISHED' && m.tbd !== 'postponed' && m.tbd !== 'canceled'
        && new Date(m.utcDate || m.date).getTime() > now)
      .sort((a, b) => new Date(a.utcDate || a.date) - new Date(b.utcDate || b.date));
    const upcoming = future.slice(0, PREVIEW_MATCHES);
    report.upcoming = upcoming.length;

    // 함수 실행 한도가 5분이라, 한 경기가 재시도로 오래 걸려도 전체가 잘리지 않게
    // 4분이 지나면 남은 경기는 다음 크론으로 넘긴다(실행 기록은 남겨야 하므로).
    const startedAt = Date.now();
    const BUDGET_MS = 240 * 1000;
    const retryLater = [];
    for(const m of upcoming){
      if(Date.now() - startedAt > BUDGET_MS){ report.matches.push({id: m.id, skip: '시간 예산 초과 — 다음 크론으로'}); continue; }
      const home = (m.homeTeam || {}).id, away = (m.awayTeam || {}).id;
      if(!home || !away) continue;
      report.checked++;
      // match를 꼭 같이 넘긴다 — 화면(프론트)도 이 파라미터로 예측을 부른다. 빠뜨리면
      // 경기 기준 결장자(출장정지 포함)가 반영되지 않아 확률이 달라지고, 해설을 저장하는
      // 키(predictAiKey)까지 달라져서 크론이 만든 해설을 화면이 영영 못 찾는다
      // (실측: 크론 62%/키 ...1dq7fwp vs 화면 60%/키 ...npx2vg → 매번 옛 해설로 폴백).
      const p = await callFootball({
        type: 'predict', home: String(home), away: String(away),
        league: m.leagueId ? String(m.leagueId) : undefined,
        date: m.utcDate || undefined,
        match: String(m.id),
        cron: '1',   // 크론 자신은 표시를 남기지 않는다
      });
      if(!p || !p.available){ report.matches.push({id: m.id, skip: '예측 불가'}); continue; }

      const key = predictAiKey(p);
      // 예측 응답이 이미 이 키로 해설을 읽어 왔다(aiStale이면 옛 해설이라 없는 것) — 있으면 같은 키를 다시 GET 하지 않는다.
      // 없을 때만 확인 삼아 한 번 더 읽는다(그 읽기가 잠깐 실패한 것이면 Gemini를 괜히 부르게 되므로).
      const hit = (p.aiText && !p.aiStale) || await kv('GET', key);
      if(hit){ report.cached++; report.matches.push({id: m.id, key, cached: true}); continue; }
      if(dry){ report.matches.push({id: m.id, key, would: '생성'}); continue; }
      // 같은 키를 동시에 두 번 만들지 않는다. SET NX가 실패하면 누군가 이미 만들고 있다.
      // TTL은 생성에 걸리는 시간(실측 89초, 모델 폴백을 더 타면 더 길어진다)보다 넉넉해야
      // 한다 — 짧으면 잠금이 먼저 풀려서 중복 생성이 난다. 크론이 잡아둔 예산(240초)에 맞춘다.
      if(onDemand){
        const got = await kv('SET', key + ':lock', '1', 'NX', 'EX', '300');
        if(!got){ report.matches.push({id: m.id, key, skip: '이미 생성 중'}); continue; }
      }

      p.h2h = await fetchH2H(m.id, String(home), String(away), m.utcDate);
      const {text, reason, model} = await generatePreview(p);
      if(!text){
        report.failed++;
        const row = {id: m.id, key, failed: reason};
        report.matches.push(row);
        // 과부하·타임아웃이면 다른 경기를 다 돈 뒤 한 번 더 — 실측으로 첫 경기가 크론 시작
        // 직후의 과부하에 걸리고, 10여 초 뒤 두 번째 경기는 멀쩡히 성공하는 일이 반복됐다.
        if(/HTTP 5\d\d|HTTP 429|예외/.test(reason || '')) retryLater.push({p, key, row});
        // 재시도 대기열에 넣은 건 그 단계에서 잠금을 정리한다 — 여기선 재시도 안 할 것만 푼다.
        else if(onDemand) await kv('DEL', key + ':lock').catch(() => {});
        continue;
      }
      await kv('SET', key, text, 'EX', String(AI_TTL_SEC));
      // 해시 없는 키에도 한 벌 남긴다 — 결장자가 바뀜 새 해설이 아직 없을 때
      // 포아송 템플릿 문장으로 되돌아가는 대신 이걸 보여준다(본문은 조금 낡을 수 있다).
      await kv('SET', lastKey(p), text, 'EX', String(AI_TTL_SEC));
      report.generated++;
      report.model = model;
      report.matches.push({id: m.id, key, text});
    }

    // 두 번째 기회 — 일시적 실패만, 시간 예산 안에서.
    for(const item of retryLater){
      if(Date.now() - startedAt > BUDGET_MS) break;
      await new Promise(res => setTimeout(res, 5000));
      const {text, reason, model} = await generatePreview(item.p);
      if(!text){
        item.row.failed = reason + ' (재시도도 실패)';
        // 실패한 채 잠금을 남겨두면 TTL 동안 재시도가 막힌다 — 바로 푼다.
        if(onDemand) await kv('DEL', item.key + ':lock').catch(() => {});
        continue;
      }
      await kv('SET', item.key, text, 'EX', String(AI_TTL_SEC));
      report.failed--; report.generated++;
      report.model = model;
      delete item.row.failed;
      item.row.text = text;
      item.row.retried = true;
    }
    report.candidates = aiCandidates();
    // 실행 기록을 KV에 남긴다 — 배포 로그를 못 보는 상황에서도 무엇이 왜 실패했는지
    // KV만 읽어 확인할 수 있게 하려는 것이다(디버깅 왕복을 줄이려고 넣었다).
    // 전부 이미 있던 해설이면 남기지 않는다 — 5분마다 SET 2회가 쌓였다(백엔드 기준 3: 드문 경우에만 쓰기).
    if(report.generated || report.failed) await saveRunLog({at: new Date().toISOString(), ...report}).catch(() => {});
    return res.json(report);
  } catch(err){
    try {
      await saveRunLog({at: new Date().toISOString(), error: err.message, ...report});
    } catch(_){}
    return res.status(500).json({error: err.message, report});
  }
}

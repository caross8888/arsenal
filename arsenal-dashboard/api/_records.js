// 경기 요약만으로 재구성한다. 계약 기간·이적 형태·실제 터치 위치는 추정하지 않는다.
export const RECORD_KEY = season => 'pa:records:v2:' + season;
export const emptyRecords = () => ({done:{}, clubs:{}, players:{}, managers:[]});

// 공식 대회 ID가 없는 친선·프리시즌·이벤트 경기와 이전 형식의 기록은 제외한다.
function officialCompetition(id, PA){
  return !!id && [PA.PL, PA.UCL, PA.UEL].includes(id);
}

export function recordMatch(book, m, PA, roleOfSlot){
  if(!m?.id || book.done[m.id] || !Number.isFinite(Date.parse(m.at)) || !m.ps?.length) return false;
  const arsenal = PA.ARSENAL;
  book.done[m.id] = 1;
  book.clubs[m.h] = m.hn;
  book.clubs[m.a] = m.an;
  const home = m.h === arsenal;
  if(officialCompetition(m.lg, PA) && (home || m.a === arsenal) && Number.isFinite(m.sh) && Number.isFinite(m.sa)){
    const coach = Object.values(m.lu || {}).find(s => s?.team === arsenal)?.coach;
    if(coach) book.managers.push({coach, lg:m.lg, at:m.at, diff:home ? m.sh-m.sa : m.sa-m.sh});
  }
  for(const p of m.ps){
    if(!p.id || (p.t !== m.h && p.t !== m.a) || !(p.min > 0 || p.st)) continue;
    if(m.lg !== PA.PL && p.t !== arsenal) continue;
    const player = book.players[p.id] ||= {name:p.n, teams:{}};
    const row = player.teams[p.t] ||= {apps:0, goals:0, assists:0, minutes:0, first:m.at, last:m.at, roles:{}};
    row.apps++;
    row.goals += p.g || 0;
    row.assists += p.as || 0;
    row.minutes += p.min || 0;
    if(m.at < row.first) row.first = m.at;
    if(m.at > row.last) row.last = m.at;
    if(!p.st) continue;
    const role = roleOfSlot(p.slot);
    if(role) row.roles[role] = (row.roles[role] || 0) + 1;
  }
  return true;
}

export function careerRows(books, id){
  const rows = [];
  for(const [season, book] of books){
    for(const [teamId, r] of Object.entries(book?.players?.[id]?.teams || {})){
      rows.push({season, teamId, team:book.clubs[teamId], appearances:r.apps, goals:r.goals,
        assists:r.assists, minutes:r.minutes, roles:r.roles, last:r.last});
    }
  }
  return rows.sort((a,b) => b.last.localeCompare(a.last));
}

// 전 시즌 마지막 출전팀과 이번 시즌의 팀별 최종 출전을 비교한다.
// 팀이 바뀌어도 실제 출전이 없다면 이적·방출로 분류하지 않는다.
export function clubChanges(current, previous, arsenal){
  const changes = [];
  if(!current) return changes;
  const ordered = p => Object.entries(p?.teams || {}).sort((a,b) => a[1].last.localeCompare(b[1].last));
  for(const [id, player] of Object.entries(current.players)){
    let prev = ordered(previous?.players[id]).at(-1)?.[0];
    for(const [team, row] of ordered(player)){
      if(prev && prev !== team && (prev === arsenal || team === arsenal)){
        changes.push({id, name:player.name, from:current.clubs[prev] || previous?.clubs[prev],
          to:current.clubs[team], last:row.last});
      }
      prev = team;
    }
  }
  return changes.sort((a,b) => b.last.localeCompare(a.last));
}

export function managerSeasons(books, coachId, PA){
  if(String(coachId) !== '24011') return [];
  const result = [];
  for(const [season, book] of books){
    const rows = (book?.managers || []).filter(m => officialCompetition(m.lg, PA) && Number.isFinite(m.diff) &&
      /^(?:mikel |m\.? )?arteta$/i.test(String(m.coach || "").trim()));
    if(!rows.length) continue;
    result.push({season, matches:rows.length, wins:rows.filter(m=>m.diff>0).length,
      draws:rows.filter(m=>m.diff===0).length, losses:rows.filter(m=>m.diff<0).length});
  }
  return result;
}

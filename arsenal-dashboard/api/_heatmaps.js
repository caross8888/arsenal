// 경기별 PitchAPI 활동 구역을 선수와 대회별로 합친다.
export const HEAT_KEY = season => 'pa:heat:v1:' + season;
export const emptyHeatmaps = () => ({done:{}, retry:{}, players:{}});

const length = 16, width = 12;

export function addMatchHeatmaps(book, matchId, comp, data, teamId){
  if(book.done[matchId]) return true;
  if(data?.grid?.frame !== 'acting_ltr' || data.grid.length !== length || data.grid.width !== width ||
    !Array.isArray(data.players)) return false;
  let added = false;
  const seen = new Set();
  for(const entry of data.players){
    const id = entry?.player?.id;
    if(!/^p_\w+$/.test(id) || entry.team?.id !== teamId || seen.has(id) || !Array.isArray(entry.cells)) continue;
    const cells = entry.cells.filter(cell => {
      if(!Array.isArray(cell)) return false;
      const [x,y,count] = cell;
      return [x,y,count].every(Number.isInteger) && x>=0 && x<length && y>=0 && y<width && count>0;
    });
    if(!cells.length) continue;
    seen.add(id);
    const player = book.players[id] ||= {};
    const row = player[comp] ||= {matches:0, cells:{}};
    row.matches++;
    for(const [x,y,count] of cells){
      const index = x * width + y;
      row.cells[index] = (row.cells[index] || 0) + count;
    }
    added = true;
  }
  if(!added) return false;
  book.done[matchId] = 1;
  delete book.retry[matchId];
  return true;
}

export function playerHeatmap(book, id){
  return Object.entries(book?.players?.[id] || {}).flatMap(([comp,row]) =>
    Object.entries(row.cells).map(([index,count]) => ({
      comp, x:(Math.floor(index / width)+0.5)*105/length, y:(index%width+0.5)*68/width,
      count, matches:row.matches,
    })));
}

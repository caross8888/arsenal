export const TRAITS_KEY = season => 'pa:traits:v1:' + season;
export const emptyTraitBook = () => ({done:{}, retry:{}, players:{}});

const defense = [['tackles','태클'],['interceptions','인터셉트'],['blocks','블록'],
  ['clearances','클리어런스'],['duels_won','경합 승리'],['aerials_won','공중볼 경합 승리']];
const keeping = [['claims_won','하이클레임'],['sweeper_actions','스위퍼 행동']];

export function addTraitMatch(book, id, data){
  if(book.done[id]) return true;
  if(data?.match_id !== id || !Array.isArray(data.players)) return false;
  const seen = new Set();
  for(const row of data.players){
    const player = row.player?.id;
    if(!player || !Number.isFinite(row.minutes_played) || row.minutes_played<=0 || seen.has(player)) continue;
    const group = row.goalkeeping ? 'gk' : 'out';
    const source = row.goalkeeping || row.defending;
    const fields = group==='gk' ? keeping : defense;
    if(!fields.every(([key]) => Number.isFinite(source?.[key]))) continue;
    seen.add(player);
    const record = book.players[player] ||= {};
    const stats = record[group] ||= {min:0};
    stats.min += row.minutes_played;
    for(const [key] of fields) stats[key] = (stats[key] || 0) + source[key];
  }
  if(!seen.size) return false;
  book.done[id] = 1;
  delete book.retry[id];
  return true;
}

export function positionRadar(agg, book, id){
  const pos = agg.players?.[id]?.pos;
  const group = pos===0 ? 'gk' : pos===1 ? 'out' : null;
  if(!group) return null;
  const extra = book?.players || {};
  const pool = Object.entries(agg.pl || {}).flatMap(([pid,line]) => {
    if(agg.players?.[pid]?.pos !== pos || line.min<270) return [];
    if(group==='out' && !(extra[pid]?.out?.min>=270)) return [];
    return [{id:pid,line,advanced:extra[pid]?.[group]}];
  });
  const own = pool.find(p => p.id===id);
  const peers = pool.filter(p => p.id!==id);
  if(!own || peers.length<9) return null;
  const per90 = (stats,key) => 90*stats[key]/stats.min;
  const advancedItems = (group==='out' ? defense : keeping).map(([key,title]) =>
    [key,title,p => p.advanced?.min>=270 ? per90(p.advanced,key) : NaN]);
  const metrics = group==='out' ? advancedItems : [
    ['sv','선방',p=>per90(p.line,'sv')],
    ['gc','실점 억제',p=>-per90(p.line,'gc')],
    ['cs','클린시트',p=>per90(p.line,'cs')],
    ...advancedItems,
  ];
  const items = metrics.flatMap(([key,title,value]) => {
    const ownValue=value(own), observed=peers.map(value).filter(Number.isFinite);
    if(!Number.isFinite(ownValue) || observed.length<9) return [];
    const rank=observed.reduce((n,v)=>n+(v<ownValue?1:v===ownValue?0.5:0),0);
    return [{key:'pa_'+key,title,value:Math.round(100*rank/observed.length)}];
  });
  if(items.length<3) return null;
  return {title:'PL '+(group==='gk'?'골키퍼':'수비수')+' · 90분당 백분위',items};
}

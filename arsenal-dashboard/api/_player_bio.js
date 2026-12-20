// Pitch ID, name, legacy FotMob ID, height in centimetres, birth date.
// Legacy IDs: local _whoami_bank.js. Height and birth date: ESPN Arsenal roster (2026-12-20).
const rows = [
  ["p_3w44Lo","David Raya",562727,183,"1995-09-15"],
  ["p_1n5cXF","William Saliba",955406,193,"2001-03-24"],
  ["p_4CfUEY","Cristhian Mosquera",1298907,191,"2004-06-27"],
  ["p_4NoF1u","Ben White",776151,185,"1997-10-08"],
  ["p_4aXTsg","Piero Hincapié",1137667,183,"2002-01-09"],
  ["p_2siSV9","Gabriel",795179,191,"1997-12-19"],
  ["p_402hSM","Bukayo Saka",961995,178,"2001-09-05"],
  ["p_3Jf13O","Martin Ødegaard",534670,178,"1998-12-17"],
  ["p_3Orozh","Eberechi Eze",818975,178,"1998-06-29"],
  ["p_1hTEsN","Jurriën Timber",942381,178,"2001-06-17"],
  ["p_3BkQUK","Kepa Arrizabalaga",317564,188,"1994-10-03"],
  ["p_0ALmup","Viktor Gyökeres",664500,188,"1998-06-04"],
  ["p_4Rboah","Ezri Konsa",710159,183,"1997-10-23"],
  ["p_4NUmpH","Christos Tzolis",1157237,178,"2002-01-30"],
  ["p_3wFuxK","Noni Madueke",1084981,183,"2002-03-10"],
  ["p_3oy7bN","Mikel Merino",574645,188,"1996-06-22"],
  ["p_2Yd5On","Kai Havertz",749736,193,"1999-06-11"],
  ["p_0mDmHR","Illan Meslier",null,198,"2000-03-02"],
  ["p_2HbdkS","Riccardo Calafiori",1105912,188,"2002-05-19"],
  ["p_13eOCu","Martín Zubimendi",null,180,"1999-02-02"],
  ["p_1csDgb","Bruno Guimarães",850354,183,"1997-11-16"],
  ["p_36Bxcp","Declan Rice",654096,188,"1999-01-14"],
  ["p_2Ho1Vf","Myles Lewis-Skelly",1406436,178,"2006-09-26"],
  ["p_0N9xIf","Jack Porter",1680994,185,"2008-07-15"],
  ["p_0ogEyt","Max Dowman",1635773,183,"2009-12-31"],
];

export const playerIdentities = new Map(rows.map(([id,name,legacyId,heightCm,birthDate]) =>
  [id,{name,legacyId,heightCm,birthDate}]));

export function playerBio(id, now = new Date()){
  const entry = playerIdentities.get(id);
  if(!entry) return {};
  const {heightCm,birthDate} = entry;
  if(!birthDate) return {heightCm};
  const today = now.toISOString().slice(0,10);
  const age = Number(today.slice(0,4))-Number(birthDate.slice(0,4))-(today.slice(5)<birthDate.slice(5)?1:0);
  return {heightCm,age};
}

// 이전 API에서 실제로 저장한 시즌만 제공한다. 시즌별 응답의 현재 프로필은 가져오지 않는다.
export async function legacyPlayerArchive(id, currentSeason, readMany){
  const legacyId = playerIdentities.get(id)?.legacyId;
  if(!legacyId) return {seasons:{}, preferredFoot:''};
  const year = Number(currentSeason.slice(0,4));
  const years = Array.from({length:4},(_,i) => year-i-1);
  const names = years.map(y => `${y}/${y+1}`);
  const [profile,...rows] = await readMany([
    'player:'+legacyId,
    ...names.map(name => `playerSeason:${legacyId}:${name}`),
  ]);
  const seasons = {};
  rows.forEach((row,i) => {
    if(row?.competitions && Object.keys(row.competitions).length) seasons[names[i]] = row;
  });
  const foot = [profile,...rows].find(p => ['Left','Right','Both'].includes(p?.preferredFoot))?.preferredFoot;
  return {seasons, preferredFoot:foot || ''};
}

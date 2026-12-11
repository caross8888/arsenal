// Fotmob x-mas 서명 — 2026-12부터 Fotmob이 비브라우저 요청을 401(x-mas-rejected)로 막으면서
// 필요해졌다. 운영자가 Fotmob 프런트엔드 번들에서 확인한 서명식을 그대로 구현한다:
//
//   body      = { url: <경로+쿼리>, code: Date.now(), foo: <클라이언트 버전>, buildTime: <상수> }
//   signature = md5( JSON.stringify(body) + SECRET ).toUpperCase()
//   x-mas     = base64( UTF-8( JSON.stringify({ body, signature }) ) )
//
// 서버 검증은 둘이다(실측): (1) signature가 우리가 보낸 body와 일치하는지, (2) foo가 "현재 유효한"
// 클라이언트 버전인지. 그래서 foo는 상수로 박으면 Fotmob 배포 때 깨지므로, 아무 응답에나 공짜로
// 오는 x-client-version 헤더(401에도 온다)에서 받아 캐시해 쓴다. buildTime·code는 서버가 엄격히
// 안 봐서(옛 buildTime·25시간 전 code도 통과) 상수·현재시각으로 둔다.
//
// SECRET은 누구나 받는 Fotmob 공개 번들에 들어 있는 값이라 비밀이 아니다. 대시보드 "텍스트" 변수는
// git 배포 때 지워지므로(운영 사고 이력), 여기 상수로 두고 env가 있으면 그걸 우선한다.

const FALLBACK_SECRET = (globalThis.process && globalThis.process.env && globalThis.process.env.FOTMOB_XMAS_SECRET)
  || 'b0373f4d0743707732472d658ccc12ff7577eca80b90710e21b9b814883c99ea';
const FALLBACK_BUILD_TIME = '1796391363542';
const FALLBACK_CLIENT_VERSION = 'production:edf0a35fc44505537e6c0141bc19582a03ffb240';
export const FOTMOB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// ── 순수 JS MD5 (Workers 런타임엔 MD5가 없다 — crypto.subtle은 SHA 계열만) ──
function md5(str){
  function rl(n,c){return (n<<c)|(n>>>(32-c));}
  function au(x,y){const l=(x&0xFFFF)+(y&0xFFFF),m=(x>>16)+(y>>16)+(l>>16);return (m<<16)|(l&0xFFFF);}
  function cmn(q,a,b,x,s,t){return au(rl(au(au(a,q),au(x,t)),s),b);}
  function ff(a,b,c,d,x,s,t){return cmn((b&c)|((~b)&d),a,b,x,s,t);}
  function gg(a,b,c,d,x,s,t){return cmn((b&d)|(c&(~d)),a,b,x,s,t);}
  function hh(a,b,c,d,x,s,t){return cmn(b^c^d,a,b,x,s,t);}
  function ii(a,b,c,d,x,s,t){return cmn(c^(b|(~d)),a,b,x,s,t);}
  function b2w(input){
    const out=[];for(let i=0;i<input.length*8;i+=8) out[i>>5]|=(input.charCodeAt(i/8)&0xFF)<<(i%32);return out;
  }
  function utf8(s){return unescape(encodeURIComponent(s));}
  function w2h(w){let s='';for(let i=0;i<w.length*4;i++) s+=((w[i>>2]>>((i%4)*8+4))&0xF).toString(16)+((w[i>>2]>>((i%4)*8))&0xF).toString(16);return s;}
  const s=utf8(str);const x=b2w(s);const len=s.length*8;
  x[len>>5]|=0x80<<(len%32);x[(((len+64)>>>9)<<4)+14]=len;
  let a=1732584193,b=-271733879,c=-1732584194,d=271733878;
  for(let i=0;i<x.length;i+=16){
    const oa=a,ob=b,oc=c,od=d;
    a=ff(a,b,c,d,x[i],7,-680876936);d=ff(d,a,b,c,x[i+1],12,-389564586);c=ff(c,d,a,b,x[i+2],17,606105819);b=ff(b,c,d,a,x[i+3],22,-1044525330);
    a=ff(a,b,c,d,x[i+4],7,-176418897);d=ff(d,a,b,c,x[i+5],12,1200080426);c=ff(c,d,a,b,x[i+6],17,-1473231341);b=ff(b,c,d,a,x[i+7],22,-45705983);
    a=ff(a,b,c,d,x[i+8],7,1770035416);d=ff(d,a,b,c,x[i+9],12,-1958414417);c=ff(c,d,a,b,x[i+10],17,-42063);b=ff(b,c,d,a,x[i+11],22,-1990404162);
    a=ff(a,b,c,d,x[i+12],7,1804603682);d=ff(d,a,b,c,x[i+13],12,-40341101);c=ff(c,d,a,b,x[i+14],17,-1502002290);b=ff(b,c,d,a,x[i+15],22,1236535329);
    a=gg(a,b,c,d,x[i+1],5,-165796510);d=gg(d,a,b,c,x[i+6],9,-1069501632);c=gg(c,d,a,b,x[i+11],14,643717713);b=gg(b,c,d,a,x[i],20,-373897302);
    a=gg(a,b,c,d,x[i+5],5,-701558691);d=gg(d,a,b,c,x[i+10],9,38016083);c=gg(c,d,a,b,x[i+15],14,-660478335);b=gg(b,c,d,a,x[i+4],20,-405537848);
    a=gg(a,b,c,d,x[i+9],5,568446438);d=gg(d,a,b,c,x[i+14],9,-1019803690);c=gg(c,d,a,b,x[i+3],14,-187363961);b=gg(b,c,d,a,x[i+8],20,1163531501);
    a=gg(a,b,c,d,x[i+13],5,-1444681467);d=gg(d,a,b,c,x[i+2],9,-51403784);c=gg(c,d,a,b,x[i+7],14,1735328473);b=gg(b,c,d,a,x[i+12],20,-1926607734);
    a=hh(a,b,c,d,x[i+5],4,-378558);d=hh(d,a,b,c,x[i+8],11,-2022574463);c=hh(c,d,a,b,x[i+11],16,1839030562);b=hh(b,c,d,a,x[i+14],23,-35309556);
    a=hh(a,b,c,d,x[i+1],4,-1530992060);d=hh(d,a,b,c,x[i+4],11,1272893353);c=hh(c,d,a,b,x[i+7],16,-155497632);b=hh(b,c,d,a,x[i+10],23,-1094730640);
    a=hh(a,b,c,d,x[i+13],4,681279174);d=hh(d,a,b,c,x[i],11,-358537222);c=hh(c,d,a,b,x[i+3],16,-722521979);b=hh(b,c,d,a,x[i+6],23,76029189);
    a=hh(a,b,c,d,x[i+9],4,-640364487);d=hh(d,a,b,c,x[i+12],11,-421815835);c=hh(c,d,a,b,x[i+15],16,530742520);b=hh(b,c,d,a,x[i+2],23,-995338651);
    a=ii(a,b,c,d,x[i],6,-198630844);d=ii(d,a,b,c,x[i+7],10,1126891415);c=ii(c,d,a,b,x[i+14],15,-1416354905);b=ii(b,c,d,a,x[i+5],21,-57434055);
    a=ii(a,b,c,d,x[i+12],6,1700485571);d=ii(d,a,b,c,x[i+3],10,-1894986606);c=ii(c,d,a,b,x[i+10],15,-1051523);b=ii(b,c,d,a,x[i+1],21,-2054922799);
    a=ii(a,b,c,d,x[i+8],6,1873313359);d=ii(d,a,b,c,x[i+15],10,-30611744);c=ii(c,d,a,b,x[i+6],15,-1560198380);b=ii(b,c,d,a,x[i+13],21,1309151649);
    a=ii(a,b,c,d,x[i+4],6,-145523070);d=ii(d,a,b,c,x[i+11],10,-1120210379);c=ii(c,d,a,b,x[i+2],15,718787259);b=ii(b,c,d,a,x[i+9],21,-343485551);
    a=au(a,oa);b=au(b,ob);c=au(c,oc);d=au(d,od);
  }
  return w2h([a,b,c,d]);
}

// FotMob 공개 번들에서 현재 서명 재료를 주기적으로 읽는다. 값들은 비밀이 아니라
// 클라이언트 번들에 들어 있으므로, Worker 환경변수에 고정해 두면 새 배포 때 다시 깨진다.
const nativeFetch = globalThis.fetch.bind(globalThis);
const META_TTL = 6 * 60 * 60 * 1000;
let meta = {secret: FALLBACK_SECRET, buildTime: FALLBACK_BUILD_TIME, version: FALLBACK_CLIENT_VERSION, at: 0};
async function loadMetadata(force = false){
  if(!force && Date.now() - meta.at < META_TTL) return meta;
  try {
    // force 갱신은 같은 URL을 다시 요청하면 Cloudflare/FotMob PoP의 오래된
    // HTML·번들을 그대로 받을 수 있다. 특히 5G에서 다른 PoP를 타면 이 상태가
    // 6시간 유지되어, 401 재시도도 같은 잘못된 x-mas 재료를 쓰게 된다.
    const bust = `_xmas_meta=${Date.now()}`;
    const page = await nativeFetch(`https://www.fotmob.com/?${bust}`, {
      headers: {'User-Agent': FOTMOB_UA}, cache: 'no-store',
    });
    if(!page.ok) throw new Error(`FotMob page ${page.status}`);
    const html = await page.text();
    // 번들 호스트는 바뀐다(2026-12에 www.fotmob.com → static.fotmob.com으로 옮겨 정규식이 못 찾고 옛 비밀값으로 서명해 전부 401이 났다).
    // 그래서 fotmob.com 하위 도메인이면 어디든, 상대 경로여도 받는다.
    const path = html.match(/(?:src=|\")((?:https:\/\/[a-z0-9.-]*fotmob\.com)?\/_next\/static\/chunks\/pages\/_app-[^\"']+\.js)/)?.[1];
    if(!path) throw new Error('FotMob app bundle missing');
    // 번들은 표시된 호스트에서 받고, 실패하면 같은 경로를 www.fotmob.com에서 받는다(두 곳 모두 같은 파일을 준다 — 실측).
    const bundlePath = path.replace(/^https:\/\/[^/]+/, '');
    let app = null;
    for(const u of [path.startsWith('http') ? path : `https://www.fotmob.com${path}`, `https://www.fotmob.com${bundlePath}`]){
      try {
        const sep = u.includes('?') ? '&' : '?';
        app = await nativeFetch(`${u}${sep}${bust}`, {
          headers: {'User-Agent': FOTMOB_UA}, cache: 'no-store',
        });
        if(app.ok) break;
      } catch(_) { app = null; }
    }
    if(!app || !app.ok) throw new Error(`FotMob app ${app ? app.status : 'fetch failed'}`);
    const js = await app.text();
    const b = js.match(/foo:\"(production:[^\"]+)\",buildTime:\"(\d+)\"/);
    // 압축 변수 이름(n)은 번들마다 바뀔 수 있어 아무 이름이나 받는다.
    const s = js.match(/JSON\.stringify\([A-Za-z_$][\w$]*\)[^a-f0-9]*([a-f0-9]{64})/i);
    if(!b || !s) throw new Error('FotMob x-mas metadata missing');
    meta = {secret: s[1], version: b[1], buildTime: b[2], at: Date.now()};
  } catch(_) {
    meta = {...meta, at: Date.now()};
  }
  return meta;
}

function b64utf8(s){
  return btoa(Array.from(new TextEncoder().encode(s), byte => String.fromCharCode(byte)).join(''));
}

// 경로(쿼리 포함)로 x-mas 값과 쓰인 클라이언트 버전을 만든다.
export async function xmasFor(path, force = false){
  const current = await loadMetadata(force);
  const body = { url: path, code: Date.now(), foo: current.version, buildTime: current.buildTime };
  const signature = md5(JSON.stringify(body) + current.secret).toUpperCase();
  return { xmas: b64utf8(JSON.stringify({ body, signature })), version: current.version };
}

export function isFotmobHost(host){
  return host === 'www.fotmob.com' || host === 'data.fotmob.com';
}

// 테스트용(실제 서명 재현 확인)
export const _md5 = md5;

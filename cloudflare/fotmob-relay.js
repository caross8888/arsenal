// Fotmob 우회 중계(Durable Object) — 특정 Cloudflare 지역(실측: 싱가포르 SIN)에서 나가는 Fotmob 요청이 403으로 막힌다.
// Smart Placement가 Worker를 그 지역에 두면 선수 상세 등 Fotmob 전용 데이터가 통째로 실패해서,
// 막혔을 때만 미국 동부(locationHint 'enam')에 만든 이 객체를 거쳐 같은 요청을 다시 보낸다.
// 객체는 처음 만들어진 지역에 계속 남으므로 이름 하나('fotmob-us-east')로 늘 같은 곳을 쓴다.
// 평소(막히지 않을 때)는 거치지 않아 Durable Object 요청 수(무료 하루 10만)에 거의 안 잡힌다.
import {DurableObject} from 'cloudflare:workers';
import {xmasFor, FOTMOB_UA} from './fotmob-sign.js';

// worker.js가 globalThis.fetch를 감싸기 전에 원래 fetch를 잡아 둔다 — 감싼 fetch를 쓰면 403일 때 다시 이 중계로 와서 돈다.
const rawFetch = globalThis.fetch.bind(globalThis);

export class FotmobRelay extends DurableObject {
  async fetch(request){
    const {url} = await request.json();
    const u = new URL(url);
    // Fotmob 주소만 중계한다(열린 프록시가 되지 않게).
    if(!/(^|\.)fotmob\.com$/.test(u.hostname)) return new Response('forbidden host', {status: 400});
    // 서명(x-mas)은 여기(미국 동부)에서 새로 만든다 — 막힌 지역(SIN)은 서명 재료(Fotmob 번들)도 못 받아 옛 기본값으로 서명해,
    // 그 서명을 넘겨 쓰면 중계도 401이었다(실측 /api/fotmob-diag: direct 403, relay 401).
    const path = u.pathname + u.search;
    const sign = async force => { const {xmas, version} = await xmasFor(path, force); return {'x-mas': xmas, 'x-client-version': version, 'User-Agent': FOTMOB_UA}; };
    let res = await rawFetch(u.toString(), {headers: await sign(false)});
    if(res.status === 401) res = await rawFetch(u.toString(), {headers: await sign(true)});
    const out = new Response(res.body, res);
    out.headers.set('x-fotmob-relay', 'enam');
    return out;
  }
}

// 막힌 요청을 중계로 다시 보낸다. 바인딩이 없으면(프리뷰 등) null.
export async function relayFotmob(env, url){
  const ns = env && env.FOTMOB_RELAY;
  if(!ns) return null;
  const stub = ns.get(ns.idFromName('fotmob-us-east'), {locationHint: 'enam'});
  return stub.fetch('https://fotmob-relay/', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({url})
  });
}

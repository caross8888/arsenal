// 로컬 스크립트용 Fotmob 요청: 2026-12부터 Fotmob API(/api/...)는 x-mas 서명이 없으면 401(x-mas-rejected: missing)이다.
// 서명은 운영 서버와 같은 모듈(cloudflare/fotmob-sign.js)로 만든다 — 서명 재료(비밀값·버전)는 Fotmob 공개 번들에서 읽고,
// Fotmob 배포로 바뀌어 401이 나면 재료를 새로 읽어 한 번 더 보낸다. fotmob.com이 아닌 주소는 그대로 보낸다.
import { xmasFor, FOTMOB_UA } from '../cloudflare/fotmob-sign.js';

export async function fotmobFetch(url, init = {}){
  const u = new URL(url);
  if(!/(^|\.)fotmob\.com$/.test(u.hostname)) return fetch(url, init);
  const send = async force => {
    const { xmas } = await xmasFor(u.pathname + u.search, force);
    return fetch(url, { ...init, headers: { 'User-Agent': FOTMOB_UA, ...(init.headers || {}), 'x-mas': xmas } });
  };
  const r = await send(false);
  return r.status === 401 ? send(true) : r;
}

// 오류 본문은 분류에만 쓰고 원문·쿠키·토큰은 기록하지 않는다.
export async function fotmobFailure(response){
  const reader = response.clone().body?.getReader();
  let sample = '';
  if(reader){
    try {
      const decoder = new TextDecoder();
      let size = 0;
      while(size < 8192){
        const {value, done} = await reader.read();
        if(done) break;
        const chunk = value.subarray(0, 8192 - size);
        sample += decoder.decode(chunk, {stream: true});
        size += chunk.length;
      }
    } catch(_) {} finally { reader.cancel().catch(() => {}); }
  }
  const h = response.headers;
  const kind = h.get('cf-mitigated') === 'challenge' || /cf-chl-|challenge-platform|Just a moment/i.test(sample)
    ? 'challenge' : /x-mas-rejected|bad-signature/i.test(sample)
    ? 'signature' : /access denied|you have been blocked|error code: 1020/i.test(sample)
    ? 'access-denied' : /<html|<!doctype/i.test(sample) ? 'html-error' : 'unclassified';
  return {status: response.status, kind, upstreamRay: h.get('cf-ray'),
    server: h.get('server'), contentType: h.get('content-type'),
    mitigated: h.get('cf-mitigated'), clientVersion: h.get('x-client-version')};
}

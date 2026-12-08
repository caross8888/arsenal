#!/usr/bin/env python3
"""
Fotmob 아스날 선수 스탯 스크래퍼 (로컬 실행용)
- 수현님 PC에서 직접 실행
- players.json 생성 후 GitHub에 push

실행 방법:
  cd arsenal
  pip install requests playwright
  playwright install chromium   # 최초 1회만 — 공홈 아카데미 명단 크롤용
  python scripts/scrape_fotmob_local.py

GitHub Personal Access Token 필요:
  https://github.com/settings/tokens → New token → repo 권한
"""

import requests
import base64
import hashlib
import json
import re
import time
from urllib.parse import urlencode, urlsplit
import subprocess
from pathlib import Path
from datetime import datetime, timezone

# ── 설정 ──────────────────────────────────────────
GITHUB_TOKEN = ''  # GitHub Personal Access Token 입력
GITHUB_REPO  = 'caross8888/arsenal'
OUTPUT_PATH  = Path('arsenal-dashboard/public/data/players.json')

HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8',
    'Referer': 'https://www.fotmob.com/',
}

# Fotmob 페이지의 데이터 태그. 2026-12에 crossorigin 속성이 붙어 속성까지 정확히 맞추던 정규식이
# 선수단·선수 페이지를 전부 "__NEXT_DATA__ 없음"으로 놓쳤다 — 속성은 무엇이 와도 받는다.
NEXT_DATA_RE = r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>'

# ── Fotmob API 서명(x-mas) ──────────────────────────
# 2026-12부터 Fotmob API(/api/...)는 x-mas 헤더가 없으면 401(x-mas-rejected: missing)이다.
# 운영 서버(cloudflare/fotmob-sign.js)와 같은 방식: 공개 앱 번들에서 서명 재료(foo·buildTime·비밀값)를
# 읽어 md5(JSON(body) + 비밀값)로 서명한다. 재료는 Fotmob 배포마다 바뀌므로 실행할 때마다 번들에서 읽는다.
_XMAS = None
def _xmas_meta():
    global _XMAS
    if _XMAS:
        return _XMAS
    html = requests.get('https://www.fotmob.com/', headers=HEADERS, timeout=15).text
    m = re.search(r'(?:src=|")((?:https://[a-z0-9.-]*fotmob\.com)?/_next/static/chunks/pages/_app-[^"\']+\.js)', html)
    if not m:
        raise RuntimeError('Fotmob 앱 번들 주소를 못 찾음')
    path = re.sub(r'^https://[^/]+', '', m.group(1))
    js = None
    # 번들은 static.fotmob.com에 있지만 같은 경로를 www.fotmob.com도 준다 — 한쪽이 막히면 다른 쪽.
    for u in ([m.group(1)] if m.group(1).startswith('http') else []) + ['https://www.fotmob.com' + path]:
        try:
            r = requests.get(u, headers=HEADERS, timeout=20)
            if r.ok:
                js = r.text
                break
        except requests.RequestException:
            pass
    if js is None:
        raise RuntimeError('Fotmob 앱 번들을 못 받음')
    b = re.search(r'foo:"(production:[^"]+)",buildTime:"(\d+)"', js)
    k = re.search(r'JSON\.stringify\([A-Za-z_$][\w$]*\)[^a-f0-9]*([a-f0-9]{64})', js)
    if not b or not k:
        raise RuntimeError('Fotmob 서명 재료를 못 찾음(번들 구조 변경)')
    _XMAS = {'foo': b.group(1), 'buildTime': b.group(2), 'secret': k.group(1)}
    return _XMAS


def fotmob_api_get(url, params=None, timeout=15):
    """Fotmob API GET(x-mas 서명 포함). 서명의 url은 경로+쿼리 그대로여야 해서 쿼리를 직접 붙인다."""
    full = url + ('?' + urlencode(params) if params else '')
    sp = urlsplit(full)
    meta = _xmas_meta()
    body = {'url': sp.path + ('?' + sp.query if sp.query else ''), 'code': int(time.time() * 1000),
            'foo': meta['foo'], 'buildTime': meta['buildTime']}
    raw = json.dumps(body, separators=(',', ':'), ensure_ascii=False)
    sig = hashlib.md5((raw + meta['secret']).encode('utf-8')).hexdigest().upper()
    xmas = base64.b64encode(json.dumps({'body': body, 'signature': sig}, separators=(',', ':'),
                                       ensure_ascii=False).encode('utf-8')).decode('ascii')
    return requests.get(full, headers={**HEADERS, 'Accept': 'application/json', 'x-mas': xmas}, timeout=timeout)


ARSENAL_TEAM_ID = 9825
# 1군은 Fotmob 자체 스쿼드 "목록" 페이지가 안정적으로 유지되니 그대로 쓴다.
# U21/U18 자체를 따로 안 나누고 "아카데미" 하나로 묶는다 — 공홈도 U21/U18을
# 구분 안 하고 하나의 아카데미 명단으로 관리하고, 선수들도 두 팀을 자주
# 오가서 정확한 경계를 매기기 어렵다.

# Fotmob playerInformation에 등번호가 누락되는 선수용 수동 보정
# (Fotmob 페이지 자체에 구조화 데이터가 없는 경우 확인 후 갱신 필요)
JERSEY_OVERRIDES = {
    1137667: '5',   # Piero Hincapié
    1254234: '22',  # Ethan Nwaneri
    1025462: '21',  # Fábio Vieira
    748382:  '28',  # Reiss Nelson
    952029:  '30',  # Illan Meslier
}

# ── Fotmob 스쿼드 자동 크롤 (1군) / 공홈+검색 조합 (아카데미) ──────
def to_slug(name: str) -> str:
    """'Viktor Gyökeres' → 'viktor-gyokeres'"""
    import unicodedata
    nfkd = unicodedata.normalize('NFKD', name)
    ascii_name = nfkd.encode('ascii', 'ignore').decode('ascii')
    return re.sub(r'[^a-z0-9]+', '-', ascii_name.lower()).strip('-')


def fetch_arsenal_com_names(team_path):
    """
    arsenal.com 선수단 페이지(예: 'academy', 'men')에서 이름만 가져온다.
    선수 카드가 클라이언트 JS로 렌더링돼서 requests로는 빈 셸만 나와
    Playwright로 실제 렌더링한 뒤 긁는다. 카드 이미지의 alt 속성이
    "이름 성" 형태로 가장 깔끔하게 나와서 그걸 쓴다.
    아카데미는 Fotmob 자체 스쿼드 목록 페이지가 자주 갱신이 안 돼서 선수가
    누락되는 일이 잦은데, 공홈 명단은 실제 등록 선수 기준으로 항상 최신이라
    이걸 "누구를 스크래핑할지"의 기준으로 삼고 Fotmob은 검색으로만 쓴다.
    """
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print('⚠️  playwright 미설치 → 공홈 명단 크롤 스킵 (pip install playwright && playwright install chromium)')
        return []

    url = f'https://www.arsenal.com/fixtures/{team_path}/players'
    names = []
    try:
        with sync_playwright() as p:
            # headless=True는 Akamai 봇 차단(403)에 걸려서 반드시 실제 창을
            # 띄우는 headless=False로 실행해야 한다(직접 확인함) — 그래서
            # 이 스크립트를 돌리는 동안 브라우저 창이 화면에 실제로 나타난다.
            # wait_until='networkidle'도 이 페이지에선 계속 타임아웃 나서
            # 'domcontentloaded' 후 필요한 선택자만 명시적으로 기다린다.
            browser = p.chromium.launch(headless=False)
            page = browser.new_page(user_agent=HEADERS['User-Agent'])
            page.goto(url, timeout=20000, wait_until='domcontentloaded')
            page.wait_for_selector('[data-testid="player-card-image"] img[alt]', timeout=15000)
            imgs = page.query_selector_all('[data-testid="player-card-image"] img[alt]')
            for img in imgs:
                alt = (img.get_attribute('alt') or '').strip()
                if alt and alt not in names:
                    names.append(alt)
            browser.close()
    except Exception as e:
        print(f'⚠️  공홈 {team_path} 명단 크롤 실패 ({e})')
    return names


def _fotmob_search_players(term):
    """Fotmob 검색 API를 호출해서 type='player'인 제안만 리스트로 반환."""
    url = 'https://www.fotmob.com/api/data/search/suggest'
    try:
        r = fotmob_api_get(url, {'hits': 10, 'lang': 'en', 'term': term}, timeout=10)
        if r.status_code != 200:
            return []
        groups = r.json()
        all_group = next((g for g in groups if (g.get('title') or {}).get('key') == 'all'), None)
        if not all_group:
            return []
        return [s for s in all_group.get('suggestions', []) if s.get('type') == 'player']
    except Exception:
        return []


def resolve_fotmob_id_by_name(name):
    """
    Fotmob 검색 API(팀 스쿼드 '목록' 페이지가 아니라 검색)로 이름 → 선수 ID를
    찾는다. 공홈 아카데미 명단에 있는 이름으로 검색해서 나온 결과이므로,
    "이 사람이 맞다"는 확인은 이미 된 셈이라 팀ID로 다시 거르지 않고 검색
    1순위(Fotmob 자체 관련도 score 기준) 결과를 그대로 채택한다.

    갓 영입된 선수는 Fotmob이 이적을 아직 반영 못 해서 예전 소속 클럽으로
    나오는 경우가 흔한데(예: 아스날로 온 지 얼마 안 된 선수가 여전히 이전
    소속 팀으로 표시됨), teamId로 거르면 이런 진짜 신입생들이 전부 빠지게
    된다 — 공홈 명단에 있는 선수는 예외 없이 다 스크래핑하는 게 맞다.

    None을 반환하는 건 Fotmob에 그 선수 자체가 아예 없는 경우뿐이다.
    """
    candidates = _fotmob_search_players(name)
    if not candidates:
        # 미들네임이 껴 있으면 Fotmob 검색이 풀네임을 못 찾는 경우가 있다
        # (예: "Lucas Martin Nygaard"는 실패해도 "Lucas Nygaard"는 찾아짐) —
        # 이름/성만 남긴 축약형으로 한 번 더 시도한다.
        parts = name.split()
        if len(parts) > 2:
            candidates = _fotmob_search_players(parts[0] + ' ' + parts[-1])
    if not candidates:
        return None
    top = candidates[0]
    return {'id': int(top['id']), 'slug': to_slug(top['name'])}


def fetch_squad_for_team(team_id, team_slug):
    """
    Fotmob 스쿼드 페이지에서 현재 선수 목록(ID + slug)을 자동으로 가져온다.
    1군(team 9825)의 기본 소스이자, U21(team 950214)의 안전망으로도 쓰인다
    (공홈 크롤이 Akamai 봇 차단으로 실패할 때를 대비 — main() 참고).
    1군은 실패 시 하드코딩 폴백을 쓰고, 그 외는 폴백 없이 빈 리스트를 반환한다.
    """
    url = f'https://www.fotmob.com/ko/teams/{team_id}/{team_slug}/squad'
    try:
        r = requests.get(url, headers=HEADERS, timeout=15)
        r.raise_for_status()
        m = re.search(
            NEXT_DATA_RE,
            r.text, re.DOTALL
        )
        if not m:
            raise ValueError('__NEXT_DATA__ 없음')

        page_data = json.loads(m.group(1))
        # 실제 경로: fallback → team-{id} → squad → squad
        squad_groups = (
            page_data.get('props', {})
                     .get('pageProps', {})
                     .get('fallback', {})
                     .get(f'team-{team_id}', {})
                     .get('squad', {})
                     .get('squad', [])
        )
        players = []
        SKIP_ROLES = {'coach', 'manager', 'assistant'}
        for group in squad_groups:
            for member in group.get('members', []):
                # 감독/코치 제외 (role은 dict {'key': 'coach', 'fallback': 'Coach'})
                role_raw = member.get('role') or {}
                role = (role_raw.get('key') or role_raw.get('fallback') or str(role_raw)).lower()
                if any(s in role for s in SKIP_ROLES):
                    continue
                pid  = member.get('id')
                name = member.get('name') or ''
                slug = to_slug(name)
                if pid and name:
                    players.append({'id': int(pid), 'slug': slug})

        if not players:
            raise ValueError('선수 목록 파싱 실패')

        print(f'✅ 스쿼드 자동 크롤 완료: {len(players)}명')
        return players

    except Exception as e:
        if team_id == ARSENAL_TEAM_ID:
            print(f'⚠️  스쿼드 크롤 실패 ({e}) → 하드코딩 폴백 사용')
            return ARSENAL_PLAYERS_FALLBACK
        print(f'⚠️  스쿼드 크롤 실패 ({e}) → 건너뜀 (폴백 없음)')
        return []


def fetch_arsenal_squad():
    """하위 호환용 — 1군 스쿼드만 가져온다."""
    return fetch_squad_for_team(ARSENAL_TEAM_ID, 'arsenal')


# 폴백: 크롤 실패 시 사용하는 마지막 알려진 스쿼드
ARSENAL_PLAYERS_FALLBACK = [
    {'id': 317564,  'slug': 'kepa-arrizabalaga'},
    {'id': 562727,  'slug': 'david-raya'},
    {'id': 1243239, 'slug': 'tommy-setford'},
    {'id': 776151,  'slug': 'ben-white'},
    {'id': 955406,  'slug': 'william-saliba'},
    {'id': 795179,  'slug': 'gabriel'},
    {'id': 942381,  'slug': 'jurrien-timber'},
    {'id': 1105912, 'slug': 'riccardo-calafiori'},
    {'id': 1137667, 'slug': 'piero-hincapie'},
    {'id': 1298907, 'slug': 'cristhian-mosquera'},
    {'id': 1406436, 'slug': 'myles-lewis-skelly'},
    {'id': 1787525, 'slug': 'marli-salmon'},
    {'id': 534670,  'slug': 'martin-odegaard'},
    {'id': 574645,  'slug': 'mikel-merino'},
    {'id': 1031325, 'slug': 'martin-zubimendi'},
    {'id': 654096,  'slug': 'declan-rice'},
    {'id': 266520,  'slug': 'christian-norgaard'},
    {'id': 1635773, 'slug': 'max-dowman'},
    {'id': 818975,  'slug': 'eberechi-eze'},
    {'id': 961995,  'slug': 'bukayo-saka'},
    {'id': 1084981, 'slug': 'noni-madueke'},
    {'id': 1021586, 'slug': 'gabriel-martinelli'},
    {'id': 318615,  'slug': 'leandro-trossard'},
    {'id': 576165,  'slug': 'gabriel-jesus'},
    {'id': 749736,  'slug': 'kai-havertz'},
    {'id': 664500,  'slug': 'viktor-gyokeres'},
]

COMP_MAP   = {
    47: 'PL', 42: 'UCL', 132: 'FAC', 133: 'EFL',
    # U21 스쿼드 선수들의 실제 출전 대회 (Arsenal U21 fotmob 페이지에서 확인)
    9084: 'PL2', 142: 'EFLT', 9741: 'UYL',
}
COMP_NAMES = {
    'PL': '프리미어리그', 'UCL': '챔피언스리그', 'FAC': 'FA컵', 'EFL': '카라바오컵',
    'PL2': '프리미어리그 2', 'EFLT': 'EFL 트로피', 'UYL': '유스리그',
}


# ── 유틸 ──────────────────────────────────────────

def season_start_date(season_name: str) -> str:
    """
    '2025/2026' → '2025-07-01'
    매 시즌 자동 계산 — 수동 수정 불필요
    """
    try:
        start_year = int(season_name.split('/')[0])
        return f'{start_year}-07-01'
    except Exception:
        # fallback: 4년 전 날짜 (거의 모든 경기 포함)
        return f'{datetime.now(timezone.utc).year - 1}-07-01'


def current_season_name_now() -> str:
    """
    오늘 날짜 기준 "진짜" 현재 시즌('2025/2026' 형식)을 계산한다 — 선수
    개인의 Fotmob statSeasons에서 뽑는 게 아니다. 이번 시즌에 한 경기도
    안 뛴 선수는 Fotmob이 그 선수의 statSeasons에 이번 시즌 항목 자체를
    안 만들어서, "선수 데이터에서 현재 시즌을 추정"하면 그런 선수는
    저번 시즌으로 잘못 판정된다(→ 저번 시즌 스탯이 섞여 나오는 버그의 원인).
    시즌 시작을 7월로 잡는다(북반구 축구 시즌 관례).
    """
    now = datetime.now(timezone.utc)
    if now.month >= 7:
        return f'{now.year}/{now.year + 1}'
    return f'{now.year - 1}/{now.year}'


def fetch_player(player_id, slug):
    """Fotmob 선수 페이지 HTML에서 __NEXT_DATA__ 파싱"""
    url = f'https://www.fotmob.com/ko/players/{player_id}/{slug}'
    try:
        r = requests.get(url, headers=HEADERS, timeout=15)
        if r.status_code != 200:
            print(f'  ❌ HTTP {r.status_code}')
            return None
        m = re.search(
            NEXT_DATA_RE,
            r.text, re.DOTALL
        )
        if not m:
            print(f'  ❌ __NEXT_DATA__ 없음')
            return None
        data = json.loads(m.group(1))['props']['pageProps']['data']
        return data
    except Exception as e:
        print(f'  ❌ 에러: {e}')
        return None


def fetch_player_stats_for_season(player_id, entry_id):
    """
    Fotmob의 시즌/대회 선택 드롭다운이 실제로 호출하는 API.
    firstSeasonStats는 Fotmob이 "가장 최근"으로 잡은 시즌(월드컵 등)만 주는데,
    이 엔드포인트는 entryId(statSeasons[].tournaments[].entryId)로 특정
    대회의 슛맵/히트맵/스탯을 정확히 지정해서 받아올 수 있다.
    """
    url = 'https://www.fotmob.com/api/data/playerStats'
    try:
        r = fotmob_api_get(url, {'playerId': player_id, 'seasonId': entry_id, 'isFirstSeason': 'false'})
        if r.status_code != 200:
            return None
        return r.json()
    except Exception:
        return None


def _get_primary_pos_key(pos_desc):
    if not pos_desc:
        return ''
    primary = pos_desc.get('primaryPosition') or {}
    if primary and primary.get('key'):
        return primary['key']
    positions = pos_desc.get('positions') or []
    main = next((p for p in positions if p.get('isMainPosition')), None)
    if main:
        return (main.get('strPos') or {}).get('key', '')
    if positions:
        best = max(positions, key=lambda p: p.get('occurences', 0))
        return (best.get('strPos') or {}).get('key', '')
    return ''


def _pos_to_group(pos_key):
    pos_key = (pos_key or '').lower()
    if 'keeper' in pos_key or pos_key == 'gk':
        return 'GK'
    if any(x in pos_key for x in ['back', 'defender', 'centreback', 'wingback']):
        return 'DF'
    if any(x in pos_key for x in ['forward', 'striker', 'centreforward', 'winger']):
        return 'FW'
    if any(x in pos_key for x in ['midfielder', 'midfield']):
        return 'MF'
    return 'MF'


# ── 핵심: 대회별 스탯 집계 ──────────────────────────

def _collect_comp_stats(recent_matches, season_start):
    """
    recentMatches 에서 현재 시즌(season_start 이후)만 필터링해
    대회별 스탯 딕셔너리를 반환한다.
    """
    comp_stats = {}

    for match in recent_matches:
        # ── 날짜 추출 (다양한 키 대응) ──
        date_obj  = match.get('matchDate') or match.get('date') or {}
        match_utc = date_obj.get('utcTime', '') if isinstance(date_obj, dict) else str(date_obj)

        # 현재 시즌 외 경기 제외 (자동 계산된 season_start 사용)
        if match_utc < season_start:
            continue

        league_id = match.get('leagueId')
        comp = COMP_MAP.get(league_id)
        if not comp:
            continue

        if comp not in comp_stats:
            comp_stats[comp] = {
                'name': COMP_NAMES.get(comp, comp),
                'appearances': 0,
                'starts': 0,
                'goals': 0,
                'assists': 0,
                'yellowCards': 0,
                'redCards': 0,
                'minutesPlayed': 0,
                'cleanSheets': 0,
                'goalsConceded': 0,
                'rating_sum': 0.0,
                'rating_count': 0,
            }
        c = comp_stats[comp]

        on_bench = match.get('onBench', True)
        minutes  = match.get('minutesPlayed', 0) or 0

        if not on_bench and minutes > 0:
            c['appearances']  += 1
            if minutes >= 45:
                c['starts'] += 1
            c['goals']       += match.get('goals', 0) or 0
            c['assists']     += match.get('assists', 0) or 0
            c['yellowCards'] += match.get('yellowCards', 0) or 0
            c['redCards']    += match.get('redCards', 0) or 0
            c['minutesPlayed'] += minutes

            # 클린시트 / 실점
            home_score = match.get('homeScore')
            away_score = match.get('awayScore')
            is_home    = match.get('isHomeTeam', True)
            if home_score is not None and away_score is not None:
                conceded = (away_score if is_home else home_score) or 0
                c['goalsConceded'] += conceded
                if conceded == 0:
                    c['cleanSheets'] += 1

            # 평점
            rating = (match.get('ratingProps') or {}).get('rating')
            if rating:
                try:
                    c['rating_sum']   += float(rating)
                    c['rating_count'] += 1
                except Exception:
                    pass

    # 평균 평점 계산 & 내부 집계 키 제거
    for c in comp_stats.values():
        c['avgRating'] = (
            round(c['rating_sum'] / c['rating_count'], 1)
            if c['rating_count'] > 0 else None
        )
        del c['rating_sum']
        del c['rating_count']

    return comp_stats


# ── 메인 파싱 ──────────────────────────────────────

# 현재 소속 판정 — 아카데미 명단에 "지금 아스날 선수가 아닌 사람"이 섞여 들어오는 걸 막는다.
# 실측으로 43명 중 5명이 문제였다(2026-09):
#   - Fotmob U21 목록이 늦게 갱신돼 떠난 선수가 남음(무소속 2명)
#   - 공홈 이름을 Fotmob에서 검색할 때 동명이인이 걸림(1명, 아스날 경력 자체가 없음)
#   - 임대 나간 선수 2명(공홈 명단에 있는 게 맞음 — 빼지 않고 표시만 붙인다)
# 판정은 선수 상세(playerData)에 이미 들어있는 primaryTeam/careerHistory로만 하므로 추가 요청이 없다.
ARSENAL_TEAM_ID = 9825
ARSENAL_RE = re.compile(r'^Arsenal( U\d\d)?$', re.I)
# 유스 경력의 팀명은 U21/U19/U18/Under 17/FC U15 등 표기가 제각각이라 넓게 잡는다.
ARSENAL_YOUTH_RE = re.compile(r'^Arsenal( FC)? (U|Under)\s?\d\d$', re.I)


def _career_entries(data, category):
    items = ((data.get('careerHistory') or {}).get('careerItems') or {}).get(category) or {}
    return items.get('teamEntries') or []


def _transfer_kind(entry):
    """경력 한 줄의 이적 형태 — 'loan'(임대) | 'return'(임대 복귀) | None(완전 이적).

    Fotmob transferType은 on_loan / back_from_loan 두 가지를 쓴다. 둘 다 'loan'이 들어 있어서
    문자열만 보면 임대 복귀까지 임대로 잡힌다(실측: 카비아의 아스날 복귀 기간이 임대로 표시됐다).
    """
    tt = entry.get('transferType') or {}
    key = (tt.get('localizationKey') or tt.get('text') or '').lower().replace(' ', '_')
    if 'back' in key or 'return' in key:
        return 'return'
    if 'loan' in key:
        return 'loan'
    return None


def _is_loan_entry(entry):
    return _transfer_kind(entry) == 'loan'


def squad_membership(data):
    """(상태, 임대정보) — 상태: 'ours' | 'loan' | 'gone'"""
    pt = data.get('primaryTeam') or {}
    team_name = (pt.get('teamName') or '').strip()
    if ARSENAL_RE.match(team_name):
        return 'ours', None

    # 현 소속이 비어 있어도 아스날 유스에 아직 등록돼 있으면 우리 선수다 — Fotmob이
    # 프리시즌에 1군 명단에 잠깐 오른 걸 "일주일짜리 이적"으로 기록하면서 primaryTeam을
    # 비워버리는 경우가 있다(실측: 코플리·아구스티엔 — 둘 다 U21 경력은 '활동 중'이었다).
    # 이걸 안 보면 멀쩡한 아카데미 선수가 명단에서 빠진다.
    youth_active = any(
        e.get('active') and ARSENAL_YOUTH_RE.match((e.get('team') or '').strip())
        for e in _career_entries(data, 'youth')
    )
    if youth_active and not pt.get('onLoan'):
        return 'ours', None

    # 임대는 primaryTeam이 임대 간 팀으로 바뀌고 onLoan=true가 된다 — 원소속이 아스날인지
    # 경력으로 한 번 더 확인한다(다른 팀 임대 선수가 이름만 같아 섞이는 걸 막는다).
    senior = _career_entries(data, 'senior')
    from_arsenal = any(
        e.get('teamId') == ARSENAL_TEAM_ID or ARSENAL_RE.match((e.get('team') or '').strip())
        for e in senior
    ) or youth_active
    # 경력 항목에도 임대 표시가 있다(transferType.localizationKey == 'on_loan') — primaryTeam의
    # onLoan만 보면 그 값이 빠진 경우를 놓친다. 둘 중 하나라도 임대면 임대로 본다.
    # 지금 진행 중인 임대 항목에서 종료일도 같이 가져와 "○○까지"를 화면에 보여준다.
    active_loan = next(
        (e for e in senior
         if e.get('active') and _is_loan_entry(e) and (e.get('teamId') == pt.get('teamId') or not pt.get('teamId'))),
        None,
    )
    if from_arsenal and team_name and (pt.get('onLoan') or active_loan):
        info = {'team': team_name, 'teamId': pt.get('teamId')}
        if active_loan and active_loan.get('endDate'):
            info['until'] = active_loan['endDate'][:10]   # YYYY-MM-DD
        return 'loan', info
    return 'gone', None


def parse_stats(data, squad_levels=None):
    squad_levels = squad_levels or ['first']
    if not data:
        return None

    player_id = data.get('id')

    # ── 현재 시즌 자동 감지 ──
    # 예전엔 이 선수의 statSeasons에서 현재 시즌을 "추정"했는데, 이번 시즌
    # 한 경기도 안 뛴 선수는 Fotmob이 statSeasons에 이번 시즌 항목 자체를
    # 안 만들어줘서 추정이 저번 시즌으로 잘못 떨어지고, 그 결과 이번 시즌
    # 스탯 자리에 저번 시즌 스탯이 섞여 나왔다. 현재 시즌은 오늘 날짜로
    # 계산한 진짜 값(current_season_name_now)을 그대로 쓰고, 선수의
    # statSeasons는 "그 시즌에 해당하는 entryId를 찾는 용도"로만 쓴다 —
    # 못 찾으면(=이번 시즌 미출전) club_season이 None이 되고, 아래에서
    # 스탯/슛맵/히트맵을 전부 비워둔 채로 둔다(저번 시즌 값으로 채우지 않음).
    stat_seasons = data.get('statSeasons') or []
    current_season_name = current_season_name_now()
    club_season = next((s for s in stat_seasons if s.get('seasonName') == current_season_name), None)
    season_start = season_start_date(current_season_name)
    # firstSeasonStats(슛맵/히트맵/topStatCard 원본)는 Fotmob이 statSeasons[0]로
    # 잡은 시즌 기준으로 내려오는데, 그게 진짜 현재 시즌이 아니면(이번 시즌
    # 미출전이라 그 자리에 저번 시즌이나 국가대표 소집 시즌이 들어온 경우)
    # 신뢰할 수 없다 — 진짜 현재 시즌과 정확히 일치할 때만 폴백으로 쓴다.
    first_season_reliable = bool(stat_seasons) and stat_seasons[0].get('seasonName') == current_season_name

    result = {
        'id':           player_id,
        'squadLevels':  squad_levels,  # ['first'] | ['academy'] | ['first','academy'] 등
        'name':         data.get('name', ''),
        'fotmobPhoto':  f'https://images.fotmob.com/image_resources/playerimages/{player_id}.png' if player_id else None,
        'nationality':  '',
        'position':     _get_primary_pos_key(data.get('positionDescription', {})),
        'posGroup':     _pos_to_group(_get_primary_pos_key(data.get('positionDescription', {}))),
        'jersey':       '',
        'age':          None,
        'height':       '',
        'preferredFoot': '',
        'marketValue':  None,
        'contractEnd':  None,
        'positionLabel': '',
        'career':       [],
        'competitions': {},
        'stats':        {},
        'traits':       None,
        'shotmap':      [],
        'heatmap':      [],
        'season':       current_season_name,
        # 임대 나간 선수만 채워진다(없으면 None) — 화면이 "임대" 배지와 임대 팀 표기에 쓴다.
        'loan':         squad_membership(data)[1],
    }

    # ── 기본 정보 ──
    for info in data.get('playerInformation') or []:
        title   = (info.get('title') or '').lower()
        val     = info.get('value', {}) or {}
        fallback = val.get('fallback', '') if isinstance(val, dict) else str(val)
        number   = val.get('numberValue') if isinstance(val, dict) else None

        if title == 'height':
            result['height'] = fallback
        elif title in ('shirt', 'shirt number'):
            result['jersey'] = str(number or '')
        elif title == 'age':
            result['age'] = number or fallback
        elif title in ('preferred foot', 'foot'):
            result['preferredFoot'] = fallback
        elif title in ('country', 'nationality', 'nation'):
            result['nationality'] = fallback

    if not result.get('nationality'):
        result['nationality'] = data.get('citizenship', '')

    if not result.get('jersey') and player_id in JERSEY_OVERRIDES:
        result['jersey'] = JERSEY_OVERRIDES[player_id]

    # ── 계약 만료 ──
    ce = data.get('contractEnd') or {}
    if ce:
        result['contractEnd'] = (ce.get('utcTime') or '')[:10]

    # ── 이적 가치 (최신) ──
    mv_raw  = data.get('marketValues') or {}
    mv_data = mv_raw.get('values', []) if mv_raw else []
    if mv_data:
        latest = mv_data[-1]
        result['marketValue'] = {
            'value':    latest.get('value'),
            'currency': latest.get('currency', 'EUR'),
        }

    # ── 포지션 레이블 ──
    pos_desc = data.get('positionDescription') or {}
    pos_list = pos_desc.get('positions') or []
    primary_label = (pos_desc.get('primaryPosition') or {}).get('label', '')
    if not primary_label:
        main = next((p for p in pos_list if p.get('isMainPosition')), None)
        if main:
            primary_label = (main.get('strPos') or {}).get('label', '')
        elif pos_list:
            best = max(pos_list, key=lambda p: p.get('occurences', 0))
            primary_label = (best.get('strPos') or {}).get('label', '')
    result['positionLabel'] = primary_label

    # ── 대회별 스탯 (현재 시즌만, 자동 필터) ──
    recent_raw = data.get('recentMatches', {})
    recent = (
        list(recent_raw.values()) if isinstance(recent_raw, dict)
        else (recent_raw if isinstance(recent_raw, list) else [])
    )
    result['competitions'] = _collect_comp_stats(recent, season_start)

    # ── 슛맵/히트맵/전체 스탯 ──
    # firstSeasonStats는 Fotmob이 statSeasons[0]로 잡은 시즌(월드컵 등 국가대표
    # 소집일 수 있음) 기준이라 신뢰할 수 없다. 대신 Fotmob 시즌 선택 드롭다운이
    # 실제로 호출하는 playerStats API를 club_season의 각 대회 entryId로 직접
    # 불러와 PL/FAC/EFL/UCL 슛맵·히트맵을 정확히 합친다.
    shotmap = []
    heatmap_coords = []
    all_stats = {}
    pl_stats_used = False
    if club_season:
        for t in club_season.get('tournaments') or []:
            comp = COMP_MAP.get(t.get('tournamentId'))
            if not comp or not t.get('entryId'):
                continue
            season_stats = fetch_player_stats_for_season(player_id, t['entryId'])
            time.sleep(0.4)
            if not season_stats:
                continue
            for s in season_stats.get('shotmap') or []:
                end_x, end_y = None, None
                if s.get('isBlocked') and s.get('blockedX') is not None and s.get('blockedY') is not None:
                    end_x, end_y = s['blockedX'], s['blockedY']
                elif s.get('goalCrossedY') is not None:
                    end_x, end_y = 105, s['goalCrossedY']  # 105 = 실제 골라인(PITCH_LEN)
                shotmap.append({
                    'x':        s.get('x'),
                    'y':        s.get('y'),
                    'endX':     end_x,
                    'endY':     end_y,
                    'min':      s.get('min'),
                    'xg':       round(s.get('expectedGoals') or 0, 3),
                    'xgot':     round(s['expectedGoalsOnTarget'], 3) if s.get('expectedGoalsOnTarget') is not None else None,
                    'event':    'goal' if s.get('eventType') == 'Goal' else
                                'ownGoal' if s.get('isOwnGoal') else
                                'blocked' if s.get('isBlocked') else
                                'onTarget' if s.get('isOnTarget') else 'off',
                    'situation': s.get('situation'),
                    'shotType': s.get('shotType'),
                    'comp':     comp,
                    'match': {
                        'home': s.get('homeTeamName'),
                        'away': s.get('awayTeamName'),
                        'homeId': s.get('homeTeamId'),
                        'awayId': s.get('awayTeamId'),
                        'homeScore': s.get('homeScore'),
                        'awayScore': s.get('awayScore'),
                        'date': s.get('matchDate'),
                    },
                })
            for pt in (season_stats.get('heatmap') or {}).get('coordinates') or []:
                heatmap_coords.append({'x': pt.get('x'), 'y': pt.get('y'), 'comp': comp})
            # PL을 대표 대회 스탯(고급 지표)으로 사용 — 나머지 선수들과 동일 기준
            if comp == 'PL' and not pl_stats_used:
                pl_stats_used = True
                for group in (season_stats.get('statsSection') or {}).get('items') or []:
                    for stat in group.get('items') or []:
                        key = stat.get('localizedTitleId') or stat.get('title', '').lower().replace(' ', '_')
                        all_stats[key] = {
                            'value':      stat.get('statValue'),
                            'per90':      round(stat.get('per90', 0), 2),
                            'percentile': round(stat.get('percentileRank', 0)),
                        }
                for stat in (season_stats.get('topStatCard') or {}).get('items') or []:
                    key = stat.get('localizedTitleId') or stat.get('title', '').lower().replace(' ', '_')
                    if key not in all_stats:
                        all_stats[key] = {
                            'value':      stat.get('statValue'),
                            'per90':      round(stat.get('per90', 0), 2),
                            'percentile': round(stat.get('percentileRank', 0)),
                        }

    # 위 API 호출이 전부 실패한 경우(네트워크 등)에는 기존 firstSeasonStats로
    # 폴백하되, first_season_reliable(=firstSeasonStats가 진짜 현재 시즌
    # 기준일 때)일 때만 쓴다 — 이번 시즌 미출전 선수는 여기서 걸러져서
    # all_stats/shotmap이 빈 채로 남는다(저번 시즌 값으로 안 채워짐).
    if not pl_stats_used and first_season_reliable:
        first_stats = data.get('firstSeasonStats') or {}
        stats_section = first_stats.get('statsSection') or {}
        for group in stats_section.get('items') or []:
            for stat in group.get('items') or []:
                key = stat.get('localizedTitleId') or stat.get('title', '').lower().replace(' ', '_')
                all_stats[key] = {
                    'value':      stat.get('statValue'),
                    'per90':      round(stat.get('per90', 0), 2),
                    'percentile': round(stat.get('percentileRank', 0)),
                }
        for stat in (first_stats.get('topStatCard') or {}).get('items') or []:
            key = stat.get('localizedTitleId') or stat.get('title', '').lower().replace(' ', '_')
            if key not in all_stats:
                all_stats[key] = {
                    'value':      stat.get('statValue'),
                    'per90':      round(stat.get('per90', 0), 2),
                    'percentile': round(stat.get('percentileRank', 0)),
                }
        if not shotmap:
            match_league = {m.get('id'): m.get('leagueId') for m in recent if m.get('id') is not None}
            for s in first_stats.get('shotmap') or []:
                comp = COMP_MAP.get(match_league.get(s.get('matchId')))
                if not comp:
                    continue
                end_x, end_y = None, None
                if s.get('isBlocked') and s.get('blockedX') is not None and s.get('blockedY') is not None:
                    end_x, end_y = s['blockedX'], s['blockedY']
                elif s.get('goalCrossedY') is not None:
                    end_x, end_y = 105, s['goalCrossedY']
                shotmap.append({
                    'x': s.get('x'), 'y': s.get('y'), 'endX': end_x, 'endY': end_y,
                    'min': s.get('min'), 'xg': round(s.get('expectedGoals') or 0, 3),
                    'xgot': round(s['expectedGoalsOnTarget'], 3) if s.get('expectedGoalsOnTarget') is not None else None,
                    'event': 'goal' if s.get('eventType') == 'Goal' else
                             'ownGoal' if s.get('isOwnGoal') else
                             'blocked' if s.get('isBlocked') else
                             'onTarget' if s.get('isOnTarget') else 'off',
                    'situation': s.get('situation'), 'shotType': s.get('shotType'), 'comp': comp,
                    'match': {
                        'home': s.get('homeTeamName'), 'away': s.get('awayTeamName'),
                        'homeId': s.get('homeTeamId'), 'awayId': s.get('awayTeamId'),
                        'homeScore': s.get('homeScore'), 'awayScore': s.get('awayScore'),
                        'date': s.get('matchDate'),
                    },
                })
        if not heatmap_coords and first_season_reliable:
            # firstSeasonStats는 보통 PL 기준으로 내려온다 (검증됨)
            heatmap_coords = [
                {'x': pt.get('x'), 'y': pt.get('y'), 'comp': 'PL'}
                for pt in (first_stats.get('heatmap') or {}).get('coordinates') or []
            ]

    result['stats'] = all_stats
    result['shotmap'] = shotmap
    result['heatmap'] = heatmap_coords

    # ── 핵심 지표 보정 ──
    # firstSeasonStats(topStatCard 등)는 정상적인 경우 프리미어리그 단일 대회
    # 기준인데, Fotmob이 "가장 최근 시즌"을 월드컵 등 국가대표 소집으로 잡은
    # 선수는 이 값이 전부 그쪽 기준으로 나온다. competitions.PL(이미 올바르게
    # 필터링됨)로 덮어써서 나머지 선수들과 동일한 프리미어리그 기준으로 맞춘다.
    pl = result['competitions'].get('PL')
    if pl:
        def _override(key, value):
            prev = all_stats.get(key, {})
            all_stats[key] = {
                'value':      str(value),
                'per90':      prev.get('per90', 0),
                'percentile': prev.get('percentile', 0),
            }

        _override('goals', pl['goals'])
        _override('assists', pl['assists'])
        _override('matches_uppercase', pl['appearances'])
        _override('player_started_matches', pl['starts'])
        _override('minutes_played', pl['minutesPlayed'])
        _override('yellow_cards', pl['yellowCards'])
        _override('red_cards', pl['redCards'])
        if pl['avgRating']:
            _override('rating', pl['avgRating'])

    # ── traits (레이더 차트) ──
    # Fotmob 페이지 기본 노출 시즌 기준이라 이번 시즌 미출전 선수는 저번
    # 시즌 레이더가 나올 수 있다 — club_season(이번 시즌 항목)이 있을 때만 쓴다.
    traits_raw = data.get('traits') or {} if club_season else {}
    if traits_raw and traits_raw.get('items'):
        result['traits'] = {
            'title': traits_raw.get('title', ''),
            'items': [
                {
                    'key':   item.get('key'),
                    'title': item.get('title'),
                    'value': round((item.get('value') or 0) * 100),
                }
                for item in traits_raw.get('items') or []
            ],
        }

    # ── 경력 ──
    career_entries = (
        ((data.get('careerHistory') or {})
            .get('careerItems') or {})
            .get('senior') or {}
    ).get('teamEntries') or []
    result['career'] = [
        {
            'team':        e.get('team'),
            # 팀 로고 주소를 만들 수 있게 id도 같이 저장한다(상세모달 헤더 엠블럼).
            'teamId':      e.get('teamId'),
            'startDate':   (e.get('startDate') or '')[:7],
            'endDate':     (e.get('endDate') or '')[:7] or None,
            'active':      e.get('active', False),
            'appearances': e.get('appearances'),
            'goals':       e.get('goals'),
            'assists':     e.get('assists'),
            # 이적 형태(Fotmob transferType) — 선수 상세 경력 탭이 "임대"/"임대 복귀"로 표시한다.
            'transfer':    _transfer_kind(e),
            'loan':        _is_loan_entry(e),
        }
        for e in career_entries[:8]
    ]
    # 유스 경력(U21/U19/U18) — 시즌별 소속 표기에 쓴다. 1군 경력만 보면 시즌 중간에 잠깐 생긴
    # 1군 등록 때문에 그 시즌 내내 1군이었던 것처럼 보인다(실측: 오닐의 25-26 시즌).
    result['youthCareer'] = [
        {
            'team':      e.get('team'),
            'teamId':    e.get('teamId'),
            'startDate': (e.get('startDate') or '')[:7],
            'endDate':   (e.get('endDate') or '')[:7] or None,
            'active':    e.get('active', False),
        }
        for e in (_career_entries(data, 'youth') or [])[:8]
    ]

    # squadLevels는 출전 기록이 아니라 순수 스쿼드 "등록" 여부로만 정해진다
    # (main()에서 1군/아카데미 명단 소스별로 태깅) — 아카데미 선수가 로테이션
    # 경기에 한 번 올라갔다고 1군으로 뜨는 걸 막기 위해, 출전 기록 기반으로
    # squadLevels를 자동으로 올려주던 보정 로직은 없앴다. 대신 아카데미 탭에서
    # 열었을 때는 1군 대회 출전 기록도 같이 보여준다(openPlayerModal 참고).

    return result


# ── Git push ───────────────────────────────────────

def git_push(filepath):
    try:
        paths = [filepath] if not isinstance(filepath, list) else filepath
        for p in paths:
            subprocess.run(['git', 'add', str(p)], check=True)
        msg    = f'📊 Fotmob stats update {datetime.now().strftime("%Y-%m-%d %H:%M")}'
        result = subprocess.run(['git', 'diff', '--staged', '--quiet'])
        if result.returncode != 0:
            subprocess.run(['git', 'commit', '-m', msg], check=True)
            subprocess.run(['git', 'push'],              check=True)
            print('✅ GitHub push 완료!')
        else:
            print('⚠️  변경사항 없음 — push 스킵')
    except subprocess.CalledProcessError as e:
        print(f'❌ git 오류: {e}')


# ── 실행 ──────────────────────────────────────────

def main():
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)

    # 1군은 더 이상 여기서 안 긁는다 — api/football.js가 Fotmob 팀 API
    # (/api/data/teams?id=9825)로 직접 실시간 조회하도록 바뀌어서, 이 무거운
    # "선수 한 명씩 상세 스크래핑" 루프에 1군을 넣는 게 그냥 낭비다.
    #
    # 아카데미는 U21/U18을 따로 안 나누고 "academy" 하나로 묶어서, 공홈 명단을
    # 기준으로 이름마다 Fotmob 검색으로 ID를 찾는다(팀 스쿼드 목록보다
    # 누락이 적음). 두 아카데미 소스(U21 목록/공홈 명단)에 동시에 이름이
    # 올라오는 선수는 squadLevels에 중복 없이 합쳐진다.
    by_id = {}
    order = []

    def add_member(member, level):
        if member['id'] not in by_id:
            by_id[member['id']] = {**member, 'squadLevels': []}
            order.append(member['id'])
        if level not in by_id[member['id']]['squadLevels']:
            by_id[member['id']]['squadLevels'].append(level)

    # 아카데미 1차: Fotmob 자체 U21 스쿼드 목록 페이지(기존 방식) — 안전망으로
    # 계속 유지한다. 공홈 크롤이 막히더라도(아래) 최소한 이 정도는 잡힌다.
    print('🔍 Fotmob u21 스쿼드 크롤 중... (team 950214, 안전망)')
    u21_fallback_squad = fetch_squad_for_team(950214, 'arsenal-u21')
    for m in u21_fallback_squad:
        add_member(m, 'academy')
    print(f'  → academy (Fotmob u21 목록): {len(u21_fallback_squad)}명')

    # 아카데미 2차: 공홈 명단 → Fotmob 검색으로 보강. headless=False로 실제
    # 브라우저 창을 띄워야 Akamai 봇 차단(403)을 피할 수 있다(직접 확인함) —
    # 그래도 막히면 fetch_arsenal_com_names가 빈 리스트를 반환하고 위
    # 안전망만 남는다.
    print('🔍 arsenal.com 아카데미 명단 크롤 중... (공홈, 위 목록의 누락분 보강용)')
    academy_names = fetch_arsenal_com_names('academy')
    print(f'  → 공홈 아카데미 명단: {len(academy_names)}명')
    academy_found = 0
    for name in academy_names:
        resolved = resolve_fotmob_id_by_name(name)
        time.sleep(0.5)  # 검색 API 예의상 텀
        if resolved is None:
            print(f'  경고: Fotmob에 아예 없음: {name}')
            continue
        add_member({'id': resolved['id'], 'slug': resolved['slug']}, 'academy')
        academy_found += 1
    if academy_names:
        print(f'  → 아카데미(공홈): {academy_found}/{len(academy_names)}명 매칭')

    tagged_squad = [by_id[pid] for pid in order]

    print(f'🔍 Fotmob 선수 스탯 스크래핑 시작 (총 {len(tagged_squad)}명)')

    players = []
    detected_season = None

    for i, p in enumerate(tagged_squad):
        print(f'  [{i+1}/{len(tagged_squad)}] ({"/".join(p["squadLevels"])}) {p["slug"]}...', end=' ', flush=True)
        data = fetch_player(p['id'], p['slug'])
        if data:
            try:
                parsed = parse_stats(data, squad_levels=p['squadLevels'])
            except Exception as e:
                # 선수 한 명의 데이터 구조가 예상과 달라도(특히 U21처럼
                # 필드가 비어있는 경우가 많은 스쿼드) 전체 스크래핑이 죽지
                # 않도록 여기서 잡고 다음 선수로 넘어간다.
                print(f'파싱 에러: {e}')
                parsed = None
            status, loan_info = squad_membership(data)
            if status == 'gone':
                # 지금 아스날 선수가 아니다 — 명단에서 뺀다(위 squad_membership 주석 참고).
                now_at = ((data.get('primaryTeam') or {}).get('teamName') or '무소속')
                print(f'제외: 현재 소속 {now_at}')
                parsed = None
            if parsed:
                if loan_info:
                    print(f'(임대: {loan_info["team"]}) ', end='')
                players.append(parsed)
                if not detected_season:
                    detected_season = parsed.get('season', '')
                print(f'✅ {parsed["name"]} ({parsed.get("season","")})')
            else:
                print('파싱 실패')
        else:
            print('건너뜀')
        time.sleep(2)

    output = {
        'updated_at': datetime.now(timezone.utc).isoformat(),
        'season':     detected_season or 'unknown',
        'source':     'Fotmob',
        'players':    players,
    }

    with open(OUTPUT_PATH, 'w', encoding='utf-8') as f:
        json.dump(output, f, ensure_ascii=False, indent=2)

    print(f'\n✅ 완료! {len(players)}명 → {OUTPUT_PATH}  (시즌: {detected_season})')

    if GITHUB_TOKEN:
        git_push([OUTPUT_PATH])
    else:
        print('\n⚠️  GITHUB_TOKEN 미설정 — 수동으로 git push 해주세요')
        print('   git add arsenal-dashboard/public/data/players.json')
        print('   git commit -m "📊 stats update"')
        print('   git push')


if __name__ == '__main__':
    main()

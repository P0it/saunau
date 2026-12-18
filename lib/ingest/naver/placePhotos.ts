/**
 * 네이버 플레이스 **업체제공 사진** + 업종(category) 수집 — pcmap `/home` SSR 파싱.
 *
 * 2026-06 조사에서 "매장사진은 캡차로 막힘"으로 결론났었는데, 그건 `/photo` 페이지와
 * `pcmap-api…/graphql` XHR 경로 이야기다. `/home` SSR 은 캡차 없이 열리고
 * (crawl:naver-info 가 영업시간 때문에 이미 매번 받아온다) 그 `__APOLLO_STATE__` 안에
 * 사진 원본 URL 이 그대로 들어 있다.
 *
 * ⚠ 원시 HTML 을 정규식으로 긁으면 favicon 만 나온다 — 2026-06 조사가 여기 걸렸다.
 *    반드시 `__APOLLO_STATE__` 를 **JSON 파싱**해서 노드를 훑을 것.
 *
 * 출처가 기계 판독 가능하게 갈린다(구글 Places 엔 없는 정보다 — 거긴 업주 여부를 알 방법이 없다):
 *
 *   업체제공   id="business_N"  mediaSource="business"  ldb-phinf.pstatic.net       author 없음
 *   방문자리뷰 id="visitor_N"                           pup-review-phinf.pstatic.net author 닉네임
 *   블로그연동 id="visitor_N"                                                        author + linkUrl
 *
 * 우리는 **업체제공만** 쓴다. 방문자·블로그 사진은 저작자가 개인이라 건드리지 않는다.
 */
const HOME_ENDPOINT = "https://pcmap.place.naver.com/place";

// placeInfo.ts 와 같은 표준 브라우저 헤더(차단 회피용 표준 헤더; 우회/위장 목적 아님).
const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
  Referer: "https://pcmap.place.naver.com/",
};

export interface NaverBusinessPhoto {
  /** 업체가 올린 원본 이미지 URL(ldb-phinf). 다운로드·source_url 용. */
  originalUrl: string;
  width: number | null;
  height: number | null;
}

export interface NaverPlaceHome {
  /** 네이버 등록 업종. 예: "목욕탕,사우나" · "찜질방" · "헬스장" · "중식당". */
  category: string | null;
  /** 플레이스에 등록된 상호(우리 상호와 대조해 매칭 검증에 쓴다). */
  placeName: string | null;
  /** 업체제공 사진(mediaSource="business")만. */
  businessPhotos: NaverBusinessPhoto[];
  /** 방문자·블로그 사진 수(진단용 — 수집하지 않는다). */
  visitorPhotoCount: number;
}

/** `__APOLLO_STATE__ = {...}` 의 객체 리터럴만 잘라낸다(문자열 내 중괄호 무시). */
export function extractApolloRaw(html: string): string | null {
  const i = html.indexOf("__APOLLO_STATE__");
  if (i < 0) return null;
  const start = html.indexOf("{", i);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (esc) {
      esc = false;
      continue;
    }
    if (c === "\\") {
      esc = true;
      continue;
    }
    if (c === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return html.slice(start, j + 1);
  }
  return null;
}

type Node = Record<string, unknown>;

/** apollo state 에서 업종·상호·사진을 뽑는다. */
export function parsePlaceHome(
  state: Record<string, Node>,
  placeId: string,
): NaverPlaceHome {
  let category: string | null = null;
  let placeName: string | null = null;
  const businessPhotos: NaverBusinessPhoto[] = [];
  let visitorPhotoCount = 0;

  for (const [key, node] of Object.entries(state)) {
    if (!node || typeof node !== "object") continue;
    const typename = String(node.__typename ?? "");

    if (typename === "PlaceDetailTopPhotoItem") {
      const isBusiness =
        node.mediaSource === "business" || String(node.id ?? "").startsWith("business");
      if (!isBusiness) {
        visitorPhotoCount++;
        continue;
      }
      const url = typeof node.originalUrl === "string" ? node.originalUrl : null;
      if (!url) continue;
      businessPhotos.push({
        originalUrl: url,
        width: typeof node.width === "number" ? node.width : null,
        height: typeof node.height === "number" ? node.height : null,
      });
      continue;
    }

    // 업종·상호는 이 플레이스 자신의 노드에서 (다른 업소 노드가 섞여 있을 수 있다).
    const isSelf = String(node.id ?? "") === placeId || key.includes(placeId);
    if (typeof node.category === "string" && node.category) {
      if (isSelf || !category) category = node.category;
    }
    if (typeof node.name === "string" && node.name) {
      if (isSelf || !placeName) placeName = node.name;
    }
  }

  return { category, placeName, businessPhotos, visitorPhotoCount };
}

export interface HomeFetchResult {
  data: NaverPlaceHome | null;
  /** 캡차/차단/구조변경 — 스킵마커를 남기면 안 되는 실패. */
  blocked: boolean;
}

/** placeId → /home SSR 1회 요청. 사진·업종을 한 번에 받는다(추가 요청 없음). */
export async function fetchPlaceHome(placeId: string): Promise<HomeFetchResult> {
  let html: string;
  try {
    const r = await fetch(`${HOME_ENDPOINT}/${encodeURIComponent(placeId)}/home`, {
      headers: BROWSER_HEADERS,
    });
    if (!r.ok) return { data: null, blocked: true };
    html = await r.text();
  } catch {
    return { data: null, blocked: true };
  }
  const raw = extractApolloRaw(html);
  if (!raw) return { data: null, blocked: true };
  let state: Record<string, Node>;
  try {
    state = JSON.parse(raw) as Record<string, Node>;
  } catch {
    return { data: null, blocked: true };
  }
  return { data: parsePlaceHome(state, placeId), blocked: false };
}

/* ── 매칭 검증 ─────────────────────────────────────────────────────────────── */

// 업종 기반 매칭 검증은 lib/ingest/naver/category.ts 한 곳에 있다
// (사진 수집과 placeId 매칭이 같은 기준을 써야 하므로).
export { verifyCategory, type MatchVerdict } from "./category";

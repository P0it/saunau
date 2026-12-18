/**
 * Google Places API (New) — 매장 매칭 + 사진 reference 수집(공식 유료 API).
 *
 *  1) searchText : 상호+주소로 장소 1건 매칭 → place id + photos[](각 photo.name) 획득.
 *                  **사진 참조만** 받는다(Pro 등급). 영업시간·전화·웹사이트 같은 정보는
 *                  네이버 경로(crawl:naver-info)가 담당하며 여기서 받으면 요금 등급만 올라간다.
 *  2) photoMediaUrl : photo.name → 실제 이미지 바이트를 받는 미디어 URL(키 포함)
 *
 * ⚠ 미디어 URL엔 API 키가 들어가므로 DB(source_url)엔 **키 없는 photo.name**만 남긴다.
 *    수집한 바이트는 store.ts 가 우리 Storage(WebP)로 재호스팅한다(외부 핫링크 0).
 *
 * 사전: GCP 프로젝트에서 "Places API (New)" 사용 설정 + 결제 활성화 + GOOGLE_MAPS_API_KEY.
 */
const SEARCH_ENDPOINT = "https://places.googleapis.com/v1/places:searchText";

export function getGoogleKey(): string {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) {
    throw new Error("GOOGLE_MAPS_API_KEY 환경변수가 필요합니다(Places API New).");
  }
  return key;
}

export interface GooglePhotoRef {
  /** "places/{placeId}/photos/{photoRef}" — 키 미포함. DB source_url 로 안전. */
  name: string;
  widthPx?: number;
  heightPx?: number;
}

export interface GooglePlaceMatch {
  placeId: string;
  displayName: string | null;
  formattedAddress: string | null;
  photos: GooglePhotoRef[];
}

interface SearchTextResponse {
  places?: Array<{
    id?: string;
    displayName?: { text?: string };
    formattedAddress?: string;
    photos?: GooglePhotoRef[];
  }>;
}

/**
 * 상호+주소로 장소 1건 매칭(사진 reference 포함). 없으면 null.
 *
 * ⚠ 필드마스크는 **Pro 등급 필드만** 요청한다(월 5,000회 무료 · 이후 $32/1,000).
 *    Google 은 마스크에 포함된 **최고 등급 필드**로 요청 전체를 과금하므로 필드를 함부로 늘리지 말 것.
 *    특히 `places.websiteUri`·`rating`·`currentOpeningHours` 는 Enterprise 라 무료분이 1,000회로 줄어든다.
 *    2026-07 에 websiteUri 를 포함한 채 1,424회를 돌려 424회가 유료 구간으로 넘어간 전례가 있다
 *    (약 2만원). 영업시간·전화 등은 네이버 경로(crawl:naver-info)로 받으므로 여기서 필요 없다.
 */
export async function searchPlace(
  name: string,
  address: string | null,
  key: string,
): Promise<GooglePlaceMatch | null> {
  const textQuery = [name, address].filter(Boolean).join(" ");
  const r = await fetch(SEARCH_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      // Pro 등급 필드만(과금/페이로드 최소화). 추가 전 반드시 SKU 등급을 확인할 것.
      "X-Goog-FieldMask":
        "places.id,places.displayName,places.formattedAddress,places.photos",
    },
    body: JSON.stringify({
      textQuery,
      languageCode: "ko",
      regionCode: "KR",
      // 후보를 3건 받아 주소 검증을 통과하는 것만 채택한다.
      // Text Search 과금은 **요청 단위**라 결과를 3건 받아도 비용은 같다(1위만 받고 오매칭하는 게 손해).
      maxResultCount: 3,
    }),
  });
  if (!r.ok) {
    throw new Error(`Google searchText 실패: HTTP ${r.status} ${await r.text()}`);
  }
  const json = (await r.json()) as SearchTextResponse;
  const verified = (json.places ?? [])
    .filter((p) => p?.id)
    .map((p) => ({
      placeId: p.id!,
      displayName: p.displayName?.text ?? null,
      formattedAddress: p.formattedAddress ?? null,
      photos: (p.photos ?? []).filter((ph) => ph.name),
    }))
    .filter((c) => isSamePlace(name, address, c));
  if (!verified.length) return null;
  // 같은 건물에 업소가 여럿이면(예: 역삼동빌딩 4층 "나인사우나" / 5층 "나인")
  // 주소만으론 못 가른다 → 상호가 더 비슷한 쪽을 고른다.
  verified.sort((a, b) => nameScore(name, b.displayName) - nameScore(name, a.displayName));
  return verified[0];
}

/** 상호 근접도 — 완전일치 2 · 포함 1 · 그 외 0. 동일 건물 후보 정렬용. */
function nameScore(ours: string, theirs: string | null): number {
  if (!theirs) return 0;
  const a = norm(ours);
  const b = norm(theirs);
  if (a === b) return 2;
  return a.includes(b) || b.includes(a) ? 1 : 0;
}

/** 비교용 정규화 — 공백·괄호·기호 제거, 소문자. */
function norm(s: string): string {
  return s.replace(/[\s()（）·・,，.]/g, "").toLowerCase();
}

/**
 * 도로명 주소에서 "도로명 + 건물번호"를 뽑는다. 예) "언주로90길 12", "테헤란로 152".
 * 이게 같으면 사실상 같은 건물 → 매칭 근거로 충분하다.
 */
function roadKey(address: string): string | null {
  const m = address.match(/([가-힣A-Za-z0-9]+(?:대?로|길)\s*\d+(?:-\d+)?)(?!\S*(?:번길|길))/);
  return m ? norm(m[1]) : null;
}

/**
 * 구글 검색 1위를 그대로 믿으면 **엉뚱한 업소의 사진**이 들어온다.
 * 실제 사고: "나인"(강남 언주로90길 12 5층, 목욕장업)으로 검색해 동명의 카페가 매칭돼
 * 커피 사진이 대표 썸네일로 올라갔다. 상호가 일반명사형("나인"·"마루"·"여유"·"청담"…)이면
 * 목욕장업이 검색 랭킹에서 카페·식당에 밀리기 때문에 흔하게 터진다.
 *
 * 판정: 주소의 도로명+건물번호가 같으면 채택(같은 건물 = 같은 업소로 본다).
 *   도로명을 못 뽑는 지번 주소면 상호 완전일치로만 채택한다(느슨하게 풀지 말 것).
 */
export function isSamePlace(
  name: string,
  address: string | null,
  match: GooglePlaceMatch,
): boolean {
  const ourRoad = address ? roadKey(address) : null;
  const theirRoad = match.formattedAddress ? roadKey(match.formattedAddress) : null;
  if (ourRoad && theirRoad) return ourRoad === theirRoad;
  return Boolean(match.displayName) && norm(match.displayName!) === norm(name);
}

/** photo.name → 이미지 바이트 미디어 URL(키 포함). store 의 fetchUrl 로만 쓴다. */
export function photoMediaUrl(
  photoName: string,
  key: string,
  maxPx = 800,
): string {
  return (
    `https://places.googleapis.com/v1/${photoName}/media` +
    `?maxHeightPx=${maxPx}&maxWidthPx=${maxPx}&key=${encodeURIComponent(key)}`
  );
}

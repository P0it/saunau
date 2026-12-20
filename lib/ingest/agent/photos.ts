/**
 * 사진 에이전트 — 업체 사진이 없는 시설의 사진을 **블로그 후기·네이버 사진 탭**에서 찾는다.
 *
 *  1) 후보 수집(collectPhotoCandidates): 실제 Chrome 으로 페이지를 열어 <img> 를 모은다.
 *     - 블로그 후기: 공식 검색 API → 관련성 필터 → m.blog 본문의 사진(se-image-resource)만.
 *       스티커·지도·프로필 이미지는 제외. 원본은 ?type=w966 으로 받는다.
 *       글이 정말 이 시설 후기인지 본문까지 열어 가린다(postIsAbout) — 검수에서 실제로 걸린 유형:
 *       같은 상호의 다른 동네 가게, 상호가 지명·브랜드 일부로만 걸린 글('선주원남동', '라마르조코 코리아'),
 *       "도남탕이 문 닫아 신일탕에 갔다" 같은 지나가는 언급, 여러 곳을 묶은 정리 글.
 *     - 네이버 플레이스 사진 탭: 방문자·블로그 사진(blogfiles / pup-review-phinf).
 *  2) 다운로드·1차 거름(downloadCandidates): 작거나 GIF 이거나 같은 사진(경로 동일)이면 버린다.
 *  3) 선별(judgePhotos): 번호 붙인 모음 이미지(contact sheet)를 claude -p 가 **직접 보고**
 *     종류·품질을 매긴다. 목욕탕이라 사람이 찍힌 사진은 무조건 제외.
 *  4) 재확인(recheckPhotos): 고른 사진만 크게 다시 보여 주고 사람·무관 사진을 한 번 더 뺀다.
 *  5) 크롭(cropForGallery): 4:3, sharp attention(시선이 가는 영역) 기준.
 *
 * 저작권: 블로그·방문자 사진은 올린 사람에게 권리가 있다. 저장 시 출처(블로거명)를 박고,
 * sauna_photos.source_url 에 원문 링크를 남겨 삭제 요청에 대응한다.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { runClaude } from "../describe/generate";
import { cleanNameForQuery, filterRelevantPosts, searchBlogReviews, type NaverCreds } from "../naver/blogSearch";
import type { AgentBrowser } from "./browser";

export const PHOTO_MODEL = process.env.PHOTO_MODEL ?? "sonnet";

export interface PhotoCandidate {
  url: string; // 받을 URL(원본 크기)
  /** business = 업체 제공(네이버 플레이스), google = 예전에 구글에서 받아 둔 사진(재심사용) */
  origin: "business" | "blog" | "visitor" | "google";
  postUrl: string | null; // 출처 원문(블로그 글). 사진 탭에서 링크를 못 찾으면 null
  blogger: string | null;
  postedAt: string | null;
  referer: string;
}

export interface DownloadedPhoto extends PhotoCandidate {
  bytes: Buffer;
  width: number;
  height: number;
}

/** 같은 사진 판별 키 — 블로그 사진은 blogfiles/postfiles 호스트만 다르고 경로가 같다. */
function photoKey(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url;
  }
}

/** 시도 → 글에서 흔히 쓰는 짧은 이름들. */
const SIDO_ALIASES: Record<string, string[]> = {
  강원특별자치도: ["강원"],
  경기도: ["경기"],
  경상남도: ["경남"],
  경상북도: ["경북"],
  대구광역시: ["대구"],
  대전광역시: ["대전"],
  부산광역시: ["부산"],
  서울특별시: ["서울"],
  세종특별자치시: ["세종"],
  울산광역시: ["울산"],
  인천광역시: ["인천"],
  전남광주통합특별시: ["전남", "광주", "전라남도"],
  전북특별자치도: ["전북", "전라북도"],
  제주특별자치도: ["제주"],
  충청남도: ["충남"],
  충청북도: ["충북"],
};

/**
 * 블로그 본문이 이 시설 동네 이야기인지 가를 지역 단어들.
 * 시군구("창원시 마산회원구" → 창원·마산회원)가 쓸 만하면 그것만, 아니면("남구"처럼 한 글자) 시도로.
 */
export function regionTokens(sido: string | null | undefined, sigungu: string | null | undefined): string[] {
  const local = (sigungu ?? "")
    .split(/\s+/)
    .map((t) => t.replace(/(시|군|구)$/, ""))
    .filter((t) => t.length >= 2);
  if (local.length) return [...new Set([...local, ...(sigungu ?? "").split(/\s+/).filter((t) => t.length >= 2)])];
  if (!sido) return [];
  return [sido, ...(SIDO_ALIASES[sido] ?? [])];
}

/** 상호 대조용 키 — 괄호 병기·법인 표기·공백 제거. "(주)화성식염온천" → "화성식염온천" */
function nameKey(name: string): string {
  return cleanNameForQuery(name.replace(/\(주\)|㈜/g, ""))
    .replace(/주식회사|유한회사/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/**
 * 지명이 낱말로 나오는지. 줄인 지명(동작·구미)은 일반 낱말 속에도 들어 있어서
 * ("잘 동작했습니다", "선주원남동") 앞은 한글이 아니고, 뒤는 한글이 아니거나 행정 접미사일 때만 친다.
 */
function mentionsPlace(text: string, place: string): boolean {
  const esc = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^가-힣])${esc}([^가-힣]|시|군|구|읍|면|동|역|$)`).test(text);
}

/** 여러 곳을 묶은 정리·비교 글 — 사진이 어느 가게 건지 섞인다. 이런 정보성 글엔 AI 삽화도 잦다. */
const MULTI_POST = /\d+\s*(곳|군데)|베스트|best|top\s*\d|비교|고르는\s*(방법|법)/i;
/** '총정리·모음' 은 한 곳 후기 제목에도 쓰여서("○○ 주차장 총정리") 상호가 제목에 없을 때만 정리 글로 본다. */
const SUMMARY_POST = /총정리|모음|리스트/;

/**
 * 블로그 글이 이 시설 이야기인지.
 *  - 정리 글(제목) 아님
 *  - 본문에 지역명(regionTokens)
 *  - 상호(공백 무시)가 제목에 있거나, 본문에 3번 이상 — 한두 번 지나가는 언급은 안 친다.
 *    제목에 상호가 없는데 시설 낱말(탕·온천·호텔…)이 있으면 다른 시설 글로 보고 뺀다
 */
const GENERIC_NAME = /^(해수탕|목욕탕|대중탕|공중목욕탕|사우나|찜질방|한증막|불가마|온천|온천탕|스파|해수찜)$/;

/** 본문 네이버 지도 카드에 적힌 주소의 첫 시군구들 */
export function mapCardRegions(body: string): string[] {
  const out: string[] = [];
  const re = /NAVER Corp\.[^\n]{0,60}?(?:특별시|광역시|특별자치시|특별자치도|도)\s+([가-힣]+(?:시|군|구))\s/g;
  for (const m of body.matchAll(re)) out.push(m[1]);
  return out;
}

export function postIsAbout(
  s: { name: string; sido?: string | null; sigungu: string | null },
  title: string,
  body: string,
): { ok: boolean; why?: string } {
  const region = regionTokens(s.sido, s.sigungu);
  if (region.length && !region.some((r) => mentionsPlace(body, r))) return { ok: false, why: "지역 불일치" };
  // 본문의 네이버 지도 카드("© NAVER Corp. 상호 주소")는 글이 가리키는 곳을 정확히 말한다 —
  // 카드가 있는데 시군구가 하나도 맞지 않으면 같은 이름의 다른 지점 글이다
  const cards = mapCardRegions(body);
  if (cards.length && s.sigungu) {
    const want = s.sigungu.split(/\s+/)[0];
    if (!cards.some((c) => c === want)) return { ok: false, why: `지도 주소가 ${cards[0]}` };
  }
  const key = nameKey(s.name);
  if (!key) return { ok: false, why: "상호 없음" };
  // 상호가 '해수탕'·'목욕탕' 같은 일반명사면 어느 글이 이 집 얘기인지 가릴 수 없다 — 블로그는 쓰지 않는다
  if (GENERIC_NAME.test(key)) return { ok: false, why: "상호가 일반명사" };
  // '목포사우나'·'양산 수 사우나'처럼 지역명+일반명사인 상호도 마찬가지 — 블로그 제목의 "[목포사우나추천]" 같은
  // 검색어와 구별이 안 돼 다른 시설 글이 잡힌다
  const stems = [s.sido, ...(s.sigungu ?? "").split(/\s+/)]
    .filter((x): x is string => !!x)
    .map((x) => x.replace(/(특별자치시|특별자치도|특별시|광역시|시|군|구|도)$/, ""))
    .filter((x) => x.length >= 2);
  if (stems.some((st) => key.startsWith(st) && GENERIC_NAME.test(key.slice(st.length))))
    return { ok: false, why: "상호가 지역명+일반명사" };
  const inTitle = title.replace(/\s+/g, "").toLowerCase().includes(key);
  if (MULTI_POST.test(title)) return { ok: false, why: "여러 곳 비교·정리 글" };
  if (SUMMARY_POST.test(title) && !inTitle) return { ok: false, why: "정리 글" };
  if (inTitle) return { ok: true };
  // 제목이 시설을 가리키는데 우리 상호가 아니면 다른 시설 글("덕산 세심천 온천호텔" 글 속 덕원장 언급)
  if (/탕|사우나|온천|찜질|스파|호텔|리조트|한증막/.test(title)) return { ok: false, why: "제목이 다른 시설" };
  const mentions = body.replace(/\s+/g, "").toLowerCase().split(key).length - 1;
  return mentions >= 3 ? { ok: true } : { ok: false, why: `상호 언급 ${mentions}회` };
}

export function storageKey(c: PhotoCandidate): string {
  return `agent-${createHash("sha1").update(photoKey(c.url)).digest("hex").slice(0, 12)}`;
}

export async function collectPhotoCandidates(
  browser: AgentBrowser,
  s: { name: string; sido?: string | null; sigungu: string | null; naver_place_id: string | null },
  creds: NaverCreds,
  opts: { maxPosts?: number; perPost?: number; max?: number } = {},
): Promise<PhotoCandidate[]> {
  const out: PhotoCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: PhotoCandidate) => {
    const k = photoKey(c.url);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(c);
  };

  // 블로그 후기 — 출처(글·블로거·작성일)가 분명해 먼저 담는다
  const query = `${cleanNameForQuery(s.name)} ${s.sigungu ?? ""}`.trim();
  const posts = filterRelevantPosts(await searchBlogReviews(query, creds, 15), s)
    .filter((p) => p.blogUrl.includes("blog.naver.com"))
    .sort((a, b) => (b.postedAt ?? "").localeCompare(a.postedAt ?? "")) // 최신 글 먼저
    .slice(0, opts.maxPosts ?? 4);
  for (const p of posts) {
    try {
      const m = p.blogUrl.replace("://blog.naver.com", "://m.blog.naver.com");
      let body = "";
      const imgs = await browser.images(m, {
        selector: ".se-main-container img.se-image-resource",
        scrolls: 6,
        onText: (t) => (body = t),
      });
      if (!postIsAbout(s, p.title, body).ok) continue;
      // 후기 글은 보통 외관·카운터·락커로 시작하고 탕 안 사진은 뒤쪽에 있다 —
      // 앞에서부터 자르지 않고 글 전체에서 고르게 뽑는다
      const usable = imgs.filter(
        (i) => /(mblogthumb-phinf|postfiles)\.pstatic\.net|blogfiles\.naver\.net/.test(i.src) && !/\.gif(\?|$)/i.test(i.src),
      );
      const per = opts.perPost ?? 8;
      const picks =
        usable.length <= per ? usable : Array.from({ length: per }, (_, k) => usable[Math.floor((k * usable.length) / per)]);
      for (const i of picks) {
        push({
          url: i.src.replace(/\?type=.*$/, "") + "?type=w966",
          origin: "blog",
          postUrl: p.blogUrl,
          blogger: p.bloggerName,
          postedAt: p.postedAt,
          referer: "https://m.blog.naver.com/",
        });
      }
    } catch (e) {
      if ((e as Error).name === "BlockedError") throw e;
    }
  }

  // 네이버 플레이스 사진 탭(방문자·블로그 사진).
  // 사진이 없는 곳은 /photo 가 /home 으로 넘어가고, 홈 아래 '주변 맛집·카페' 에 다른 가게 사진이
  // 깔린다 — 그걸 주워 오지 않도록 사진 탭에 실제로 도착했을 때만 모은다.
  if (s.naver_place_id) {
    const imgs = await browser.images(`https://m.place.naver.com/place/${s.naver_place_id}/photo`, {
      scrolls: 5,
      mobile: true,
      requirePath: "/photo",
    });
    for (const i of imgs) {
      if (!i.src.includes("search.pstatic.net/common")) continue;
      const orig = new URL(i.src).searchParams.get("src");
      if (!orig || /blogpfthumb|profile/.test(orig)) continue; // 블로거 프로필 사진
      const isBusiness = /ldb-phinf/.test(orig);
      const isBlog = /blogfiles|postfiles|mblogthumb/.test(orig);
      if (!isBusiness && !isBlog && !/pup-review-phinf/.test(orig)) continue;
      push({
        url: orig.replace(/^http:\/\/blogfiles\.naver\.net/, "https://blogfiles.pstatic.net").replace(/^http:/, "https:"),
        origin: isBusiness ? "business" : isBlog ? "blog" : "visitor",
        postUrl: i.href && /blog\.naver\.com/.test(i.href) ? i.href : null,
        blogger: null,
        postedAt: null,
        referer: "https://m.place.naver.com/",
      });
    }
  }
  // 업체 사진 → 블로그 → 방문자 순으로 앞에 둔다(받을 수 있는 수가 정해져 있어서)
  const order = { business: 0, blog: 1, visitor: 2, google: 3 } as const;
  return out.sort((a, b) => order[a.origin] - order[b.origin]).slice(0, opts.max ?? 28);
}

/** 받아서 크기·형식으로 1차 거름. 너무 작거나 극단적 비율(캡처·배너)은 버린다. */
export async function downloadCandidates(
  browser: AgentBrowser,
  cands: PhotoCandidate[],
  max = 20,
): Promise<DownloadedPhoto[]> {
  const out: DownloadedPhoto[] = [];
  for (const c of cands) {
    if (out.length >= max) break;
    let bytes = await browser.fetchBytes(c.url, c.referer);
    // blogfiles.pstatic.net 이 안 되면 원래 호스트로 한 번 더
    if (!bytes && c.url.includes("blogfiles.pstatic.net")) {
      bytes = await browser.fetchBytes(c.url.replace("https://blogfiles.pstatic.net", "http://blogfiles.naver.net"), c.referer);
    }
    if (!bytes || bytes.length < 15_000) continue;
    try {
      const m = await sharp(bytes, { failOn: "none" }).rotate().metadata();
      const w = m.autoOrient?.width ?? m.width ?? 0;
      const h = m.autoOrient?.height ?? m.height ?? 0;
      if (m.format === "gif" || Math.min(w, h) < 360 || Math.max(w, h) < 600) continue;
      if (w / h > 2.4 || h / w > 2.4) continue;
      out.push({ ...c, bytes, width: w, height: h });
    } catch {
      /* 디코드 실패 */
    }
  }
  return out;
}

/** 번호 붙은 모음 이미지. cols 열, 타일은 비율 유지(contain). */
export async function contactSheet(photos: Buffer[], tileW: number, tileH: number, cols: number): Promise<Buffer> {
  const rows = Math.ceil(photos.length / cols);
  const gap = 8;
  const W = cols * tileW + (cols + 1) * gap;
  const H = rows * tileH + (rows + 1) * gap;
  const tiles = await Promise.all(
    photos.map(async (b, i) => {
      const img = await sharp(b, { failOn: "none" })
        .rotate()
        .resize(tileW, tileH, { fit: "contain", background: "#111" })
        .toBuffer();
      const label = Buffer.from(
        `<svg width="${tileW}" height="${tileH}" xmlns="http://www.w3.org/2000/svg">` +
          `<rect x="0" y="0" width="64" height="44" fill="#E00000"/>` +
          `<text x="32" y="33" font-size="30" font-family="Arial" font-weight="bold" fill="#fff" text-anchor="middle">${i + 1}</text></svg>`,
      );
      const tile = await sharp(img).composite([{ input: label, top: 0, left: 0 }]).toBuffer();
      return {
        input: tile,
        left: gap + (i % cols) * (tileW + gap),
        top: gap + Math.floor(i / cols) * (tileH + gap),
      };
    }),
  );
  return sharp({ create: { width: W, height: H, channels: 3, background: "#333" } })
    .composite(tiles)
    .jpeg({ quality: 82 })
    .toBuffer();
}

export const PHOTO_KINDS = [
  "exterior", "bath", "sauna", "jjimjil", "lounge", "people", "decorated", "food", "text", "screenshot", "other",
] as const;
export type PhotoKind = (typeof PHOTO_KINDS)[number];
/** 앱에 쓰는 종류 = sauna_photos.tag 값. 갤러리 우하단 배지로 보인다. */
export const USABLE_KINDS = ["exterior", "bath", "sauna", "jjimjil", "lounge"] as const;
export type PhotoTag = (typeof USABLE_KINDS)[number];
const USABLE: readonly PhotoKind[] = USABLE_KINDS;

export interface PhotoJudgement {
  n: number; // 1-based
  kind: PhotoKind;
  quality: number; // 1~5
  /** 앞 번호 사진과 같은 공간·비슷한 각도면 그 번호 */
  dup_of?: number;
}

async function askClaude(sheet: Buffer, prompt: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "saunau-photo-"));
  const file = join(dir, "sheet.jpg").replace(/\\/g, "/");
  try {
    writeFileSync(file, sheet);
    // 도구는 Read 하나, 읽을 수 있는 곳은 이 임시 폴더뿐
    return await runClaude(prompt.replace("{FILE}", file), 180_000, PHOTO_MODEL, [
      "--tools",
      "Read",
      "--allowedTools",
      "Read",
      "--add-dir",
      dir.replace(/\\/g, "/"),
      "--strict-mcp-config",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseJson<T>(raw: string): T | null {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as T;
  } catch {
    return null;
  }
}

/** 모음 이미지를 Claude 가 보고 각 사진의 종류·품질을 매긴다. 이미지 저장본도 돌려준다(점검용). */
export async function judgePhotos(
  photos: DownloadedPhoto[],
  venueName: string,
): Promise<{ judgements: PhotoJudgement[]; thumb: number | null; sheet: Buffer }> {
  const sheet = await contactSheet(photos.map((p) => p.bytes), 360, 270, 4);
  const prompt = `목욕탕·사우나 "${venueName}" 앱 상세 화면에 쓸 사진을 고르려고 한다.
Read 도구로 이미지 파일 {FILE} 을 열어라. 빨간 번호(1~${photos.length})가 붙은 사진 모음이다.

각 번호마다 종류(kind)와 품질(quality 1~5)을 매겨라.
kind:
- exterior: 건물 외관·간판·입구
- bath: 탕·욕조·노천탕·샤워·세신대 등 목욕 공간
- sauna: 사우나실(건식·습식·히노끼 등 나무 벤치 방)
- jjimjil: 찜질방·한증막·불가마·소금방·황토방 등 찜질 공간
- lounge: 로비·카운터·휴게실·수면실·탈의실·매점 공간(사람 없이)
- people: 사람이 조금이라도 보임(얼굴·몸·손·발·뒷모습·거울에 비친 모습 포함)
- decorated: 블로거가 편집해 덧붙인 것이 있음 — 스티커·이모티콘·캐릭터·말풍선·화살표·동그라미 표시·
  사진 위에 얹은 글자·워터마크·로고·프레임·테두리·여러 장을 붙인 콜라주. 아주 작아도 해당
- food: 음식·음료
- text: 요금표·안내문·영수증 등 글자가 주인공인 사진
- screenshot: 지도·앱 화면 캡처·로고 그래픽
- other: 그 밖(풍경·다른 장소·무관한 사진). AI 로 만든 그림·3D 렌더·스톡 사진처럼 실제 이 시설을
  찍은 게 아닌 것도 other(지나치게 매끈하고 극적인 조명·눈 덮인 산 같은 연출 배경이 흔한 신호)
quality: 선명도·밝기·구도와 정보량. 흐리거나 어둡거나 기울면 낮게.
  이 시설이 어떤 곳인지 알려 주지 못하는 사진(계단·복도 끝·빈 벽·천장·문짝만·수건 더미·안마의자·
  발마사지기·소품·화분·판매 선반·객실 침대·호텔/펜션 객실 욕실·어린이 놀이시설·식당)은 2 이하.
dup_of: 앞 번호 사진과 같은 공간을 비슷한 각도로 찍었으면 그 앞 번호(아니면 생략).
사람이 보이면 다른 무엇이 찍혀 있어도 반드시 people, 편집 장식이 있으면 반드시 decorated 다.
thumb: 목록 화면 썸네일로 가장 알맞은 번호 하나(people·decorated·food·text·screenshot·other 제외).
작게 보여도 무슨 곳인지 한눈에 읽히고 밝고 선명한 것. 없으면 null.

JSON만 출력: {"photos":[{"n":1,"kind":"exterior","quality":4},{"n":2,"kind":"bath","quality":4,"dup_of":1}, ...],"thumb":1}`;
  const raw = await askClaude(sheet, prompt);
  const parsed = parseJson<{ photos: PhotoJudgement[]; thumb?: number | null }>(raw);
  const judgements = (parsed?.photos ?? []).filter(
    (j) => Number.isInteger(j.n) && j.n >= 1 && j.n <= photos.length && PHOTO_KINDS.includes(j.kind),
  );
  const thumb = Number.isInteger(parsed?.thumb) ? (parsed!.thumb as number) : null;
  return { judgements, thumb, sheet };
}

/**
 * 판정에서 쓸 사진을 고른다. 외관 1장 + 내부(탕·사우나·기타 내부) 품질순, 최대 max 장.
 * 대표(첫 장)는 탕·사우나 > 외관 > 내부 순으로 품질 3 이상.
 */
export function pickPhotos(judgements: PhotoJudgement[], thumb: number | null, max = 8): PhotoJudgement[] {
  const good = judgements.filter((j) => USABLE.includes(j.kind) && j.quality >= 3);
  // dup_of: 같은 공간을 비슷하게 찍은 사진 — 원본(앞 번호)이 쓰일 때는 빼고 원본만 쓴다
  const goodN = new Set(good.map((j) => j.n));
  const ok = good.filter((j) => !(j.dup_of && goodN.has(j.dup_of)));
  const rank: Record<string, number> = { bath: 4, sauna: 4, jjimjil: 3, exterior: 2, lounge: 1 };
  const sorted = [...ok].sort((a, b) => rank[b.kind] - rank[a.kind] || b.quality - a.quality);
  const picked: PhotoJudgement[] = [];
  const exterior = sorted.filter((j) => j.kind === "exterior");
  for (const j of sorted) {
    if (picked.length >= max) break;
    if (j.kind === "exterior" && picked.some((p) => p.kind === "exterior")) continue; // 외관은 1장
    picked.push(j);
  }
  if (!picked.some((p) => p.kind === "exterior") && exterior[0] && picked.length >= max) picked[max - 1] = exterior[0];
  // 썸네일은 탕·사우나 안 사진이 우선 — 있으면 그중 가장 좋은 것을, 없을 때만 Claude 가 고른 것을 맨 앞에
  const inside = picked.find((p) => p.kind === "bath" || p.kind === "sauna");
  const t = inside ?? ok.find((j) => j.n === thumb);
  if (t) return [t, ...picked.filter((p) => p.n !== t.n)].slice(0, max);
  return picked;
}

/** 고른 사진만 크게 다시 보여 주고 사람·무관 사진 번호를 받는다(이중 안전장치). */
export async function recheckPhotos(photos: DownloadedPhoto[], venueName: string): Promise<Set<number>> {
  if (!photos.length) return new Set();
  const sheet = await contactSheet(photos.map((p) => p.bytes), 640, 480, 2);
  const prompt = `목욕탕·사우나 "${venueName}" 앱에 공개할 사진 후보다.
Read 도구로 이미지 파일 {FILE} 을 열어라. 빨간 번호(1~${photos.length})가 붙어 있다.
아래 중 하나라도 해당하는 번호를 모두 골라라:
- 사람이 조금이라도 보임(얼굴·몸·손·발·뒷모습·거울·유리에 비친 모습)
- 스티커·이모티콘·말풍선·화살표·덧붙인 글자·워터마크·로고·프레임·콜라주 등 편집 장식이 있음(아주 작아도)
- 목욕탕·사우나·찜질방과 무관한 사진(음식·풍경·다른 가게 등)
- 실제로 찍은 사진이 아님 — AI 생성 이미지·3D 렌더·광고용 스톡 사진(지나치게 매끈하고 극적인 연출)
- 글자·화면 캡처가 주인공
애매하면 고른다.
JSON만 출력: {"reject":[번호,...]}`;
  const parsed = parseJson<{ reject: number[] }>(await askClaude(sheet, prompt));
  // 응답을 못 읽으면 전부 거절(안전 쪽)
  if (!parsed || !Array.isArray(parsed.reject)) return new Set(photos.map((_, i) => i + 1));
  return new Set(parsed.reject.filter((n) => Number.isInteger(n)));
}

/** 4:3 크롭(시선이 가는 영역 기준). 저장 시 store.optimizeImage 가 720px 로 줄인다. */
export async function cropForGallery(bytes: Buffer): Promise<Buffer> {
  return sharp(bytes, { failOn: "none" })
    .rotate()
    .resize(1200, 900, { fit: "cover", position: sharp.strategy.attention, withoutEnlargement: false })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** 사진 위 출처 표기 문구. */
export function creditText(p: PhotoCandidate): string {
  if (p.origin === "business") return "출처 네이버 플레이스";
  if (p.origin === "visitor") return "출처 네이버 플레이스 방문자";
  const who = (p.blogger ?? "").trim().slice(0, 14);
  return who ? `출처 ${who} · 네이버 블로그` : "출처 네이버 블로그";
}

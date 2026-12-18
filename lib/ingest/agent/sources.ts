/**
 * 시설 1곳의 "읽을 페이지 묶음"을 만든다 — 출처 확보는 결정적(LLM 없음).
 *
 *  - 네이버 플레이스 정보 탭: 업주가 입력한 소개·편의시설·주차 안내 → source_kind 'naver'
 *  - 네이버 플레이스 홈 탭: 영업시간·가격표 영역만(아래 블로그/방문자 리뷰 꼬리는 잘라냄.
 *    리뷰 문장이 'naver'(업주 입력) 신뢰도로 섞이지 않게)
 *  - 블로그 본문: 공식 검색 API + filterRelevantPosts 로 고른 상위 N개 → 'blog'(작성일 포함)
 *  - 공식 홈페이지(website_url 이 있을 때) → 'official'
 */
import { AgentBrowser, BlockedError } from "./browser";
import {
  cleanNameForQuery,
  filterRelevantPosts,
  searchBlogReviews,
  type NaverCreds,
} from "../naver/blogSearch";

export type SourceKind = "official" | "naver" | "blog";

export interface SourcePage {
  ref: string; // 프롬프트에서 부르는 이름: P1, P2 …
  kind: SourceKind;
  url: string;
  observedAt: string | null; // YYYY-MM-DD (블로그 작성일)
  text: string;
}

export interface SaunaTarget {
  id: string;
  name: string;
  sigungu: string | null;
  naver_place_id: string | null;
  website_url: string | null;
}

/**
 * 네이버 탭 텍스트에서 업주 입력 영역만 남기는 경계. 이 뒤는 방문자·블로그 리뷰라
 * 'naver'(업주) 신뢰도로 섞이면 안 된다. 정보 탭이 없는 업소는 /information 이 홈을
 * 보여주므로 두 탭에 같은 경계를 쓴다.
 */
const NAVER_CUT = [
  "방문자 사진",
  "방문자 리뷰",
  "블로그 리뷰",
  "사장님, 플레이스를",
  "알고 계신 정보와 다른",
  "사진으로 간단하게 제보",
  "일시적인 네트워크 오류",
];

/** 텍스트에서 marker 들 중 가장 먼저 나오는 지점 앞까지만 남긴다. */
function cutAt(text: string, markers: string[]): string {
  let end = text.length;
  for (const m of markers) {
    const i = text.indexOf(m);
    if (i > 0 && i < end) end = i;
  }
  return text.slice(0, end);
}

export async function collectPages(
  browser: AgentBrowser,
  s: SaunaTarget,
  creds: NaverCreds,
  opts: { maxBlogs?: number } = {},
): Promise<{ pages: SourcePage[]; blocked: string[] }> {
  const pages: SourcePage[] = [];
  const blocked: string[] = [];
  const push = (p: Omit<SourcePage, "ref">) => {
    if (p.text.length < 80) return; // 빈 페이지는 버림
    pages.push({ ...p, ref: `P${pages.length + 1}` });
  };
  const tryGet = async (fn: () => Promise<void>, label: string) => {
    try {
      await fn();
    } catch (e) {
      if (e instanceof BlockedError) blocked.push(label);
      else console.warn(`  ! ${label}: ${(e as Error).message.slice(0, 120)}`);
    }
  };

  if (s.naver_place_id) {
    const base = `https://pcmap.place.naver.com/place/${s.naver_place_id}`;
    await tryGet(async () => {
      const snap = await browser.snapshot(`${base}/information`);
      push({ kind: "naver", url: snap.url, observedAt: null, text: cutAt(snap.text, NAVER_CUT) });
    }, "naver:information");
    await tryGet(async () => {
      const snap = await browser.snapshot(`${base}/home`);
      const text = cutAt(snap.text, NAVER_CUT);
      // 정보 탭이 없는 업소는 /information 이 홈을 그대로 보여준다 → 같은 내용이면 버림
      if (!pages.some((p) => p.text === text)) {
        push({ kind: "naver", url: snap.url, observedAt: null, text });
      }
    }, "naver:home");
  }

  if (s.website_url) {
    await tryGet(async () => {
      const snap = await browser.snapshot(s.website_url!);
      push({ kind: "official", url: snap.url, observedAt: null, text: snap.text });
    }, "official");
  }

  // 블로그: 공식 검색 API 로 후보 → 관련성 필터 → 본문은 모바일 페이지로 렌더
  const query = `${cleanNameForQuery(s.name)} ${s.sigungu ?? ""}`.trim();
  const posts = filterRelevantPosts(await searchBlogReviews(query, creds, 15), s)
    .filter((p) => p.blogUrl.includes("blog.naver.com"))
    .slice(0, opts.maxBlogs ?? 4);
  for (const p of posts) {
    await tryGet(async () => {
      const url = p.blogUrl.replace("://blog.naver.com", "://m.blog.naver.com");
      const snap = await browser.snapshot(url, {
        selector: ".se-main-container",
        maxChars: 9000,
      });
      push({ kind: "blog", url: p.blogUrl, observedAt: p.postedAt, text: snap.text });
    }, `blog:${p.blogUrl}`);
  }

  return { pages, blocked };
}

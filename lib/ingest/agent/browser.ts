/**
 * 브라우저 에이전트 수집 — 페이지 획득 계층 (Playwright + 시스템 Chrome).
 *
 * 왜 fetch 가 아니라 브라우저인가: 네이버 플레이스 탭·공식 홈페이지는 JS 로 그리는 영역이
 * 많아 SSR HTML 파싱(placeInfo.ts)으로는 업주 소개글·주차 안내 같은 텍스트가 빠진다.
 * 렌더된 화면의 innerText 를 그대로 받아 LLM 추출 + 인용 대조에 쓴다.
 *
 * 예의·법적 선(설계 문서): 도메인당 간격 유지, 로그인·캡차 풀기·프록시 우회 없음.
 * 캡차/차단 신호를 만나면 BlockedError 를 던져 호출 측이 그 회차 동안 해당 도메인을 멈춘다.
 */
import { chromium, type Browser, type BrowserContext } from "playwright-core";

export interface PageSnapshot {
  url: string; // 최종 URL(리다이렉트 반영)
  status: number | null;
  text: string; // 렌더된 본문 innerText(공백 정리)
}

export class BlockedError extends Error {}

/**
 * 도메인별 요청 간격. 블로그 본문(m.blog)은 대형 정적 서비스라 1.2초, 네이버 플레이스(pcmap)처럼
 * 비공식 경로이거나 처음 보는 사이트는 2.5초. 차단이 나면 crawl-agent 가 스스로 멈춘다.
 */
const DEFAULT_GAP_MS = 2500;
const GAP_MS: Record<string, number> = { "m.blog.naver.com": 1200 };
const lastHit = new Map<string, number>();

/**
 * 도메인별 요청 슬롯을 예약한다. 병렬 워커가 동시에 불러도 슬롯을 먼저 차지(동기)하고
 * 기다리므로 같은 도메인 요청은 항상 그 도메인 간격 이상 벌어진다.
 */
async function politeWait(url: string) {
  const host = new URL(url).host;
  const slot = Math.max(Date.now(), (lastHit.get(host) ?? 0) + (GAP_MS[host] ?? DEFAULT_GAP_MS));
  lastHit.set(host, slot);
  const wait = slot - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

function tidy(text: string): string {
  return text
    .replace(/\u200b/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

const BLOCK_SIGNS = ["자동입력 방지", "보안 확인", "captcha", "비정상적인 접근"];

export class AgentBrowser {
  private browser: Browser | null = null;
  private ctx: BrowserContext | null = null;

  async open() {
    // 시스템 Chrome 사용 — 별도 브라우저 다운로드 없음.
    this.browser = await chromium.launch({ channel: "chrome", headless: true });
    this.ctx = await this.browser.newContext({
      locale: "ko-KR",
      viewport: { width: 1200, height: 1600 },
    });
  }

  async close() {
    await this.browser?.close();
    this.browser = null;
    this.ctx = null;
  }

  /** 한 페이지를 열어 렌더된 본문을 받는다. selector 가 있으면 그 영역만. */
  async snapshot(
    url: string,
    opts: { selector?: string; settleMs?: number; maxChars?: number } = {},
  ): Promise<PageSnapshot> {
    if (!this.ctx) throw new Error("AgentBrowser.open() 먼저");
    await politeWait(url);
    const page = await this.ctx.newPage();
    try {
      const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
      await page.waitForTimeout(opts.settleMs ?? 2000);
      const raw = await page.evaluate((sel) => {
        const el = (sel && document.querySelector(sel)) || document.body;
        return (el as HTMLElement).innerText ?? "";
      }, opts.selector ?? null);
      const text = tidy(raw).slice(0, opts.maxChars ?? 12_000);
      const lower = text.slice(0, 2000).toLowerCase();
      if (BLOCK_SIGNS.some((s) => lower.includes(s.toLowerCase()))) {
        throw new BlockedError(`차단/캡차 감지: ${url}`);
      }
      return { url: page.url(), status: res?.status() ?? null, text };
    } finally {
      await page.close();
    }
  }
}

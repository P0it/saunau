/**
 * LLM 출력 검증 — 환각을 코드로 걸러낸다. 여기 통과 못 한 사실은 후보로도 남기지 않는다.
 *
 *  1) 인용 대조: quote 가 해당 페이지 텍스트에 (공백·기호 정규화 후) 실제로 있어야 한다.
 *  2) 값–인용 일치: 숫자는 quote 안에 같은 숫자가, 종류·여부는 해당 키워드가 있어야 한다.
 *  3) 범위: 사우나실 60–120℃, 냉탕 5–25℃, 요금 1,000–100,000원.
 */
import { FIELDS, SAUNA_KINDS, type FactField, type RawFact } from "./extract";
import type { SourceKind, SourcePage } from "./sources";

export interface VerifiedFact {
  field: FactField;
  value: string | number | boolean | { name: string; price: number };
  sourceKind: SourceKind;
  sourceUrl: string;
  quote: string;
  observedAt: string | null;
  confidence: "high" | "medium";
}

export interface Rejected {
  fact: RawFact;
  reason: string;
}

/** 비교용 정규화: 공백·구두점·물결/하이픈 변형 제거. */
export function norm(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[\s\u200b.,·•:;!?'"“”‘’()[\]{}~\-–—_/\\|*#※>]/g, "")
    .toLowerCase();
}

const KIND_KEYS: Record<string, string[]> = {
  건식: ["건식", "핀란드", "드라이"],
  습식: ["습식", "스팀", "미스트"],
  한증막: ["한증막", "한증"],
  불가마: ["불가마"],
  히노끼: ["히노끼", "편백"],
  소금방: ["소금"],
  황토방: ["황토"],
};

const quoteHasNumber = (quote: string, n: number) =>
  new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(quote.replace(/,/g, ""));

function quoteHasPrice(quote: string, won: number): boolean {
  if (quoteHasNumber(quote, won)) return true;
  // "1만 원", "1만5천원" 같은 표기
  const m = quote.replace(/\s/g, "").match(/(\d+)만(?:(\d+)천)?/);
  if (!m) return false;
  return Number(m[1]) * 10000 + Number(m[2] ?? 0) * 1000 === won;
}

function checkValue(field: FactField, value: unknown, quote: string): string | null {
  switch (field) {
    case "sauna_room_temp_m":
    case "sauna_room_temp_f": {
      if (!Number.isInteger(value)) return "정수 아님";
      const v = value as number;
      if (v < 60 || v > 120) return "범위 밖(60–120)";
      return quoteHasNumber(quote, v) ? null : "인용에 숫자 없음";
    }
    case "cold_bath_temp_m":
    case "cold_bath_temp_f": {
      if (!Number.isInteger(value)) return "정수 아님";
      const v = value as number;
      if (v < 5 || v > 25) return "범위 밖(5–25)";
      return quoteHasNumber(quote, v) ? null : "인용에 숫자 없음";
    }
    case "sauna_kind": {
      if (!(SAUNA_KINDS as readonly string[]).includes(value as string)) return "허용 종류 아님";
      return KIND_KEYS[value as string].some((k) => quote.includes(k)) ? null : "인용에 종류 키워드 없음";
    }
    case "has_outdoor":
      if (value !== true) return "true 만 받음";
      return quote.includes("노천") ? null : "인용에 '노천' 없음";
    case "has_sesin":
      if (value !== true) return "true 만 받음";
      return /세신|때밀|목욕관리/.test(quote) ? null : "인용에 세신 키워드 없음";
    case "parking_note":
    case "water_note":
    case "hours_text":
      return typeof value === "string" && value.trim().length >= 2 && value.length <= 120
        ? null
        : "문자열 아님/길이";
    case "price_item": {
      const v = value as { name?: unknown; price?: unknown };
      if (!v || typeof v.name !== "string" || !Number.isInteger(v.price)) return "형식 아님";
      const p = v.price as number;
      if (p < 1000 || p > 100_000) return "범위 밖";
      return quoteHasPrice(quote, p) ? null : "인용에 금액 없음";
    }
  }
}

export function verifyFacts(
  raw: RawFact[],
  pages: SourcePage[],
): { ok: VerifiedFact[]; rejected: Rejected[] } {
  const byRef = new Map(pages.map((p) => [p.ref, { page: p, normText: norm(p.text) }]));
  const ok: VerifiedFact[] = [];
  const rejected: Rejected[] = [];
  const seen = new Set<string>();

  for (const f of raw) {
    const reject = (reason: string) => rejected.push({ fact: f, reason });
    if (!(FIELDS as readonly string[]).includes(f.field)) { reject("허용 필드 아님"); continue; }
    const src = byRef.get(f.page);
    if (!src) { reject("없는 페이지"); continue; }
    const quote = String(f.quote ?? "").trim();
    if (norm(quote).length < 4) { reject("인용 너무 짧음"); continue; }
    if (!src.normText.includes(norm(quote))) { reject("인용이 페이지에 없음(환각 의심)"); continue; }
    const field = f.field as FactField;
    const bad = checkValue(field, f.value, quote);
    if (bad) { reject(bad); continue; }

    const key = `${field}|${JSON.stringify(f.value)}|${src.page.url}`;
    if (seen.has(key)) continue; // 같은 페이지의 같은 사실 중복 제거
    seen.add(key);

    ok.push({
      field,
      value: f.value as VerifiedFact["value"],
      sourceKind: src.page.kind,
      sourceUrl: src.page.url,
      quote,
      observedAt: src.page.observedAt,
      confidence: src.page.kind === "blog" ? "medium" : "high",
    });
  }
  return { ok, rejected };
}

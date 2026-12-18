/**
 * 검증된 후보 → saunas 반영 결정. **규칙만, LLM 없음.**
 *
 *  - 온도: 네이버(업주)·공식 1건이면 반영. 블로그는 서로 다른 글 2건 이상이 ±2℃ 로 일치하고
 *    12개월 이내일 때만(중앙값).
 *  - 노천·사우나 종류: 네이버·공식 1건 또는 블로그 2건 이상.
 *  - 세신(true 만): 블로그 1건으로도 반영 — 틀려도 피해가 작고 후기에서 오인될 일이 드묾(2026-12-18 완화).
 *  - 주차·수질 메모: 네이버·공식만. 블로그 단독은 검수 대기.
 *  - 영업시간·요금: 네이버(업주)·공식만, 비어 있을 때 반영(2026-12-18 검수 생략 결정). 블로그는 오래된 값이
 *    섞이기 쉬워 반영하지 않는다(검수함에만 남음).
 *  - 덮어쓰기 금지: 이미 값이 있고 그 출처가 크롤이 아니면(관리자·에디터·업주·출처 불명) 건드리지 않는다.
 */
import type { VerifiedFact } from "./verify";

export interface PriceListItem {
  name: string;
  price: number | null;
  priceText: string | null;
}

/** 대표 요금으로 쓸 항목 이름(성인 1회 입욕). */
const ADULT = /대인|성인|어른|일반/;

export interface SaunaFactsRow {
  sauna_room_temp_m: number | null;
  sauna_room_temp_f: number | null;
  cold_bath_temp_m: number | null;
  cold_bath_temp_f: number | null;
  sauna_room_temp: number | null;
  cold_bath_temp: number | null;
  sauna_kind: string[] | null;
  has_outdoor: boolean;
  has_sesin: boolean;
  parking_note: string | null;
  has_parking: boolean | null;
  water_note: string | null;
  hours: string | null;
  hours_json: unknown | null;
  price: number | null;
  price_list: PriceListItem[] | null;
  field_sources: Record<string, { source: string; at: string; quote?: string; url?: string }>;
}

const CRAWL = new Set(["naver", "official", "blog", "derived"]); // 크롤이 다시 써도 되는 출처
const TRUSTED = new Set(["naver", "official"]);
const BLOG_MAX_AGE_DAYS = 365;

function fresh(f: VerifiedFact, now: Date): boolean {
  if (f.sourceKind !== "blog") return true;
  if (!f.observedAt) return false;
  return (now.getTime() - new Date(f.observedAt).getTime()) / 86_400_000 <= BLOG_MAX_AGE_DAYS;
}

export interface MergeResult {
  patch: Partial<SaunaFactsRow>;
  accepted: Set<number>; // facts 배열 인덱스
}

export function decide(facts: VerifiedFact[], cur: SaunaFactsRow, now = new Date()): MergeResult {
  const patch: Partial<SaunaFactsRow> = {};
  const accepted = new Set<number>();
  const sources = { ...(cur.field_sources ?? {}) };
  const at = now.toISOString();

  const writable = (field: keyof SaunaFactsRow, empty: boolean) =>
    empty || CRAWL.has(sources[field]?.source ?? "");

  const idxOf = (pred: (f: VerifiedFact) => boolean) =>
    facts.map((f, i) => (pred(f) ? i : -1)).filter((i) => i >= 0);

  const mark = (field: string, winners: number[]) => {
    winners.forEach((i) => accepted.add(i));
    const f = facts[winners[0]];
    sources[field] = { source: f.sourceKind, at, quote: f.quote, url: f.sourceUrl };
  };

  // ── 온도 4종
  for (const field of ["sauna_room_temp_m", "sauna_room_temp_f", "cold_bath_temp_m", "cold_bath_temp_f"] as const) {
    if (!writable(field, cur[field] == null)) continue;
    const all = idxOf((f) => f.field === field && fresh(f, now));
    const trusted = all.filter((i) => TRUSTED.has(facts[i].sourceKind));
    if (trusted.length) {
      const vals = new Set(trusted.map((i) => facts[i].value));
      if (vals.size === 1) { patch[field] = facts[trusted[0]].value as number; mark(field, trusted); }
      continue; // 신뢰 출처끼리 충돌 → 검수 대기
    }
    // 블로그: 서로 다른 글 2건 이상 ±2℃ 합의
    const blog = all.filter((i) => facts[i].sourceKind === "blog");
    let best: number[] = [];
    for (const i of blog) {
      const v = facts[i].value as number;
      const group = blog.filter((j) => Math.abs((facts[j].value as number) - v) <= 2);
      const urls = new Set(group.map((j) => facts[j].sourceUrl));
      if (urls.size >= 2 && group.length > best.length) best = group;
    }
    if (best.length) {
      const sorted = best.map((i) => facts[i].value as number).sort((a, b) => a - b);
      patch[field] = sorted[Math.floor(sorted.length / 2)];
      mark(field, best);
    }
  }

  // 대표 온도(필터·정렬용): 비어 있으면 성별값에서 파생 — 사우나실은 높은 쪽, 냉탕은 낮은 쪽
  const m = (k: keyof SaunaFactsRow) => (patch[k] ?? cur[k]) as number | null;
  const room = [m("sauna_room_temp_m"), m("sauna_room_temp_f")].filter((v): v is number => v != null);
  if (room.length && writable("sauna_room_temp", cur.sauna_room_temp == null)) {
    const v = Math.max(...room);
    if (v !== cur.sauna_room_temp) { patch.sauna_room_temp = v; sources.sauna_room_temp = { source: "derived", at }; }
  }
  const cold = [m("cold_bath_temp_m"), m("cold_bath_temp_f")].filter((v): v is number => v != null);
  if (cold.length && writable("cold_bath_temp", cur.cold_bath_temp == null)) {
    const v = Math.min(...cold);
    if (v !== cur.cold_bath_temp) { patch.cold_bath_temp = v; sources.cold_bath_temp = { source: "derived", at }; }
  }

  // ── 노천·세신 (true 만 올린다). 블로그 최소 건수는 필드별
  const BLOG_MIN = { has_outdoor: 2, has_sesin: 1 } as const;
  for (const field of ["has_outdoor", "has_sesin"] as const) {
    if (cur[field]) continue;
    const all = idxOf((f) => f.field === field && fresh(f, now));
    const trusted = all.filter((i) => TRUSTED.has(facts[i].sourceKind));
    const blogUrls = new Set(all.filter((i) => facts[i].sourceKind === "blog").map((i) => facts[i].sourceUrl));
    if (trusted.length || blogUrls.size >= BLOG_MIN[field]) { patch[field] = true; mark(field, all); }
  }

  // ── 사우나 종류 (추가만)
  const kinds = new Set(cur.sauna_kind ?? []);
  const kindWinners: number[] = [];
  for (const kind of new Set(facts.filter((f) => f.field === "sauna_kind").map((f) => f.value as string))) {
    if (kinds.has(kind)) continue;
    const all = idxOf((f) => f.field === "sauna_kind" && f.value === kind && fresh(f, now));
    const trusted = all.some((i) => TRUSTED.has(facts[i].sourceKind));
    const blogUrls = new Set(all.filter((i) => facts[i].sourceKind === "blog").map((i) => facts[i].sourceUrl));
    if (trusted || blogUrls.size >= 2) { kinds.add(kind); kindWinners.push(...all); }
  }
  if (kindWinners.length) { patch.sauna_kind = [...kinds]; mark("sauna_kind", kindWinners); }

  // ── 주차·수질 메모 (네이버·공식만)
  for (const field of ["parking_note", "water_note"] as const) {
    if (!writable(field, cur[field] == null)) continue;
    const trusted = idxOf((f) => f.field === field && TRUSTED.has(f.sourceKind));
    if (!trusted.length) continue;
    patch[field] = facts[trusted[0]].value as string;
    mark(field, [trusted[0]]);
    if (field === "parking_note" && cur.has_parking == null) patch.has_parking = true;
  }

  // ── 영업시간 (네이버·공식, 비어 있을 때만 — 기존 hours_json 이 있으면 그쪽이 더 정확)
  if (writable("hours", cur.hours == null && cur.hours_json == null)) {
    const trusted = idxOf((f) => f.field === "hours_text" && TRUSTED.has(f.sourceKind));
    if (trusted.length) {
      patch.hours = facts[trusted[0]].value as string;
      mark("hours", [trusted[0]]);
    }
  }

  // ── 요금표 (네이버·공식 항목을 이름별로 모아 한 번에)
  if (writable("price_list", cur.price_list == null)) {
    const trusted = idxOf((f) => f.field === "price_item" && TRUSTED.has(f.sourceKind));
    const byName = new Map<string, number>();
    for (const i of trusted) {
      const v = facts[i].value as { name: string; price: number };
      if (!byName.has(v.name)) byName.set(v.name, i);
    }
    if (byName.size) {
      const winners = [...byName.values()];
      patch.price_list = winners.map((i) => {
        const v = facts[i].value as { name: string; price: number };
        return { name: v.name, price: v.price, priceText: null };
      });
      mark("price_list", winners);
      const adult = patch.price_list.find((p) => ADULT.test(p.name));
      if (cur.price == null && adult?.price != null) patch.price = adult.price;
    }
  }

  if (Object.keys(patch).length) patch.field_sources = sources;
  return { patch, accepted };
}

/** 관리자 승인 시 saunas 패치에 필요한 현재 값(+요금·영업시간). */
export type ApprovalRow = SaunaFactsRow;

/**
 * 관리자가 후보 1건을 승인했을 때의 saunas 패치. 출처는 'admin' 으로 기록되어
 * 이후 크롤이 이 값을 덮지 않는다(writable 규칙).
 */
export function patchForApproval(
  c: { field: string; value: unknown; source_url: string; evidence: { quote?: string } },
  cur: ApprovalRow,
  now = new Date(),
): Record<string, unknown> {
  const at = now.toISOString();
  const sources = { ...(cur.field_sources ?? {}) };
  const stamp = (field: string) => {
    sources[field] = { source: "admin", at, quote: c.evidence?.quote, url: c.source_url };
  };
  const patch: Record<string, unknown> = {};

  switch (c.field) {
    case "sauna_room_temp_m":
    case "sauna_room_temp_f":
    case "cold_bath_temp_m":
    case "cold_bath_temp_f": {
      patch[c.field] = c.value;
      stamp(c.field);
      const isRoom = c.field.startsWith("sauna_room");
      const common = isRoom ? "sauna_room_temp" : "cold_bath_temp";
      const pair = isRoom
        ? [c.field === "sauna_room_temp_m" ? (c.value as number) : cur.sauna_room_temp_m, c.field === "sauna_room_temp_f" ? (c.value as number) : cur.sauna_room_temp_f]
        : [c.field === "cold_bath_temp_m" ? (c.value as number) : cur.cold_bath_temp_m, c.field === "cold_bath_temp_f" ? (c.value as number) : cur.cold_bath_temp_f];
      const vals = pair.filter((v): v is number => v != null);
      const src = sources[common]?.source;
      if (cur[common] == null || src === "derived" || src === undefined) {
        patch[common] = isRoom ? Math.max(...vals) : Math.min(...vals);
        sources[common] = { source: "derived", at };
      }
      break;
    }
    case "has_outdoor":
    case "has_sesin":
      patch[c.field] = true;
      stamp(c.field);
      break;
    case "sauna_kind":
      patch.sauna_kind = [...new Set([...(cur.sauna_kind ?? []), c.value as string])];
      stamp("sauna_kind");
      break;
    case "parking_note":
      patch.parking_note = c.value;
      patch.has_parking = true;
      stamp("parking_note");
      break;
    case "water_note":
      patch.water_note = c.value;
      stamp("water_note");
      break;
    case "hours_text":
      patch.hours = c.value;
      stamp("hours");
      break;
    case "price_item": {
      const item = c.value as { name: string; price: number };
      const list = (cur.price_list ?? []).filter((p) => p.name !== item.name);
      list.push({ name: item.name, price: item.price, priceText: null });
      patch.price_list = list;
      if (cur.price == null && ADULT.test(item.name)) patch.price = item.price;
      stamp("price_list");
      break;
    }
    default:
      throw new Error(`알 수 없는 필드: ${c.field}`);
  }
  patch.field_sources = sources;
  return patch;
}

/** 승인 시 같은 필드의 다른 값 후보를 superseded 로 돌릴지(단일 값 필드만). */
export const SINGLE_VALUE_FIELDS = new Set([
  "sauna_room_temp_m",
  "sauna_room_temp_f",
  "cold_bath_temp_m",
  "cold_bath_temp_f",
  "parking_note",
  "water_note",
  "hours_text",
]);

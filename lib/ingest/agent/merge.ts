/**
 * 검증된 후보 → saunas 반영 결정. **규칙만, LLM 없음.** (2026-12-18 운영 기준)
 *
 * 블로그는 "2년 이내 글"만 쓴다. 잘 정리된 정보성 후기가 많아 1건으로도 반영한다.
 *
 *  - 시설 정보(온도·세신·노천·사우나 종류·주차·수질): 업주(네이버)·공식 우선, 없으면 블로그 1건.
 *  - 영업시간·요금: 기본은 업주·공식. 단 **최근 6개월 블로그가 현재 값과 다르면 블로그가 이긴다**
 *    (업체가 정보를 갱신하지 않은 경우). 그 블로그가 6개월을 넘기면 다음 수집에서 업주 값으로 돌아간다.
 *    업주 값이 없으면 2년 이내 블로그로 채운다.
 *  - **갱신:** 값이 이미 있어도 더 새로운 근거가 다르게 말하면 바꾼다. 출처 기록이 없는 기존 값(예전 크롤러)도
 *    크롤 값으로 보고 갱신 대상이다. 요금표는 새 근거에 없는 항목(월권 등)을 지우지 않고 남긴다.
 *  - 관리자·에디터·업주가 직접 넣은 값(field_sources.source = admin|editor|owner)은 어떤 규칙도 덮지 않는다.
 */
import type { VerifiedFact } from "./verify";

export interface PriceListItem {
  name: string;
  price: number | null;
  priceText: string | null;
}

/** 대표 요금으로 쓸 항목 이름(성인 1회 입욕). */
const ADULT = /대인|성인|어른|일반/;

/** 요금 항목 구분 — "대인"과 "성인"처럼 이름만 다른 같은 구분을 한 칸으로 본다. */
const PRICE_CATS: [string, RegExp][] = [
  ["adult", ADULT],
  ["youth", /청소년|중고생|중학|고등/],
  ["child", /소인|어린이|아동|초등/],
  ["infant", /유아|미취학|미만/],
  ["senior", /경로|노인/],
];
/** 시간대·요일 구분 — "대인"과 "대인 야간"은 다른 칸. */
const PRICE_TIME = /야간|심야|주간|주말|평일|숙박|조조/g;
const priceCat = (name: string) => {
  const base = PRICE_CATS.find(([, r]) => r.test(name))?.[0] ?? `name:${name.replace(PRICE_TIME, "").trim()}`;
  const time = [...new Set(name.match(PRICE_TIME) ?? [])].sort().join("+");
  return time ? `${base}|${time}` : base;
};
/** 대표 요금(성인 1회, 시간대 수식어 없는 것 우선). */
const adultOf = (list: PriceListItem[]) =>
  list.find((p) => priceCat(p.name) === "adult") ?? list.find((p) => ADULT.test(p.name) && !/야간|심야|숙박/.test(p.name));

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
  field_sources: Record<string, { source: string; at: string; quote?: string; url?: string; observed?: string | null }>;
}

const HUMAN = new Set(["admin", "editor", "owner"]); // 사람이 넣은 값 — 절대 덮지 않음
const TRUSTED = new Set(["naver", "official"]);
const BLOG_MAX_AGE_DAYS = 730; // 블로그를 근거로 쓰는 최대 나이
const BLOG_RECENT_DAYS = 183; // 이보다 새 블로그는 업주 정보보다 우선(영업시간·요금)

function ageDays(f: VerifiedFact, now: Date): number {
  if (f.sourceKind !== "blog") return 0;
  if (!f.observedAt) return Infinity;
  return (now.getTime() - new Date(f.observedAt).getTime()) / 86_400_000;
}

/** "06:00~21:00" 류 문자열의 시각 집합(비교용). "24시간"은 특수 토큰. */
function timesOf(s: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!s) return out;
  for (const m of s.matchAll(/(\d{1,2}):(\d{2})/g)) out.add(`${m[1].padStart(2, "0")}:${m[2]}`);
  if (/24\s*시간/.test(s) || (out.has("00:00") && out.has("24:00"))) out.add("24h");
  return out;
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

  const isHuman = (field: string) => HUMAN.has(sources[field]?.source ?? "");
  // 사람이 넣은 값만 보호. 크롤 출처이거나 출처 기록이 없는 예전 값은 갱신 대상.
  const writable = (field: string, empty: boolean) => empty || !isHuman(field);

  const usable = (f: VerifiedFact) => ageDays(f, now) <= BLOG_MAX_AGE_DAYS;
  const idxOf = (pred: (f: VerifiedFact) => boolean) =>
    facts.map((f, i) => (pred(f) && usable(f) ? i : -1)).filter((i) => i >= 0);
  const newestFirst = (ids: number[]) =>
    [...ids].sort((a, b) => (facts[b].observedAt ?? "").localeCompare(facts[a].observedAt ?? ""));
  const isRecent = (i: number) => ageDays(facts[i], now) <= BLOG_RECENT_DAYS;

  const mark = (field: string, winners: number[]) => {
    winners.forEach((i) => accepted.add(i));
    const f = facts[winners[0]];
    sources[field] = { source: f.sourceKind, at, quote: f.quote, url: f.sourceUrl, observed: f.observedAt };
  };

  // ── 온도 4종: 업주·공식(값이 하나로 일치할 때) → 블로그(±2℃ 묶음 중 가장 큰 것, 동률이면 최신)
  for (const field of ["sauna_room_temp_m", "sauna_room_temp_f", "cold_bath_temp_m", "cold_bath_temp_f"] as const) {
    if (!writable(field, cur[field] == null)) continue;
    const all = idxOf((f) => f.field === field);
    const trusted = all.filter((i) => TRUSTED.has(facts[i].sourceKind));
    if (trusted.length) {
      const vals = new Set(trusted.map((i) => facts[i].value));
      if (vals.size === 1 && facts[trusted[0]].value !== cur[field]) { patch[field] = facts[trusted[0]].value as number; mark(field, trusted); }
      continue; // 업주 출처끼리 충돌 → 검수 대기
    }
    const blog = newestFirst(all.filter((i) => facts[i].sourceKind === "blog"));
    let best: number[] = [];
    for (const i of blog) {
      const v = facts[i].value as number;
      const group = blog.filter((j) => Math.abs((facts[j].value as number) - v) <= 2);
      if (group.length > best.length) best = group;
    }
    if (best.length && !best.some((i) => facts[i].value === cur[field])) {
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

  // ── 노천·세신 (true 만 올린다): 업주·공식 또는 블로그 1건
  for (const field of ["has_outdoor", "has_sesin"] as const) {
    if (cur[field]) continue;
    const all = idxOf((f) => f.field === field);
    if (all.length) { patch[field] = true; mark(field, all); }
  }

  // ── 사우나 종류 (추가만): 업주·공식 또는 블로그 1건
  const kinds = new Set(cur.sauna_kind ?? []);
  const kindWinners: number[] = [];
  for (const i of idxOf((f) => f.field === "sauna_kind")) {
    const kind = facts[i].value as string;
    if (kinds.has(kind) && !kindWinners.some((j) => facts[j].value === kind)) continue;
    kinds.add(kind);
    kindWinners.push(i);
  }
  if (kindWinners.length) { patch.sauna_kind = [...kinds]; mark("sauna_kind", kindWinners); }

  // ── 주차·수질 메모: 업주·공식 우선, 없으면 최신 블로그
  for (const field of ["parking_note", "water_note"] as const) {
    if (!writable(field, cur[field] == null)) continue;
    const all = idxOf((f) => f.field === field);
    const trusted = newestFirst(all.filter((i) => TRUSTED.has(facts[i].sourceKind)));
    const blog = newestFirst(all.filter((i) => facts[i].sourceKind === "blog"));
    // 최근 블로그 > 업주 > (빈 칸일 때만) 오래된 블로그
    const pick =
      blog.find(isRecent) ?? trusted[0] ?? (cur[field] == null ? blog[0] : undefined);
    if (pick === undefined || facts[pick].value === cur[field]) continue;
    patch[field] = facts[pick].value as string;
    mark(field, [pick]);
    if (field === "parking_note" && cur.has_parking == null) patch.has_parking = true;
  }

  // ── 영업시간
  if (!isHuman("hours")) {
    const all = idxOf((f) => f.field === "hours_text");
    const trusted = newestFirst(all.filter((i) => TRUSTED.has(facts[i].sourceKind)));
    const blog = newestFirst(all.filter((i) => facts[i].sourceKind === "blog"));
    const curText = cur.hours ?? (cur.hours_json ? JSON.stringify(cur.hours_json) : null);
    const empty = cur.hours == null && cur.hours_json == null;
    // 시각이 실제로 다를 때만 교체(같은 내용을 표현만 바꿔 덮지 않게)
    const ct = timesOf(curText);
    // 기존 값을 바꿀 때는 시작·끝 시각(또는 24시간)이 다 있는 문장만 — "20:00에 종료" 같은 조각은 제외
    const complete = (t: Set<string>) => t.has("24h") || [...t].filter((x) => x !== "24h").length >= 2;
    const differs = (i: number) => {
      const t = timesOf(facts[i].value as string);
      return complete(t) && [...t].some((x) => !ct.has(x));
    };
    // 최근 블로그 > 업주 > (빈 칸일 때만) 오래된 블로그
    const best = blog.find(isRecent) ?? trusted[0] ?? (empty ? blog[0] : undefined);
    const pick = best !== undefined && (empty || differs(best)) ? best : undefined;
    if (pick !== undefined) {
      patch.hours = facts[pick].value as string;
      if (cur.hours_json != null) patch.hours_json = null; // 낡은 요일별 표가 새 값과 엇갈려 보이지 않게
      mark("hours", [pick]);
    }
  }

  // ── 요금표 (출처 글 하나의 항목들을 한 묶음으로)
  if (!isHuman("price_list")) {
    const all = idxOf((f) => f.field === "price_item");
    const groupOf = (ids: number[]) => {
      const byName = new Map<string, number>();
      for (const i of ids) {
        const v = facts[i].value as { name: string };
        if (!byName.has(v.name)) byName.set(v.name, i);
      }
      return [...byName.values()];
    };
    const trusted = all.filter((i) => TRUSTED.has(facts[i].sourceKind));
    const blog = newestFirst(all.filter((i) => facts[i].sourceKind === "blog"));
    const newestBlogUrl = blog[0] !== undefined ? facts[blog[0]].sourceUrl : null;
    const blogGroup = groupOf(blog.filter((i) => facts[i].sourceUrl === newestBlogUrl));
    const blogRecent = blog.length > 0 && isRecent(blog[0]);
    const newestTrusted = newestFirst(trusted)[0];
    const trustedGroup = groupOf(
      trusted.filter((i) => newestTrusted !== undefined && facts[i].sourceUrl === facts[newestTrusted].sourceUrl),
    );
    const empty = cur.price_list == null && cur.price == null;

    const curList = cur.price_list ?? [];
    // 구분별 기존 금액 묶음 — "관내 일반·관외 일반"처럼 한 구분에 금액이 여럿일 수 있다
    const curByCat = new Map<string, Set<number | null>>();
    for (const p of curList) {
      const k = priceCat(p.name);
      curByCat.set(k, (curByCat.get(k) ?? new Set()).add(p.price));
    }
    if (!curList.length && cur.price != null) curByCat.set("adult", new Set([cur.price]));
    // 새 근거가 기존과 다른가: 같은 이름(없으면 같은 구분)의 금액에 없는 값이 있으면
    const differs = (ids: number[]) =>
      ids.some((i) => {
        const v = facts[i].value as { name: string; price: number };
        const same = curList.find((p) => p.name === v.name);
        if (same) return same.price !== v.price;
        return !curByCat.get(priceCat(v.name))?.has(v.price);
      });

    // 최근 블로그 > 업주 > (빈 칸일 때만) 오래된 블로그
    const best = blogRecent ? blogGroup : trustedGroup.length ? trustedGroup : empty ? blogGroup : [];
    const winners = best.length && (empty || differs(best)) ? best : [];

    if (winners.length) {
      const fresh = winners.map((i) => {
        const v = facts[i].value as { name: string; price: number };
        return { name: v.name, price: v.price, priceText: null };
      });
      // 새 근거에 없는 구분(월권·야간 등)은 기존 항목을 남긴다
      const freshCats = new Set(fresh.map((p) => priceCat(p.name)));
      patch.price_list = [...fresh, ...curList.filter((p) => !freshCats.has(priceCat(p.name)))];
      const adult = adultOf(fresh);
      if (adult?.price != null && adult.price !== cur.price && !isHuman("price")) patch.price = adult.price;
      mark("price_list", winners);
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

"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Check, X, Loader2, ShieldCheck, ExternalLink } from "lucide-react";

type Status = "pending" | "accepted" | "rejected";

interface Candidate {
  id: string;
  field: string;
  value: unknown;
  source_kind: string;
  source_url: string;
  evidence: { kind: string; quote?: string };
  observed_at: string | null;
  confidence: string;
  decided_by: string | null;
}

interface SaunaCur {
  id: string;
  name: string;
  sido: string | null;
  sigungu: string | null;
  slug: string | null;
  [k: string]: unknown;
}

interface Group {
  sauna: SaunaCur | null;
  candidates: Candidate[];
}

const FIELD_LABEL: Record<string, string> = {
  sauna_room_temp_m: "남탕 사우나실",
  sauna_room_temp_f: "여탕 사우나실",
  cold_bath_temp_m: "남탕 냉탕",
  cold_bath_temp_f: "여탕 냉탕",
  sauna_kind: "사우나 종류",
  has_outdoor: "노천탕",
  has_sesin: "세신",
  parking_note: "주차",
  water_note: "수질",
  hours_text: "영업시간",
  price_item: "요금",
};

/** 후보 필드 → 지금 saunas 에 들어 있는 값(비교용). */
const CURRENT_COL: Record<string, string> = {
  sauna_room_temp_m: "sauna_room_temp_m",
  sauna_room_temp_f: "sauna_room_temp_f",
  cold_bath_temp_m: "cold_bath_temp_m",
  cold_bath_temp_f: "cold_bath_temp_f",
  sauna_kind: "sauna_kind",
  has_outdoor: "has_outdoor",
  has_sesin: "has_sesin",
  parking_note: "parking_note",
  water_note: "water_note",
  hours_text: "hours",
  price_item: "price_list",
};

const SOURCE_LABEL: Record<string, string> = {
  naver: "네이버(업주)",
  official: "공식 홈페이지",
  blog: "블로그",
  kakao: "카카오",
  image_ocr: "이미지 판독",
};

function fmt(field: string, v: unknown): string {
  if (v == null) return "—";
  if (field.includes("temp")) return `${v}°`;
  if (typeof v === "boolean") return v ? "있음" : "없음";
  if (Array.isArray(v)) {
    if (!v.length) return "—";
    return v
      .map((x) => (typeof x === "object" && x ? `${(x as { name: string }).name} ${(x as { price: number | null }).price ?? ""}` : String(x)))
      .join(", ");
  }
  if (typeof v === "object") {
    const o = v as { name?: string; price?: number };
    return `${o.name ?? ""} ${o.price?.toLocaleString() ?? ""}원`;
  }
  return String(v);
}

/**
 * 사실 검수함 — 크롤 에이전트가 근거와 함께 모았지만 규칙으로 자동 반영되지 않은 값.
 * 근거 인용과 출처를 보고 승인(=saunas 반영)하거나 반려한다. 권한은 서버 라우트가 강제.
 */
export function FactInbox() {
  const [status, setStatus] = useState<Status>("pending");
  const [items, setItems] = useState<Group[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/facts?status=${status}`);
      const json = await res.json();
      setItems(res.ok ? (json.items ?? []) : []);
    } catch {
      setItems([]);
    }
    setLoading(false);
  }, [status]);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  const act = async (candidateId: string, action: "approve" | "reject") => {
    if (busyId) return;
    setBusyId(candidateId);
    try {
      await fetch("/api/admin/facts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ candidateId, action }),
      });
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const total = items.reduce((n, g) => n + g.candidates.length, 0);

  return (
    <>
      <div className="flex gap-[6px]" role="tablist" aria-label="상태">
        {(["pending", "accepted", "rejected"] as Status[]).map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={status === s}
            onClick={() => setStatus(s)}
            className={`rounded-full px-[12px] py-[6px] text-[12px] font-semibold ${
              status === s ? "bg-ink text-white" : "border border-line text-muted"
            }`}
          >
            {s === "pending" ? "검수 대기" : s === "accepted" ? "반영됨" : "반려"}
          </button>
        ))}
        {!loading && <span className="ml-auto self-center text-[12px] text-muted">{total}건</span>}
      </div>

      {loading ? (
        <div className="flex justify-center py-[40px] text-muted">
          <Loader2 size={20} className="animate-spin" />
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center py-[48px] text-center">
          <ShieldCheck size={30} className="text-[#C9C4BD]" />
          <p className="mt-[8px] text-[13px] text-muted">처리할 항목이 없어요</p>
        </div>
      ) : (
        <ul className="flex flex-col gap-[14px]">
          {items.map((g) => {
            const s = g.sauna;
            return (
              <li key={s?.id ?? g.candidates[0].id} className="rounded-[14px] border border-line bg-card p-[14px]">
                <div className="flex items-baseline justify-between gap-[8px]">
                  {s?.slug ? (
                    <Link
                      href={`/sauna/${encodeURIComponent(s.sido ?? "-")}/${s.slug}`}
                      className="truncate text-[15px] font-semibold text-ink underline"
                    >
                      {s.name}
                    </Link>
                  ) : (
                    <span className="truncate text-[15px] font-semibold text-ink">{s?.name ?? "(삭제된 시설)"}</span>
                  )}
                  <span className="flex-none text-[12px] text-muted">{s?.sigungu}</span>
                </div>

                <ul className="mt-[10px] flex flex-col divide-y divide-line">
                  {g.candidates.map((c) => (
                    <li key={c.id} className="py-[10px]">
                      <div className="flex items-center justify-between gap-[8px]">
                        <div className="min-w-0 text-[13px]">
                          <span className="text-muted">{FIELD_LABEL[c.field] ?? c.field}</span>{" "}
                          <span className="font-semibold text-ink">{fmt(c.field, c.value)}</span>
                          {s && (
                            <span className="ml-[6px] text-[12px] text-muted">
                              (현재 {fmt(c.field, s[CURRENT_COL[c.field]])})
                            </span>
                          )}
                        </div>
                        {status === "pending" && (
                          <div className="flex flex-none gap-[6px]">
                            <button
                              type="button"
                              aria-label="승인"
                              disabled={busyId === c.id}
                              onClick={() => act(c.id, "approve")}
                              className="flex h-[32px] items-center gap-[4px] rounded-full bg-brand px-[11px] text-[12px] font-semibold text-white disabled:opacity-40"
                            >
                              <Check size={13} /> 승인
                            </button>
                            <button
                              type="button"
                              aria-label="반려"
                              disabled={busyId === c.id}
                              onClick={() => act(c.id, "reject")}
                              className="flex h-[32px] items-center gap-[4px] rounded-full border border-line px-[11px] text-[12px] font-semibold text-ink disabled:opacity-40"
                            >
                              <X size={13} /> 반려
                            </button>
                          </div>
                        )}
                      </div>
                      {c.evidence?.quote && (
                        <blockquote className="mt-[6px] border-l-2 border-line pl-[8px] text-[12px] leading-[1.55] text-ink/80">
                          {c.evidence.quote}
                        </blockquote>
                      )}
                      <div className="mt-[4px] flex items-center gap-[6px] text-[11px] text-muted">
                        <span>{SOURCE_LABEL[c.source_kind] ?? c.source_kind}</span>
                        {c.observed_at && <span>· {c.observed_at}</span>}
                        {c.decided_by && <span>· {c.decided_by === "rule" ? "규칙 자동" : c.decided_by}</span>}
                        <a
                          href={c.source_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-[2px] underline"
                        >
                          원문 <ExternalLink size={11} />
                        </a>
                      </div>
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

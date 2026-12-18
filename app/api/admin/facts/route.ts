import { NextResponse, type NextRequest } from "next/server";
import { getAdminUser } from "@/lib/admin";
import { getAdminClient } from "@/lib/supabase/admin";
import {
  patchForApproval,
  SINGLE_VALUE_FIELDS,
  type ApprovalRow,
} from "@/lib/ingest/agent/merge";

export const runtime = "nodejs"; // service_role(RLS 우회)
export const dynamic = "force-dynamic";

/**
 * 관리자 사실 검수함 — 크롤 에이전트가 근거와 함께 모았지만 규칙으로 자동 반영되지 않은
 * 후보(status=pending)를 시설 단위로 묶어 내려주고, 승인·반려를 받는다.
 *
 * GET  /api/admin/facts?status=pending|accepted|rejected  → { items: FactGroup[] }
 * POST /api/admin/facts { candidateId, action: "approve" | "reject" }
 *   approve: saunas 에 반영(출처 'admin' 기록 → 이후 크롤이 덮지 않음),
 *            같은 필드의 다른 값 pending 후보는 superseded.
 */

const CUR_COLS =
  "id, name, sido, sigungu, slug, sauna_room_temp_m, sauna_room_temp_f, cold_bath_temp_m, cold_bath_temp_f, " +
  "sauna_room_temp, cold_bath_temp, sauna_kind, has_outdoor, has_sesin, parking_note, has_parking, water_note, " +
  "hours, hours_json, price, price_list, field_sources";

export async function GET(req: NextRequest) {
  const user = await getAdminUser();
  if (!user) return NextResponse.json({ ok: false, reason: "forbidden" }, { status: 403 });

  const status = req.nextUrl.searchParams.get("status") ?? "pending";
  if (!["pending", "accepted", "rejected"].includes(status)) {
    return NextResponse.json({ ok: false, reason: "bad_status" }, { status: 400 });
  }
  const admin = getAdminClient();
  const { data, error } = await admin
    .from("sauna_fact_candidates")
    .select(
      "id, sauna_id, field, value, source_kind, source_url, evidence, observed_at, confidence, status, decided_by, created_at",
    )
    .eq("status", status)
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) return NextResponse.json({ ok: false, reason: "query_failed" }, { status: 500 });

  const ids = [...new Set((data ?? []).map((c) => c.sauna_id))];
  const { data: saunas } = ids.length
    ? await admin.from("saunas").select(CUR_COLS).in("id", ids)
    : { data: [] };
  const byId = new Map((saunas ?? []).map((s) => [(s as unknown as { id: string }).id, s]));

  const groups = new Map<string, { sauna: unknown; candidates: unknown[] }>();
  for (const c of data ?? []) {
    const g = groups.get(c.sauna_id) ?? { sauna: byId.get(c.sauna_id) ?? null, candidates: [] };
    g.candidates.push(c);
    groups.set(c.sauna_id, g);
  }
  return NextResponse.json({ ok: true, items: [...groups.values()] });
}

export async function POST(req: NextRequest) {
  const user = await getAdminUser();
  if (!user) return NextResponse.json({ ok: false, reason: "forbidden" }, { status: 403 });

  const body = (await req.json().catch(() => null)) as {
    candidateId?: string;
    action?: string;
  } | null;
  if (!body?.candidateId || !["approve", "reject"].includes(body.action ?? "")) {
    return NextResponse.json({ ok: false, reason: "bad_request" }, { status: 400 });
  }

  const admin = getAdminClient();
  const { data: c, error } = await admin
    .from("sauna_fact_candidates")
    .select("id, sauna_id, field, value, source_url, evidence, status")
    .eq("id", body.candidateId)
    .single();
  if (error || !c) return NextResponse.json({ ok: false, reason: "not_found" }, { status: 404 });
  if (c.status !== "pending") {
    return NextResponse.json({ ok: false, reason: "already_decided" }, { status: 409 });
  }

  const now = new Date();
  const decidedBy = user.email ?? "admin";

  if (body.action === "approve") {
    const { data: cur, error: e1 } = await admin.from("saunas").select(CUR_COLS).eq("id", c.sauna_id).single();
    if (e1 || !cur) return NextResponse.json({ ok: false, reason: "sauna_not_found" }, { status: 404 });
    const patch = patchForApproval(c, cur as unknown as ApprovalRow, now);
    const { error: e2 } = await admin.from("saunas").update(patch).eq("id", c.sauna_id);
    if (e2) return NextResponse.json({ ok: false, reason: "update_failed" }, { status: 500 });

    if (SINGLE_VALUE_FIELDS.has(c.field)) {
      await admin
        .from("sauna_fact_candidates")
        .update({ status: "superseded", decided_by: decidedBy, decided_at: now.toISOString() })
        .eq("sauna_id", c.sauna_id)
        .eq("field", c.field)
        .eq("status", "pending")
        .neq("id", c.id);
    }
  }

  const { error: e3 } = await admin
    .from("sauna_fact_candidates")
    .update({
      status: body.action === "approve" ? "accepted" : "rejected",
      decided_by: decidedBy,
      decided_at: now.toISOString(),
    })
    .eq("id", c.id);
  if (e3) return NextResponse.json({ ok: false, reason: "update_failed" }, { status: 500 });

  return NextResponse.json({ ok: true });
}

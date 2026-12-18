/**
 * 이미 쌓인 후보(sauna_fact_candidates)에 현재 반영 규칙(lib/ingest/agent/merge.ts)을 다시 적용한다.
 * 규칙을 바꾼 뒤 재수집 없이 DB를 맞출 때 쓴다. 관리자가 반려한 후보는 제외(밀려났던 후보는 다시 본다).
 *
 *   pnpm reapply:facts -- --dry     # 무엇이 바뀌는지만
 *   pnpm reapply:facts
 */
import { config } from "dotenv";
config({ path: ".env.local" });
import { createClient } from "@supabase/supabase-js";
import { decide, type SaunaFactsRow } from "../lib/ingest/agent/merge";
import type { VerifiedFact } from "../lib/ingest/agent/verify";

const dry = process.argv.includes("--dry");
const COLS =
  "id, name, sauna_room_temp_m, sauna_room_temp_f, cold_bath_temp_m, cold_bath_temp_f, sauna_room_temp, cold_bath_temp, " +
  "sauna_kind, has_outdoor, has_sesin, parking_note, has_parking, water_note, hours, hours_json, price, price_list, field_sources";

interface Cand {
  id: number;
  sauna_id: string;
  field: VerifiedFact["field"];
  value: VerifiedFact["value"];
  source_kind: VerifiedFact["sourceKind"];
  source_url: string;
  evidence: { quote?: string };
  observed_at: string | null;
  confidence: string;
  status: string;
}

async function main() {
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

  const cands: Cand[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("sauna_fact_candidates")
      .select("id, sauna_id, field, value, source_kind, source_url, evidence, observed_at, confidence, status")
      .in("status", ["pending", "accepted", "superseded"])
      .order("id")
      .range(from, from + 999);
    if (error) throw error;
    cands.push(...(data as Cand[]));
    if (!data || data.length < 1000) break;
  }
  const bySauna = new Map<string, Cand[]>();
  for (const c of cands) bySauna.set(c.sauna_id, [...(bySauna.get(c.sauna_id) ?? []), c]);

  const changed: Record<string, number> = {};
  let venues = 0;
  let newlyAccepted = 0;
  const ids = [...bySauna.keys()];
  for (let i = 0; i < ids.length; i += 200) {
    const { data: rows, error } = await sb.from("saunas").select(COLS).in("id", ids.slice(i, i + 200));
    if (error) throw error;
    for (const row of rows as unknown as (SaunaFactsRow & { id: string; name: string })[]) {
      const list = bySauna.get(row.id)!;
      const facts: VerifiedFact[] = list.map((c) => ({
        field: c.field,
        value: c.value,
        sourceKind: c.source_kind,
        sourceUrl: c.source_url,
        quote: c.evidence?.quote ?? "",
        observedAt: c.observed_at,
        confidence: c.confidence === "high" ? "high" : "medium",
      }));
      const { patch, accepted } = decide(facts, row);
      const fields = Object.keys(patch).filter((k) => k !== "field_sources");
      const acceptIds = [...accepted].map((k) => list[k]).filter((c) => c.status !== "accepted").map((c) => c.id);
      if (!fields.length && !acceptIds.length) continue;
      venues++;
      newlyAccepted += acceptIds.length;
      fields.forEach((f) => (changed[f] = (changed[f] ?? 0) + 1));
      if (dry) {
        if (venues <= 15) console.log(`${row.name}: ${fields.map((f) => `${f}=${JSON.stringify(patch[f as keyof typeof patch]).slice(0, 60)}`).join(" · ")}`);
        continue;
      }
      if (fields.length) {
        const { error: e1 } = await sb.from("saunas").update(patch).eq("id", row.id);
        if (e1) throw e1;
      }
      if (acceptIds.length) {
        const { error: e2 } = await sb
          .from("sauna_fact_candidates")
          .update({ status: "accepted", decided_by: "rule", decided_at: new Date().toISOString() })
          .in("id", acceptIds);
        if (e2) throw e2;
      }
    }
  }
  console.log(`${dry ? "[DRY] " : ""}후보 ${cands.length}건 · 바뀐 시설 ${venues}곳 · 새로 반영된 후보 ${newlyAccepted}건`);
  console.log("필드별 시설 수", changed);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

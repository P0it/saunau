/**
 * 브라우저 에이전트 수집 — 근거 붙은 사실 후보를 모으고 규칙으로 saunas 에 반영한다.
 * 설계: docs/superpowers/specs/2026-12-18-browser-agent-crawl-design.md
 *
 *   pnpm crawl:agent -- --ids <uuid,uuid> --dry        # 추출·검증 결과만 출력(쓰기 X) ← 먼저
 *   pnpm crawl:agent -- --ids <uuid,uuid>              # 후보 저장 + 규칙 반영
 *   pnpm crawl:agent -- --limit 20 --region 서울       # 아직 안 본 곳 중 찜 많은 순
 *   pnpm crawl:agent -- --ids ... --report out.json    # before/after 리포트 파일
 *
 * 흐름: 페이지 묶음(sources) → claude -p 추출(extract, 도구 없음) → 인용 대조(verify)
 *       → sauna_fact_candidates 저장 → 규칙 병합(merge) → saunas 패치.
 * 반영 안 된 후보는 status=pending 으로 남아 /admin/facts 검수함에 뜬다.
 *
 * 사전: .env.local(SUPABASE·NAVER 키), 마이그레이션 0033, PATH 의 claude CLI, 시스템 Chrome.
 * 모델: AGENT_MODEL(기본 haiku). 로그인된 Claude 플랜으로 돈다(별도 과금 없음).
 */
import { writeFileSync } from "node:fs";
import { config } from "dotenv";
import { getAdminClient } from "../lib/supabase/admin";
import { getNaverCreds } from "../lib/ingest/naver/blogSearch";
import { AgentBrowser } from "../lib/ingest/agent/browser";
import { collectPages, type SaunaTarget } from "../lib/ingest/agent/sources";
import { AGENT_MODEL, extractFacts } from "../lib/ingest/agent/extract";
import { verifyFacts } from "../lib/ingest/agent/verify";
import { decide, type SaunaFactsRow } from "../lib/ingest/agent/merge";

config({ path: ".env.local" });
config();

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? "") : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

const FACT_COLS =
  "sauna_room_temp_m, sauna_room_temp_f, cold_bath_temp_m, cold_bath_temp_f, sauna_room_temp, cold_bath_temp, " +
  "sauna_kind, has_outdoor, has_sesin, parking_note, has_parking, water_note, field_sources";

async function main() {
  const dry = flag("dry");
  const supabase = getAdminClient();
  const creds = getNaverCreds();

  let q = supabase
    .from("saunas")
    .select(`id, name, sigungu, naver_place_id, website_url, ${FACT_COLS}`)
    .is("closed_date", null);
  const ids = arg("ids");
  if (ids) q = q.in("id", ids.split(","));
  else {
    q = q.not("naver_place_id", "is", null).order("favorite_count", { ascending: false });
    const region = arg("region");
    if (region) q = q.like("sido", `${region}%`);
    q = q.limit(Number(arg("limit") ?? 5));
  }
  const { data: targets, error } = await q;
  if (error) throw error;
  console.log(`대상 ${targets.length}곳 · 모델 ${AGENT_MODEL} · ${dry ? "DRY(쓰기 없음)" : "저장+반영"}`);

  let runId: string | null = null;
  if (!dry) {
    const { data: run, error: e } = await supabase
      .from("crawl_runs")
      .insert({ mode: "apply", model: AGENT_MODEL, note: arg("note") ?? null })
      .select("id")
      .single();
    if (e) throw e;
    runId = run.id;
  }

  const browser = new AgentBrowser();
  await browser.open();
  const report: unknown[] = [];
  const totals = { pages: 0, raw: 0, verified: 0, rejected: 0, accepted: 0, fieldsFilled: 0 };

  try {
    for (const row of targets as unknown as (SaunaTarget & SaunaFactsRow)[]) {
      console.log(`\n■ ${row.name} (${row.sigungu ?? "-"})`);
      const t0 = Date.now();
      const { pages, blocked } = await collectPages(browser, row, creds);
      if (blocked.length) console.log(`  ⚠ 차단: ${blocked.join(", ")}`);
      console.log(`  페이지 ${pages.length}장: ${pages.map((p) => p.kind).join(", ")}`);

      const raw = await extractFacts(row.name, pages);
      const { ok, rejected } = verifyFacts(raw, pages);
      const { patch, accepted } = decide(ok, row);
      for (const r of rejected) console.log(`  ✗ ${r.fact.field}=${JSON.stringify(r.fact.value)} — ${r.reason}`);
      ok.forEach((f, i) =>
        console.log(`  ${accepted.has(i) ? "✓" : "·"} [${f.sourceKind}] ${f.field}=${JSON.stringify(f.value)}  “${f.quote}”`),
      );
      const filled = Object.keys(patch).filter((k) => k !== "field_sources");
      console.log(`  → 반영: ${filled.length ? filled.map((k) => `${k}=${JSON.stringify(patch[k as keyof typeof patch])}`).join(", ") : "없음"} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

      totals.pages += pages.length;
      totals.raw += raw.length;
      totals.verified += ok.length;
      totals.rejected += rejected.length;
      totals.accepted += accepted.size;
      totals.fieldsFilled += filled.length;

      if (!dry) {
        // 재수집 시 같은 후보(필드·값·출처 동일)가 검수함에 중복으로 쌓이지 않게 거른다
        const { data: existing } = await supabase
          .from("sauna_fact_candidates")
          .select("field, value, source_url")
          .eq("sauna_id", row.id);
        const seen = new Set(
          (existing ?? []).map((c) => `${c.field}|${JSON.stringify(c.value)}|${c.source_url}`),
        );
        const fresh = ok
          .map((f, i) => ({ f, i }))
          .filter(({ f }) => !seen.has(`${f.field}|${JSON.stringify(f.value)}|${f.sourceUrl}`));
        if (fresh.length) {
          const now = new Date().toISOString();
          const { error: e1 } = await supabase.from("sauna_fact_candidates").insert(
            fresh.map(({ f, i }) => ({
              sauna_id: row.id,
              run_id: runId,
              field: f.field,
              value: f.value,
              source_kind: f.sourceKind,
              source_url: f.sourceUrl,
              evidence: { kind: "text", quote: f.quote },
              observed_at: f.observedAt,
              confidence: f.confidence,
              status: accepted.has(i) ? "accepted" : "pending",
              decided_by: accepted.has(i) ? "rule" : null,
              decided_at: accepted.has(i) ? now : null,
            })),
          );
          if (e1) throw e1;
        }
        if (filled.length) {
          const { error: e2 } = await supabase.from("saunas").update(patch).eq("id", row.id);
          if (e2) throw e2;
        }
      }

      const before = Object.fromEntries(filled.map((k) => [k, row[k as keyof SaunaFactsRow]]));
      report.push({
        id: row.id,
        name: row.name,
        sigungu: row.sigungu,
        pages: pages.map((p) => ({ kind: p.kind, url: p.url, chars: p.text.length })),
        before,
        after: Object.fromEntries(filled.map((k) => [k, patch[k as keyof typeof patch]])),
        accepted: ok.filter((_, i) => accepted.has(i)),
        pending: ok.filter((_, i) => !accepted.has(i)),
        rejected: rejected.map((r) => ({ ...r.fact, reason: r.reason })),
      });
    }
  } finally {
    await browser.close();
  }

  console.log(`\n합계 ${JSON.stringify(totals)}`);
  if (runId) {
    await supabase
      .from("crawl_runs")
      .update({ finished_at: new Date().toISOString(), stats: totals })
      .eq("id", runId);
  }
  const out = arg("report");
  if (out) {
    writeFileSync(out, JSON.stringify({ model: AGENT_MODEL, totals, items: report }, null, 2));
    console.log(`리포트: ${out}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

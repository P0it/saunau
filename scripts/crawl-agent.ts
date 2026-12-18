/**
 * 브라우저 에이전트 수집 — 근거 붙은 사실 후보를 모으고 규칙으로 saunas 에 반영한다.
 * 설계: docs/superpowers/specs/2026-12-18-browser-agent-crawl-design.md
 *
 *   pnpm crawl:agent -- --ids <uuid,uuid> --dry        # 추출·검증 결과만 출력(쓰기 X) ← 먼저
 *   pnpm crawl:agent -- --ids <uuid,uuid>              # 후보 저장 + 규칙 반영
 *   pnpm crawl:agent -- --limit 20 --region 서울       # 찜 많은 순 N곳
 *   pnpm crawl:agent -- --all --concurrency 12         # 영업 중 전체(이어하기 지원)
 *   pnpm crawl:agent -- --due --limit 100              # 정기 동기화: 미수집 → 90일 지난 순
 *   pnpm crawl:agent -- --ids ... --report out.json    # before/after 리포트 파일
 *
 * 흐름: 페이지 묶음(sources) → claude -p 추출(extract, 도구 없음) → 인용 대조(verify)
 *       → sauna_fact_candidates 저장 → 규칙 병합(merge) → saunas 패치.
 * 반영 안 된 후보는 status=pending 으로 남아 /admin/facts 검수함에 뜬다.
 *
 * 이어하기: 처리한 시설 id 를 --done 파일(기본 .crawl-agent-done.txt)에 한 줄씩 적고, 다음 실행에서
 *   건너뛴다. 실패한 시설은 적지 않으므로 다시 돌리면 재시도된다. 처음부터 다시: --fresh.
 * 정기 동기화: 처리한 시설은 saunas.agent_checked_at 을 남긴다. --due 는 null(새 시설) 먼저,
 *   그다음 --days(기본 90)일 지난 곳을 오래된 순으로 고른다. 주기 실행은 외부(로컬 에이전트 루틴 등)에서 이 명령을 부른다.
 * 동시 실행 방지: .crawl-agent.lock(pid) — 다른 실행이 살아 있으면 바로 종료한다.
 * 안전장치: 차단(캡차)이 연속 3곳, 또는 추출 실패(사용량 한도 등)가 연속 6곳이면 스스로 멈춘다.
 *
 * 사전: .env.local(SUPABASE·NAVER 키), 마이그레이션 0033, PATH 의 claude CLI, 시스템 Chrome.
 * 모델: AGENT_MODEL(기본 haiku). 로그인된 Claude 플랜으로 돈다(별도 과금 없음).
 */
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
  "sauna_kind, has_outdoor, has_sesin, parking_note, has_parking, water_note, hours, hours_json, price, price_list, field_sources";
const SELECT = `id, name, sigungu, naver_place_id, website_url, ${FACT_COLS}`;

type Row = SaunaTarget & SaunaFactsRow;

const MAX_BLOCKED_STREAK = 3;
const MAX_FAIL_STREAK = 6;

async function loadTargets(supabase: ReturnType<typeof getAdminClient>): Promise<Row[]> {
  const ids = arg("ids");
  if (ids) {
    const { data, error } = await supabase.from("saunas").select(SELECT).in("id", ids.split(","));
    if (error) throw error;
    return data as unknown as Row[];
  }
  if (flag("due")) {
    const cutoff = new Date(Date.now() - Number(arg("days") ?? 90) * 86_400_000).toISOString();
    const { data, error } = await supabase
      .from("saunas")
      .select(SELECT)
      .is("closed_date", null)
      .eq("is_sesin_shop", false)
      .or(`agent_checked_at.is.null,agent_checked_at.lt.${cutoff}`)
      .order("agent_checked_at", { ascending: true, nullsFirst: true })
      .limit(Number(arg("limit") ?? 100));
    if (error) throw error;
    return data as unknown as Row[];
  }
  const limit = flag("all") ? Infinity : Number(arg("limit") ?? 5);
  const region = arg("region");
  const out: Row[] = [];
  const PAGE = 1000; // PostgREST 기본 상한
  for (let from = 0; out.length < limit; from += PAGE) {
    let q = supabase
      .from("saunas")
      .select(SELECT)
      .is("closed_date", null)
      .eq("is_sesin_shop", false)
      .order("favorite_count", { ascending: false })
      .order("rating_count", { ascending: false })
      .order("id")
      .range(from, from + PAGE - 1);
    if (region) q = q.like("sido", `${region}%`);
    const { data, error } = await q;
    if (error) throw error;
    out.push(...(data as unknown as Row[]));
    if (data.length < PAGE) break;
  }
  return out.slice(0, limit);
}

async function main() {
  const dry = flag("dry");
  const supabase = getAdminClient();
  const creds = getNaverCreds();
  const concurrency = Math.max(1, Number(arg("concurrency") ?? 1));

  const doneFile = arg("done") ?? ".crawl-agent-done.txt";
  if (flag("fresh") && existsSync(doneFile)) writeFileSync(doneFile, "");
  const done = new Set(
    !dry && flag("all") && existsSync(doneFile) ? readFileSync(doneFile, "utf8").split(/\r?\n/).filter(Boolean) : [],
  );

  // 동시 실행 방지 — 정기 동기화가 전량 실행과 겹치지 않게
  const LOCK = ".crawl-agent.lock";
  if (!dry) {
    if (existsSync(LOCK)) {
      const pid = Number(readFileSync(LOCK, "utf8"));
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        /* 죽은 프로세스의 잠금 → 무시 */
      }
      if (alive) {
        console.log(`다른 crawl:agent 실행 중(pid ${pid}) — 종료`);
        return;
      }
    }
    writeFileSync(LOCK, String(process.pid));
    process.on("exit", () => {
      try {
        if (readFileSync(LOCK, "utf8") === String(process.pid)) unlinkSync(LOCK);
      } catch {
        /* 이미 지워짐 */
      }
    });
  }

  const all = await loadTargets(supabase);
  const targets = all.filter((r) => !done.has(r.id));
  const verbose = flag("verbose") || targets.length <= 10;
  console.log(
    `대상 ${targets.length}곳 (이미 처리 ${all.length - targets.length}곳 건너뜀) · 모델 ${AGENT_MODEL} · ` +
      `동시 ${concurrency} · ${dry ? "DRY(쓰기 없음)" : "저장+반영"}`,
  );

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
  const totals = {
    venues: 0, failed: 0, blocked: 0, pages: 0, raw: 0, verified: 0, rejected: 0, accepted: 0, fieldsFilled: 0,
  };
  let blockedStreak = 0;
  let failStreak = 0;
  let stopReason: string | null = null;
  const started = Date.now();

  const saveStats = async () => {
    if (runId) await supabase.from("crawl_runs").update({ stats: totals }).eq("id", runId);
  };

  async function processOne(row: Row) {
    const t0 = Date.now();
    const { pages, blocked } = await collectPages(browser, row, creds);
    if (blocked.length) {
      totals.blocked++;
      if (++blockedStreak >= MAX_BLOCKED_STREAK) stopReason = `차단 연속 ${blockedStreak}곳: ${blocked.join(", ")}`;
      console.log(`  ⚠ ${row.name} 차단: ${blocked.join(", ")}`);
      return; // 차단된 시설은 done 에 안 적는다 → 다음 실행에서 재시도
    }
    blockedStreak = 0;

    const raw = await extractFacts(row.name, pages);
    const { ok, rejected } = verifyFacts(raw, pages);
    const { patch, accepted } = decide(ok, row);
    const filled = Object.keys(patch).filter((k) => k !== "field_sources");

    if (verbose) {
      console.log(`\n■ ${row.name} (${row.sigungu ?? "-"}) 페이지 ${pages.length}장: ${pages.map((p) => p.kind).join(", ")}`);
      for (const r of rejected) console.log(`  ✗ ${r.fact.field}=${JSON.stringify(r.fact.value)} — ${r.reason}`);
      ok.forEach((f, i) =>
        console.log(`  ${accepted.has(i) ? "✓" : "·"} [${f.sourceKind}] ${f.field}=${JSON.stringify(f.value)}  “${f.quote}”`),
      );
    }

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
      const { error: e2 } = await supabase
        .from("saunas")
        .update({ ...(filled.length ? patch : {}), agent_checked_at: new Date().toISOString() })
        .eq("id", row.id);
      if (e2) throw e2;
      if (flag("all")) appendFileSync(doneFile, `${row.id}\n`);
    }

    totals.venues++;
    totals.pages += pages.length;
    totals.raw += raw.length;
    totals.verified += ok.length;
    totals.rejected += rejected.length;
    totals.accepted += accepted.size;
    totals.fieldsFilled += filled.length;

    const sec = ((Date.now() - t0) / 1000).toFixed(0);
    const applied = filled.length
      ? filled.map((k) => `${k}=${JSON.stringify(patch[k as keyof typeof patch])}`).join(", ")
      : "-";
    console.log(
      `${verbose ? "  → " : `[${totals.venues}/${targets.length}] ${row.name} · `}페이지 ${pages.length} · 후보 ${ok.length} · 반영 ${applied} (${sec}s)`,
    );

    if (flag("report")) {
      report.push({
        id: row.id,
        name: row.name,
        sigungu: row.sigungu,
        pages: pages.map((p) => ({ kind: p.kind, url: p.url, chars: p.text.length })),
        before: Object.fromEntries(filled.map((k) => [k, row[k as keyof SaunaFactsRow]])),
        after: Object.fromEntries(filled.map((k) => [k, patch[k as keyof typeof patch]])),
        accepted: ok.filter((_, i) => accepted.has(i)),
        pending: ok.filter((_, i) => !accepted.has(i)),
        rejected: rejected.map((r) => ({ ...r.fact, reason: r.reason })),
      });
    }
  }

  // 워커 풀 — 브라우저 1개를 공유하고, 도메인 간격은 browser.ts 의 슬롯 예약이 보장한다.
  let next = 0;
  const worker = async () => {
    while (!stopReason && next < targets.length) {
      const row = targets[next++];
      try {
        await processOne(row);
        failStreak = 0;
      } catch (e) {
        totals.failed++;
        console.log(`  ✗ ${row.name} 실패: ${(e as Error).message.slice(0, 160)}`);
        if (++failStreak >= MAX_FAIL_STREAK) stopReason = `실패 연속 ${failStreak}곳(사용량 한도·네트워크 확인)`;
      }
      if ((totals.venues + totals.failed) % 20 === 0) {
        await saveStats();
        const done = totals.venues + totals.failed + totals.blocked;
        const perVenue = (Date.now() - started) / Math.max(1, done);
        const etaH = ((targets.length - done) * perVenue) / 3_600_000;
        console.log(`── 진행 ${done}/${targets.length} · 반영 필드 ${totals.fieldsFilled} · 남은 예상 ${etaH.toFixed(1)}시간`);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    await browser.close();
  }

  if (stopReason) console.log(`\n⛔ 중단: ${stopReason} — 원인 해결 후 같은 명령으로 다시 실행하면 이어서 진행`);
  console.log(`\n합계 ${JSON.stringify(totals)}`);
  if (runId) {
    await supabase
      .from("crawl_runs")
      .update({
        finished_at: new Date().toISOString(),
        stats: { ...totals, stopped: stopReason },
      })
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

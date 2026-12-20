/**
 * 사진 에이전트 — 사진 없는 시설에 블로그 후기·네이버 방문자 사진을 Claude 가 골라 채운다.
 * 흐름·원칙: lib/ingest/agent/photos.ts
 *
 *   pnpm crawl:photos -- --dry --limit 5             # 쓰기 없이, 결과 이미지를 --out 폴더에
 *   pnpm crawl:photos -- --limit 200 --concurrency 3 # 실제 수집(사진 없는 곳, 찜 많은 순)
 *   pnpm crawl:photos -- --ids <uuid,uuid>
 *
 * 검수 후 반영(권장): 고르기와 쓰기를 나눈다.
 *   pnpm crawl:photos -- --stage .crawl-photos-stage --limit 100   # 고른 결과만 폴더에(<id>/plan.json + 사진)
 *     → 사람/에이전트가 사진·원문을 보고 plan.json 에 "reject": true (시설 전체) 또는
 *       photos[i].reject = true (사진 한 장) 를 적고, 본 계획엔 "reviewed": "<누가 날짜>" 를 단다
 *       (reviewed 없는 계획은 --apply 가 건너뜀)
 *   pnpm crawl:photos -- --apply .crawl-photos-stage                # 거절 안 된 것만 그대로 DB 에(applied 표시)
 *
 * 탕 안 사진 보강(--interior): 지도에 보이는 곳 중 탕·사우나·찜질 사진이 없는 곳만.
 *   Claude 판정 없이 후보를 모두 스테이징(번호 붙은 sheet.jpg + final-N.jpg)하고 사람/에이전트가 직접 고른다.
 *   고르지 않은 사진엔 reject, 고른 사진엔 tag 를 적는다. 반영은 기존 사진을 두고 더하기만 한다(plan.add).
 *   pnpm crawl:photos -- --interior --stage .crawl-interior-stage --limit 50
 *
 * 대상: 영업 중 + 대표 사진(thumbnail_url) 없음. 업체 사진이 있는 곳은 건드리지 않는다.
 * 이어하기: 처리한 시설은 .crawl-photos-done.txt 에 남겨 다음 실행에서 건너뛴다(--fresh 로 무시).
 * 안전장치: 차단 연속 3곳이면 중단. 사람이 찍힌 사진은 판정·재확인 두 번 거른다.
 */
import { config } from "dotenv";
config({ path: ".env.local" });
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { AgentBrowser, BlockedError } from "../lib/ingest/agent/browser";
import {
  PHOTO_MODEL,
  USABLE_KINDS,
  collectPhotoCandidates,
  contactSheet,
  cropForGallery,
  downloadCandidates,
  judgePhotos,
  pickPhotos,
  recheckPhotos,
  storageKey,
  type DownloadedPhoto,
  type PhotoTag,
} from "../lib/ingest/agent/photos";
import { getNaverCreds } from "../lib/ingest/naver/blogSearch";
import { uploadBytesToStorage } from "../lib/ingest/naver/store";

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (n: string) => process.argv.includes(`--${n}`);
const dry = flag("dry");
const STAGE = arg("stage");
const OUT = arg("out") ?? ".crawl-photos-dry";
const INTERIOR_MODE = flag("interior");
const DONE = INTERIOR_MODE ? ".crawl-interior-done.txt" : ".crawl-photos-done.txt";
/** 크롤로 들어온 사진 — 새 세트로 갈아끼울 대상. 운영자·업주·사용자 사진은 그대로 둔다. */
const CRAWLED = ["google", "naver_crawl", "naver_blog"];
/** 이 출처의 대표 사진은 바꾸지 않는다(사람이 고른 것). */
const KEEP_THUMB = ["owner", "editor", "licensed", "website", "user"];

type SB = SupabaseClient;

/** 심사에서 떨어진 구글 사진을 내리고, 대표 사진이 구글이면 비운다. */
async function dropGoogle(sb: SB, saunaId: string, ids: string[]) {
  const { error } = await sb.from("sauna_photos").update({ is_active: false }).in("id", ids);
  if (error) throw error;
  const { error: e2 } = await sb
    .from("saunas")
    .update({ thumbnail_url: null, thumbnail_source: null })
    .eq("id", saunaId)
    .eq("thumbnail_source", "google");
  if (e2) throw e2;
}

/**
 * 고른 사진을 올리고 기존 수집 사진(구글·네이버·블로그)을 새 세트로 교체한다.
 * 기존에 업체 사진(naver_crawl)이 있었는데 새 세트가 그보다 빈약하면(min(기존,3) 미만) 교체하지 않는다 —
 * 단 새 세트에 탕 안 사진(탕·사우나·찜질)이 있으면 기존 사진을 두고 새 사진만 더한다.
 * 반환: 저장한 장수(0 = 교체 안 함).
 */
/** 저장할 사진 한 장 — 크롭까지 끝난 바이트. 스테이징 폴더에서 다시 읽어도 같은 모양. */
interface ReadyPhoto {
  key: string; // storageKey
  bytes: Buffer; // cropForGallery 결과
  origin: DownloadedPhoto["origin"];
  sourceUrl: string; // 원문 글(없으면 이미지 URL)
  tag: PhotoTag;
}

async function ready(final: DownloadedPhoto[], tags: PhotoTag[]): Promise<ReadyPhoto[]> {
  return Promise.all(
    final.map(async (p, i) => ({
      key: storageKey(p),
      bytes: await cropForGallery(p.bytes),
      origin: p.origin,
      sourceUrl: p.postUrl ?? p.url,
      tag: tags[i],
    })),
  );
}

const INTERIOR: PhotoTag[] = ["bath", "sauna", "jjimjil"];

async function store(sb: SB, saunaId: string, final: ReadyPhoto[], add = false): Promise<number> {
  if (!final.length) return 0;
  const { data: existing, error } = await sb
    .from("sauna_photos")
    .select("id, source")
    .eq("sauna_id", saunaId)
    .eq("is_active", true)
    .is("review_id", null);
  if (error) throw error;
  const old = (existing as { id: string; source: string }[]).filter((e) => CRAWLED.includes(e.source));
  const business = old.filter((e) => e.source === "naver_crawl").length;
  // 새 세트가 업체 사진보다 빈약하면 교체하지 않는다. 다만 탕 안 사진이 있으면 버리기 아까우니
  // 기존 사진은 그대로 두고 새 사진만 더한다(merge).
  const thin = business > 0 && final.length < Math.min(business, 3);
  if (thin && !final.some((p) => INTERIOR.includes(p.tag))) return 0;
  const merge = thin || add;

  const rows = [];
  for (const [i, p] of final.entries()) {
    const s = await uploadBytesToStorage(sb, saunaId, p.key, p.bytes, p.sourceUrl, "gallery");
    if (!s) continue;
    rows.push({
      sauna_id: saunaId,
      storage_path: s.storagePath,
      url: s.url,
      source: p.origin === "business" ? "naver_crawl" : p.origin === "google" ? "google" : "naver_blog",
      source_url: s.sourceUrl, // 서버 전용 — 원문(블로그 글) 링크
      width: s.width,
      height: s.height,
      sort_order: i,
      tag: p.tag,
      is_active: true,
    });
  }
  if (!rows.length) return 0;
  // 같은 사진(같은 storage_path)이 이미 있으면 지우고 새로(재실행 대비)
  await sb.from("sauna_photos").delete().eq("sauna_id", saunaId).in("storage_path", rows.map((r) => r.storage_path));
  const { error: e1 } = await sb.from("sauna_photos").insert(rows);
  if (e1) throw e1;
  const oldIds = merge ? [] : old.map((o) => o.id);
  if (oldIds.length) {
    const { error: e2 } = await sb.from("sauna_photos").update({ is_active: false }).in("id", oldIds);
    if (e2) throw e2;
  }
  const { data: cur } = await sb.from("saunas").select("thumbnail_source").eq("id", saunaId).single();
  if (!KEEP_THUMB.includes((cur as { thumbnail_source: string | null } | null)?.thumbnail_source ?? "")) {
    const { error: e3 } = await sb
      .from("saunas")
      .update({ thumbnail_url: rows[0].url, thumbnail_source: rows[0].source })
      .eq("id", saunaId);
    if (e3) throw e3;
  }
  return rows.length;
}

/** --stage 가 남기는 시설별 계획. 검수자가 reject 를 적는다. */
interface Plan {
  id: string;
  name: string;
  sido: string | null;
  sigungu: string | null;
  naverPlaceUrl: string | null;
  /** store = 새 세트로 교체, dropGoogle = 쓸 사진 없음 + 구글 사진도 탈락 → 구글 사진 내림 */
  action: "store" | "dropGoogle";
  photos: { file: string; key: string; origin: ReadyPhoto["origin"]; sourceUrl: string; imageUrl: string; tag: PhotoTag; reject?: boolean }[];
  googleIds: string[];
  googleUrls: string[];
  reject?: boolean;
  note?: string;
  /** 검수한 사람/에이전트·날짜. 이게 없으면 --apply 가 반영하지 않는다(안 본 결과가 들어가지 않게). */
  reviewed?: string;
  applied?: string;
  /** true = 기존 사진은 그대로 두고 새 사진만 더한다(--interior 보강) */
  add?: boolean;
}

async function applyStage(sb: SB, dir: string) {
  const ids = readdirSync(dir).filter((d) => existsSync(join(dir, d, "plan.json")));
  const st = { plans: ids.length, applied: 0, skippedRejected: 0, already: 0, unreviewed: 0, photos: 0, googleDropped: 0, crossDup: 0 };
  // 같은 사진(바이트가 같음)이 다른 시설 후보에도 있으면 어느 곳 사진인지 알 수 없다 —
  // 구글이 이웃한 두 곳에 같은 사진을 붙여 두는 일이 있다. 그런 사진은 어느 쪽에도 넣지 않는다.
  const owners = new Map<string, Set<string>>();
  const hashOf = (b: Buffer) => createHash("sha1").update(b).digest("hex");
  for (const id of ids) {
    const plan = JSON.parse(readFileSync(join(dir, id, "plan.json"), "utf8")) as Plan;
    for (const p of plan.photos) {
      const fp = join(dir, id, p.file);
      if (!existsSync(fp)) continue;
      const h = hashOf(readFileSync(fp));
      owners.set(h, (owners.get(h) ?? new Set()).add(id));
    }
  }
  for (const id of ids) {
    const f = join(dir, id, "plan.json");
    const plan = JSON.parse(readFileSync(f, "utf8")) as Plan;
    if (plan.applied) {
      st.already++;
      continue;
    }
    if (!plan.reviewed) {
      st.unreviewed++;
      continue;
    }
    if (plan.reject) {
      st.skippedRejected++;
      continue;
    }
    if (plan.action === "dropGoogle") {
      await dropGoogle(sb, plan.id, plan.googleIds);
      st.googleDropped++;
    } else {
      const ok = plan.photos.filter((p) => {
        if (p.reject) return false;
        const shared = owners.get(hashOf(readFileSync(join(dir, id, p.file))));
        if (shared && shared.size > 1) {
          st.crossDup++;
          console.log(`다른 시설과 같은 사진이라 뺌 ${plan.name} · ${p.file} · ${[...shared].filter((x) => x !== id).join(",")}`);
          return false;
        }
        return true;
      });
      if (!ok.length) {
        st.skippedRejected++;
        continue;
      }
      const n = await store(
        sb,
        plan.id,
        ok.map((p) => ({ key: p.key, bytes: readFileSync(join(dir, id, p.file)), origin: p.origin, sourceUrl: p.sourceUrl, tag: p.tag })),
        plan.add,
      );
      st.photos += n;
    }
    plan.applied = new Date().toISOString();
    writeFileSync(f, JSON.stringify(plan, null, 2));
    st.applied++;
    console.log(`반영 ${plan.name} · ${plan.action}`);
  }
  console.log("합계", JSON.stringify(st));
}

interface Row {
  id: string;
  name: string;
  sido: string | null;
  sigungu: string | null;
  naver_place_id: string | null;
}

/** 지도에 보이는 곳(영업 중·검토 대기 아님) 중 플레이스가 있고 탕·사우나·찜질 사진이 없는 곳, 찜 많은 순. */
async function interiorTargets(sb: SB): Promise<(Row & { thumbnail_source: string | null })[]> {
  const rows: (Row & { thumbnail_source: string | null })[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("saunas")
      .select("id, name, sido, sigungu, naver_place_id, thumbnail_source")
      .eq("status", "영업/정상")
      .eq("needs_review", false)
      .not("naver_place_id", "is", null)
      .order("favorite_count", { ascending: false, nullsFirst: false })
      .order("rating_count", { ascending: false, nullsFirst: false })
      .order("id")
      .range(from, from + 999);
    if (error) throw error;
    rows.push(...(data as typeof rows));
    if (data.length < 1000) break;
  }
  const inside = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("sauna_photos")
      .select("sauna_id")
      .eq("is_active", true)
      .in("tag", INTERIOR)
      .range(from, from + 999);
    if (error) throw error;
    for (const p of data as { sauna_id: string }[]) inside.add(p.sauna_id);
    if (data.length < 1000) break;
  }
  return rows.filter((r) => !inside.has(r.id));
}

async function main() {
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });
  if (arg("apply")) return applyStage(sb, arg("apply")!);
  const creds = getNaverCreds();
  const done = new Set(existsSync(DONE) && !flag("fresh") && !dry ? readFileSync(DONE, "utf8").split("\n") : []);

  const limit = flag("all") ? Infinity : Number(arg("limit") ?? 5);
  let rows: (Row & { thumbnail_source: string | null })[] = [];
  if (INTERIOR_MODE) {
    rows = await interiorTargets(sb);
  } else if (arg("ids")) {
    const { data, error } = await sb.from("saunas").select("id, name, sido, sigungu, naver_place_id, thumbnail_source").in("id", arg("ids")!.split(","));
    if (error) throw error;
    rows = data as typeof rows;
  } else {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from("saunas")
        .select("id, name, sido, sigungu, naver_place_id, thumbnail_source")
        .is("closed_date", null)
        .order("favorite_count", { ascending: false, nullsFirst: false })
        .order("rating_count", { ascending: false, nullsFirst: false })
        .order("id")
        .range(from, from + 999);
      if (error) throw error;
      rows.push(...(data as typeof rows));
      if (data.length < 1000) break;
    }
    // 사진 없는 곳 → 구글 사진 → 네이버 업체 사진 → 그 밖 순
    const pri = (s: string | null) => (s == null ? 0 : s === "google" ? 1 : s === "naver_crawl" ? 2 : 3);
    rows = rows.map((r, i) => ({ r, i })).sort((a, b) => pri(a.r.thumbnail_source) - pri(b.r.thumbnail_source) || a.i - b.i).map((x) => x.r);
  }
  const targets = (arg("ids") ? rows : rows.filter((r) => !done.has(r.id))).slice(0, limit);
  if (INTERIOR_MODE && !STAGE) throw new Error("--interior 는 --stage 와 함께 쓴다(직접 고르기)");
  console.log(`대상 ${targets.length}곳 · 모델 ${PHOTO_MODEL}${dry ? " · DRY → " + OUT : ""}${STAGE ? " · STAGE → " + STAGE : ""}`);
  if (dry) mkdirSync(OUT, { recursive: true });
  if (STAGE) mkdirSync(STAGE, { recursive: true });

  const browser = new AgentBrowser();
  await browser.open();
  const stats = { googleDropped: 0, venues: 0, candidates: 0, downloaded: 0, picked: 0, rechecked_out: 0, saved: 0, thumbs: 0, kept: 0, empty: 0 };
  let blockedRun = 0;
  let idx = 0;

  async function one(r: Row) {
    if (INTERIOR_MODE) return oneInterior(r);
    const t0 = Date.now();
    const cands = await collectPhotoCandidates(browser, r, creds);
    // 예전 구글 사진도 같이 심사 — 엉뚱한 사진이 많아 통과한 것만 남긴다
    const { data: g } = await sb
      .from("sauna_photos")
      .select("id, url")
      .eq("sauna_id", r.id)
      .eq("source", "google")
      .eq("is_active", true);
    const google = (g ?? []) as { id: string; url: string }[];
    for (const p of google)
      cands.push({ url: p.url, origin: "google", postUrl: null, blogger: null, postedAt: null, referer: "https://saunau.vercel.app/" });
    const photos = await downloadCandidates(browser, cands, 24);
    stats.candidates += cands.length;
    stats.downloaded += photos.length;
    let saved = 0;
    let line = `후보 ${cands.length} · 받음 ${photos.length}`;
    if (photos.length) {
      const { judgements, thumb, sheet } = await judgePhotos(photos, r.name);
      const picked = pickPhotos(judgements, thumb);
      const pickedPhotos = picked.map((j) => photos[j.n - 1]);
      const reject = await recheckPhotos(pickedPhotos, r.name);
      const final = pickedPhotos.filter((_, i) => !reject.has(i + 1));
      const finalTags = picked.filter((_, i) => !reject.has(i + 1)).map((j) => j.kind as PhotoTag);
      stats.picked += picked.length;
      stats.rechecked_out += picked.length - final.length;
      line += ` · 선택 ${picked.length} · 재확인 제외 ${picked.length - final.length} · 최종 ${final.length}`;
      const kinds: Record<string, number> = {};
      judgements.forEach((j) => (kinds[j.kind] = (kinds[j.kind] ?? 0) + 1));
      line += ` ${JSON.stringify(kinds)}`;
      // 구글 사진은 전부가 쓸모없는 종류(음식·사람·무관 등)로 판정될 때만 내린다 —
      // 외관·탕처럼 쓸 만한 종류가 하나라도 있으면 품질·재확인에서 빠졌어도 그대로 둔다
      const googleUsable = judgements.some(
        (j) => photos[j.n - 1]?.origin === "google" && (USABLE_KINDS as readonly string[]).includes(j.kind),
      );

      if (dry) {
        const dir = join(OUT, `${r.name.replace(/[\\/:*?"<>|]/g, "_")}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "sheet.jpg"), sheet);
        writeFileSync(join(dir, "judgements.json"), JSON.stringify({ judgements, picked, reject: [...reject] }, null, 2));
        for (const [i, p] of final.entries()) writeFileSync(join(dir, `final-${i + 1}.jpg`), await cropForGallery(p.bytes));
      } else if (STAGE) {
        const dropG = !final.length && judgements.length > 0 && google.length > 0 && !googleUsable;
        if (final.length || dropG) {
          const dir = join(STAGE, r.id);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "sheet.jpg"), sheet);
          const rp = await ready(final, finalTags);
          rp.forEach((p, i) => writeFileSync(join(dir, `final-${i + 1}.jpg`), p.bytes));
          const plan: Plan = {
            id: r.id,
            name: r.name,
            sido: r.sido,
            sigungu: r.sigungu,
            naverPlaceUrl: r.naver_place_id ? `https://m.place.naver.com/place/${r.naver_place_id}/home` : null,
            action: final.length ? "store" : "dropGoogle",
            photos: rp.map((p, i) => ({
              file: `final-${i + 1}.jpg`,
              key: p.key,
              origin: p.origin,
              sourceUrl: p.sourceUrl,
              imageUrl: final[i].url,
              tag: p.tag,
            })),
            googleIds: google.map((x) => x.id),
            googleUrls: google.map((x) => x.url),
          };
          writeFileSync(join(dir, "plan.json"), JSON.stringify(plan, null, 2));
          line += ` · STAGE ${plan.action}`;
        }
      } else if (!final.length && judgements.length && google.length && !googleUsable) {
        // 새로 쓸 사진이 하나도 없고 구글 사진도 심사에서 떨어졌다 → 구글 사진 내림(엉뚱한 사진보다 없는 게 낫다)
        await dropGoogle(sb, r.id, google.map((x) => x.id));
        stats.googleDropped++;
      } else {
        saved = await store(sb, r.id, await ready(final, finalTags));
        stats.saved += saved;
        if (saved) stats.thumbs++;
        else if (final.length) stats.kept++;
      }
    }
    if (!dry && !saved) stats.empty++;
    if (!dry) appendFileSync(DONE, `${r.id}\n`);
    stats.venues++;
    console.log(`[${++idx}/${targets.length}] ${r.name} · ${line} (${Math.round((Date.now() - t0) / 1000)}s)`);
  }

  /** 판정 없이 후보 전부를 스테이징 — 탕 안 사진은 사람/에이전트가 sheet.jpg 를 보고 고른다. */
  async function oneInterior(r: Row) {
    const t0 = Date.now();
    const cands = await collectPhotoCandidates(browser, r, creds, { maxPosts: 5, perPost: 10, max: 40 });
    const photos = await downloadCandidates(browser, cands, 24);
    stats.candidates += cands.length;
    stats.downloaded += photos.length;
    if (photos.length) {
      const dir = join(STAGE!, r.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "sheet.jpg"), await contactSheet(photos.map((p) => p.bytes), 320, 240, 4));
      const rp = await ready(photos, photos.map(() => "bath" as PhotoTag));
      rp.forEach((p, i) => writeFileSync(join(dir, `final-${i + 1}.jpg`), p.bytes));
      const plan: Plan = {
        id: r.id,
        name: r.name,
        sido: r.sido,
        sigungu: r.sigungu,
        naverPlaceUrl: r.naver_place_id ? `https://m.place.naver.com/place/${r.naver_place_id}/home` : null,
        action: "store",
        add: true,
        photos: rp.map((p, i) => ({
          file: `final-${i + 1}.jpg`,
          key: p.key,
          origin: p.origin,
          sourceUrl: p.sourceUrl,
          imageUrl: photos[i].url,
          tag: p.tag,
          reject: true, // 기본은 뺌 — 검수자가 고른 사진만 reject 를 지우고 tag 를 적는다
        })),
        googleIds: [],
        googleUrls: [],
      };
      writeFileSync(join(dir, "plan.json"), JSON.stringify(plan, null, 2));
    }
    appendFileSync(DONE, `${r.id}\n`);
    stats.venues++;
    console.log(`[${++idx}/${targets.length}] ${r.name} · 후보 ${cands.length} · 받음 ${photos.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
  }

  const queue = [...targets];
  // 사람이 지켜보지 않는 긴 실행 — 차단·사용량 한도면 멈추지 않고 쉬었다가 다시 한다.
  let failRun = 0;
  let pausedUntil = 0;
  const pause = async (min: number, why: string) => {
    if (Date.now() < pausedUntil) return;
    pausedUntil = Date.now() + min * 60_000;
    console.log(`── ${why} — ${min}분 쉼 (${new Date(pausedUntil).toLocaleTimeString("ko-KR")}까지)`);
  };
  const workers = Array.from({ length: Number(arg("concurrency") ?? 1) }, async () => {
    while (queue.length) {
      const wait = pausedUntil - Date.now();
      if (wait > 0) await new Promise((res) => setTimeout(res, wait));
      const r = queue.shift()!;
      try {
        await one(r);
        blockedRun = 0;
        failRun = 0;
      } catch (e) {
        const msg = (e as Error).message;
        console.log(`[!] ${r.name} 실패: ${msg.slice(0, 160)}`);
        queue.push(r); // 나중에 다시
        if (e instanceof BlockedError && ++blockedRun >= 3) {
          blockedRun = 0;
          await pause(30, "네이버 차단 연속 3번");
        } else if (++failRun >= 5 || /limit|usage|rate|overloaded|429/i.test(msg)) {
          failRun = 0;
          await pause(20, "연속 실패/사용량 한도");
        }
      }
    }
  });
  await Promise.all(workers);
  await browser.close();
  console.log("합계", JSON.stringify(stats));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

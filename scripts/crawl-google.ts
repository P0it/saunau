/**
 * ⛔ **중단됨 — 실행되지 않는다.** (2026-08, 유료 API 사용 중지 결정)
 *
 * 매장 사진은 `pnpm crawl:naver-photos` 로 받는다. 네이버는 무과금인 데다
 * `mediaSource="business"` 로 **업체제공 사진을 구분**해 준다 — 구글 Places 엔
 * 업주가 올린 사진인지 알 방법이 아예 없다(authorAttributions 는 올린 계정 표시명뿐).
 * 국내 업소는 네이버 쪽 자료가 더 많고 정확하기도 하다.
 *
 * 이미 적재된 source='google' 사진 1,700여 장은 **그대로 둔다** — 네이버 업체사진이
 * 없는 매장의 폴백이다(SOURCE_PRIORITY: naver_crawl 2 > google 1 이라 있으면 밀려난다).
 * 런타임은 구글을 호출하지 않는다(사진 바이트는 이미 우리 Storage 에 재호스팅돼 있다).
 *
 * 되살리려면 아래 가드를 지워야 한다. 지우기 전에 반드시 이번 달 사용량을 확인할 것 —
 * Place Photos 는 월 1,000회 무료고 2026-08 에 이미 소진됐다. 2026-07 에 무료분을
 * 424회 넘겨 약 2만원이 청구된 전례가 있다.
 *
 * ── 이하 원본 문서(참고용) ────────────────────────────────────────────────
 *
 * Google Places 사진 백필 (수동/일회성).  유료 API로 매장 사진을 받아
 * 우리 Storage(WebP)로 재호스팅하고 대표 썸네일·갤러리를 채운다.
 *
 *   pnpm crawl:google -- --limit 20            # 매장당 사진 최대 5장
 *   pnpm crawl:google -- --limit 5 --photos 3  # 매장당 3장(과금 절약)
 *   pnpm crawl:google -- --limit 5 --dry        # 매칭/사진수만 출력(다운로드·적재 X)
 *
 * ⚠ 과금: searchText(매장당 1회 — 매칭 실패해도 과금) + photo media(사진당 1회).
 *    무료 한도는 **SKU별 월 단위**(매월 1일 리셋)다:
 *      Text Search Pro   월 5,000회 무료 · 이후 $32/1,000   ← searchPlace 기본(websiteUri 미요청)
 *      Place Photos      월 1,000회 무료 · 이후  $7/1,000
 *    --maxsearch / --maxphoto 를 **둘 다** "월 무료분 - 이번 달 기사용분"으로 걸어라.
 *    사진만 막고 검색을 열어두면 검색에서 터진다(2026-07 에 424회 초과 → 약 2만원 청구).
 *    이번 달 기사용분: 검색 = saunas.photo_checked_at 이 이번 달인 건수(+ dry 실행분은 별도 가산),
 *                    사진 = sauna_photos 의 source='google' 이면서 created_at 이 이번 달인 건수.
 *
 * 매칭 검증: searchPlace() 가 **주소(도로명+건물번호)로 후보를 걸러서** 돌려준다.
 *    검색 1위를 그냥 쓰면 동명의 카페·식당 사진이 대표 썸네일로 올라간다(→ places.ts isSamePlace).
 *    그래서 매칭 실패(noMatch)가 늘어나는 건 정상이다 — 틀린 사진보다 없는 게 낫다.
 *
 * 사전: 1) Places API(New) 사용설정 + 결제 + GOOGLE_MAPS_API_KEY
 *       2) 0002(사진 테이블/버킷) 적용
 * 재개 가능: 이미 google 사진이 있는 매장은 건너뛴다(--force 로 무시).
 */
import { config } from "dotenv";
import { getAdminClient } from "../lib/supabase/admin";
import {
  getGoogleKey,
  searchPlace,
  photoMediaUrl,
} from "../lib/ingest/google/places";
import {
  downloadToStorage,
  saveCrawledPhotos,
  setRepresentativeThumb,
} from "../lib/ingest/naver/store";

config({ path: ".env.local" });
config();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? "") : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 유료 API 사용 중지 스위치(2026-08). 되살리려면 false 로.
 * `as boolean` 은 일부러다 — 리터럴 타입으로 좁혀지면 아래 본문이 통째로 도달 불가가 돼
 * 타입 검사에서 never 로 무너진다.
 */
const DISABLED = true as boolean;

async function main() {
  // 실수로 돌려서 과금되는 일이 없도록 인자 파싱 전에 막는다.
  if (DISABLED) {
    console.error(
      [
        "⛔ crawl:google 은 중단됐습니다 — 유료 API(Google Places)를 쓰지 않기로 했습니다.",
        "",
        "   매장 사진:  pnpm crawl:naver-photos -- --dry --limit 200   (무과금, 업체제공 사진)",
        "",
        "   이미 적재된 google 사진은 그대로 폴백으로 남습니다.",
        "   되살리려면 scripts/crawl-google.ts 의 DISABLED 를 false 로(월 무료분 확인 필수).",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  const limit = Number(arg("limit") ?? "20");
  const maxPhotos = Number(arg("photos") ?? "5");
  const dry = flag("dry");
  const force = flag("force");
  const withBlogs = flag("with-blogs"); // 블로그 후기 있는(인기) 매장만 타겟
  const enzymeOnly = flag("enzyme"); // 효소찜질만 타겟(네이버 수집분은 open_date 없어 뒤로 밀리므로 직접 지정)
  const sesinOnly = flag("sesin"); // 1인 세신샵만 타겟(효소와 동일 이유)
  // 과금 하드캡(실행당). GCP 할당량과 별개의 코드측 2차 안전장치.
  // 기본값 = 월 무료 한도. **이번 달에 이미 쓴 만큼 빼서 넘겨야** 한다(캡은 실행당이지 월누적이 아니다).
  const searchBudget = Number(arg("maxsearch") ?? "5000");
  const photoBudget = Number(arg("maxphoto") ?? "1000");
  let usedSearch = 0;
  let usedPhoto = 0;

  const supabase = getAdminClient();
  const key = getGoogleKey();

  // 시도 마커: 매칭 실패 매장을 다음 실행에서 재검색하지 않게 한다(과금 방지).
  const markChecked = (id: string) =>
    supabase
      .from("saunas")
      .update({ photo_checked_at: new Date().toISOString() })
      .eq("id", id);

  // 대상 후보 수집. --with-blogs 면 블로그 보유 매장만(인기·매칭률↑), 아니면 새로 오픈 우선.
  let saunas: Array<{ id: string; name: string; address: string | null }> = [];
  if (withBlogs) {
    const blogIds = new Set<string>();
    for (let from = 0; ; from += 1000) {
      const { data } = await supabase
        .from("sauna_blog_reviews")
        .select("sauna_id")
        .range(from, from + 999);
      if (!data?.length) break;
      data.forEach((r) => blogIds.add(r.sauna_id as string));
      if (data.length < 1000) break;
    }
    const ids = [...blogIds];
    for (let i = 0; i < ids.length && saunas.length < limit * 3; i += 200) {
      let q = supabase
        .from("saunas")
        .select("id, name, address")
        .in("id", ids.slice(i, i + 200))
        .eq("status", "영업/정상")
        .eq("needs_review", false);
      if (enzymeOnly) q = q.eq("is_enzyme", true);
      if (sesinOnly) q = q.eq("is_sesin_shop", true);
      if (!force) q = q.is("thumbnail_url", null).is("photo_checked_at", null);
      const { data, error } = await q;
      if (error) throw new Error(`대상 조회 실패: ${error.message}`);
      saunas.push(...(data ?? []));
    }
  } else {
    let q = supabase
      .from("saunas")
      .select("id, name, address")
      .eq("status", "영업/정상")
      .eq("needs_review", false)
      .order("open_date", { ascending: false, nullsFirst: false })
      .limit(limit * 3);
    if (enzymeOnly) q = q.eq("is_enzyme", true);
    if (sesinOnly) q = q.eq("is_sesin_shop", true);
    // thumbnail 없고 + 아직 시도 안 한 매장만(매칭 실패 매장 재검색 방지).
    if (!force) q = q.is("thumbnail_url", null).is("photo_checked_at", null);
    const { data, error } = await q;
    if (error) throw new Error(`대상 조회 실패: ${error.message}`);
    saunas = data ?? [];
  }

  const summary = {
    targeted: 0,
    matched: 0,
    noMatch: 0,
    photosStored: 0,
    skipped: 0,
    failed: 0,
    stoppedByBudget: false,
  };

  let processed = 0;
  for (const s of saunas ?? []) {
    if (processed >= limit) break;
    // 하드캡: 검색·사진 예산 소진 시 즉시 중단(과금 방지 2차 안전장치).
    if (usedSearch >= searchBudget || usedPhoto >= photoBudget) {
      summary.stoppedByBudget = true;
      console.warn(`⚠ 호출 예산 소진(search ${usedSearch}/${searchBudget}, photo ${usedPhoto}/${photoBudget}) — 중단`);
      break;
    }

    // 재개: 이미 google 사진 있으면 스킵
    if (!force) {
      const { count } = await supabase
        .from("sauna_photos")
        .select("id", { count: "exact", head: true })
        .eq("sauna_id", s.id)
        .eq("source", "google");
      if ((count ?? 0) > 0) {
        summary.skipped++;
        continue;
      }
    }
    processed++;
    summary.targeted++;

    try {
      usedSearch++;
      const match = await searchPlace(s.name, s.address, key);
      if (!match || !match.photos.length) {
        summary.noMatch++;
        if (dry) console.log(`· ${s.name} — 매칭/사진 없음`);
        else await markChecked(s.id); // 재검색 방지
        await sleep(200);
        continue;
      }
      summary.matched++;

      if (dry) {
        console.log(`· ${s.name} → ${match.displayName} | 사진 ${Math.min(match.photos.length, maxPhotos)}장`);
        await sleep(200);
        continue;
      }

      // 사진 예산 내에서만 가져온다.
      const room = Math.max(0, photoBudget - usedPhoto);
      const refs = match.photos.slice(0, Math.min(maxPhotos, room));
      const stored = [];
      for (let i = 0; i < refs.length; i++) {
        usedPhoto++;
        const sp = await downloadToStorage(supabase, s.id, `g-${i}`, {
          sourceUrl: refs[i].name, // 키 미포함 리소스 이름(서버 전용)
          fetchUrl: photoMediaUrl(refs[i].name, key, 800),
        });
        if (sp) stored.push(sp);
      }
      if (stored.length) {
        await saveCrawledPhotos(supabase, s.id, stored, "google");
        await setRepresentativeThumb(supabase, s.id, stored[0].url, "google");
        await markChecked(s.id);
        summary.photosStored += stored.length;
        console.log(`· ${s.name} 사진 ${stored.length}장 완료`);
      } else {
        summary.failed++;
      }
    } catch (e) {
      summary.failed++;
      console.warn(`  실패 [${s.name}]: ${String(e)}`);
    }
    await sleep(300); // 레이트리밋 여유
  }

  console.log(`\n=== Google 사진 ${dry ? "매칭(dry)" : "적재"} 완료 ===`);
  console.log(`API 호출: SearchText ${usedSearch} / 예산 ${searchBudget}, PhotoMedia ${usedPhoto} / 예산 ${photoBudget}`);
  console.table(summary);
}

main().catch((e) => {
  console.error("crawl:google 실패:", e);
  process.exit(1);
});

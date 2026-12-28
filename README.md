<div align="center">
  <img src="portfolio/logo.svg" alt="사우나우 로고" width="88" />
  <h1>사우나우</h1>
  <p>후기 없는 동네 목욕탕까지 찾아주는 전국 사우나 지도</p>
  <p>
    <a href="https://saunau.vercel.app">열어 보기</a> ·
    <a href="https://hynu.app/lab/saunau">만든 과정</a>
  </p>
</div>

| 홈 | 지도 | 상세 | 읽을거리 |
| :-: | :-: | :-: | :-: |
| <img src="portfolio/screens/01-home.png" width="190" /> | <img src="portfolio/screens/02-map.png" width="190" /> | <img src="portfolio/screens/03-detail.png" width="190" /> | <img src="portfolio/screens/04-feed.png" width="190" /> |

지도 앱에서는 사우나실이 몇 도인지, 세신이 되는지, 노천탕이 있는지 알기 어렵습니다. 목욕장업 인허가 데이터로 전국 6천여 곳을 먼저 깔고, 그 위에 온도와 시설, 요금, 후기를 모아 한 화면에서 보여 줍니다.

## 할 수 있는 것

- 지도에서 내 주변 매장을 찾고, 화면을 옮겨 그 지역에서 다시 검색합니다.
- 목욕탕, 찜질방, 온천, 세신샵, 효소찜질로 나눠 보고 온도와 24시 여부로 좁힙니다.
- 매장마다 온도, 영업시간, 요금표, 사진, 블로그 후기를 모아 봅니다.
- 가고 싶은 곳은 찜해 두고, 다녀온 곳은 메모로 남깁니다.

## 구조

```mermaid
flowchart LR
  subgraph 수집[수집 배치]
    SYNC[인허가·온천 동기화]
    AGENT[사실 추출 에이전트]
    VERIFY[인용 대조·규칙 병합]
  end
  subgraph SB[Supabase]
    DB[(Postgres · PostGIS)]
    RPC[주변 검색 RPC]
  end
  subgraph WEB[Next.js]
    PAGE[홈 · 목록 · 상세]
    MAP[지도]
  end
  GOV[공공데이터] --> SYNC --> DB
  PUB[공개 페이지·블로그] --> AGENT --> VERIFY --> DB
  DB --> PAGE
  DB --- RPC
  MAP -->|좌표·반경| RPC
```

공공데이터 동기화는 Vercel Cron이 매일 03시에 실행합니다. 에이전트 수집은 앱과 떨어진 배치이고, 사람이 필요할 때 돌립니다.

## 눈여겨볼 곳

- LLM이 뽑은 온도와 요금은 원문 인용이 실제로 있는지, 인용 속 숫자와 같은지 코드로 확인한 뒤에만 후보가 됩니다. [`verify.ts`](lib/ingest/agent/verify.ts)
- 어떤 값을 반영할지는 LLM이 아니라 출처와 날짜 규칙으로 정하고, 사람이 직접 넣은 값은 덮지 않습니다. [`merge.ts`](lib/ingest/agent/merge.ts)
- "가까운 순" 계산은 PostGIS 함수에서 끝내고, 앱은 좌표와 반경만 넘깁니다. [`migrations`](supabase/migrations)
- 폐업한 매장은 지우지 않고 상태만 바꿔서, 찜과 메모가 함께 사라지지 않습니다. [`runSync.ts`](lib/ingest/runSync.ts)
- 목욕탕, 찜질방, 온천처럼 자주 나오는 말은 전용 SVG로 그려 어느 화면에서나 같은 그림으로 보입니다. [`illustrations`](components/illustrations/index.tsx)

## 스택

Next.js 16, React 19, TypeScript, Tailwind CSS v4<br />
Supabase (Postgres, PostGIS, Auth, Storage), Vercel<br />
네이버 지도, 공공데이터포털, 카카오 로컬, Claude Code CLI

## 실행

```bash
pnpm install
cp .env.example .env.local   # 값 채우기
pnpm dev                     # http://localhost:3000
```

홈과 지도는 빌드할 때 DB를 읽어 미리 그립니다. Supabase 환경변수가 없으면 빌드가 되지 않습니다. DB 스키마는 `supabase/migrations/`를 순서대로 적용합니다.

<details>
<summary>데이터 스크립트</summary>

```bash
pnpm load:initial                 # 공공데이터 첫 적재
pnpm crawl:agent -- --ids <uuid> --dry   # 사실 추출 결과만 미리 보기
pnpm describe                     # 매장 소개문 생성
pnpm import:articles              # 읽을거리 적재
pnpm merge:dupes                  # 중복 매장 병합
pnpm audit:storage                # Storage와 DB가 맞는지 점검
pnpm flag images_enabled off      # 재배포 없이 사진 노출 끄기
```

</details>

-- 0033: 브라우저 에이전트 수집 — 근거 붙은 사실 후보 + 수집 회차 + 필드별 출처
-- 설계: docs/superpowers/specs/2026-12-18-browser-agent-crawl-design.md
--
-- 원칙: 크롤/LLM 은 saunas 를 직접 고치지 않는다. 값은 근거(URL+원문 인용)와 함께
-- sauna_fact_candidates 에 쌓이고, 병합 규칙 또는 관리자 승인으로만 saunas 에 반영된다.

-- 1) 수집 회차 — 어느 실행에서 나온 후보인지, 실행 통계
create table if not exists public.crawl_runs (
  id          uuid primary key default gen_random_uuid(),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  mode        text not null,                 -- 'dry' | 'apply'
  model       text,                          -- 추출 모델
  note        text,
  stats       jsonb not null default '{}'::jsonb
);

-- 2) 사실 후보
create table if not exists public.sauna_fact_candidates (
  id           uuid primary key default gen_random_uuid(),
  sauna_id     uuid not null references public.saunas(id) on delete cascade,
  run_id       uuid references public.crawl_runs(id) on delete set null,
  field        text not null,                -- 허용 필드(코드 화이트리스트): sauna_room_temp_m 등
  value        jsonb not null,
  source_kind  text not null check (source_kind in ('official','naver','kakao','blog','image_ocr')),
  source_url   text not null,
  evidence     jsonb not null,               -- {kind:'text',quote} | {kind:'image',image_ref,region}
  observed_at  date,                         -- 출처 작성/갱신 시점(블로그 작성일 등)
  confidence   text not null check (confidence in ('high','medium','low')),
  status       text not null default 'pending'
               check (status in ('pending','accepted','rejected','superseded')),
  decided_by   text,                         -- 'rule' | 관리자 이메일
  decided_at   timestamptz,
  created_at   timestamptz not null default now()
);

create index if not exists sauna_fact_candidates_sauna_idx
  on public.sauna_fact_candidates (sauna_id, field);
create index if not exists sauna_fact_candidates_pending_idx
  on public.sauna_fact_candidates (created_at desc) where status = 'pending';

-- 운영 데이터 — RLS 켜고 정책 없음(= service_role 만 접근). 관리자 화면은 서버 라우트 경유.
alter table public.crawl_runs            enable row level security;
alter table public.sauna_fact_candidates enable row level security;

-- 3) 필드별 출처 — 덮어쓰기 금지 판단용. {"sauna_room_temp_m": {"source":"blog","candidate_id":"...","at":"..."}}
--    editor/owner 가 넣은 값은 크롤이 덮지 않는다(사진 SOURCE_PRIORITY 와 같은 원리).
alter table public.saunas
  add column if not exists field_sources jsonb not null default '{}'::jsonb;

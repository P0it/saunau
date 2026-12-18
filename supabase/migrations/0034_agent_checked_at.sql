-- 0034: 크롤 에이전트 정기 동기화 — 시설별 마지막 수집 시각
-- `pnpm crawl:agent -- --due` 가 null(새 시설) → 오래된 순으로 골라 다시 수집한다.
alter table public.saunas
  add column if not exists agent_checked_at timestamptz;

create index if not exists saunas_agent_checked_at_idx
  on public.saunas (agent_checked_at asc nulls first)
  where closed_date is null;

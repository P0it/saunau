-- 0035: 사진 에이전트 — 블로그·방문자 사진 출처와 사진 종류 태그
--  (a) source 'naver_blog': 블로그 후기·네이버 방문자 사진(권리자=올린 사람). source_url 에 원문 링크.
--  (b) tag: Claude 가 본 사진 종류. 갤러리 우하단 배지(외관·탕 내부·사우나실·찜질방·휴게 공간).
alter table public.sauna_photos
  drop constraint if exists sauna_photos_source_check;
alter table public.sauna_photos
  add constraint sauna_photos_source_check
  check (source in ('naver_crawl','naver_blog','website','owner','editor','google','licensed','user'));

alter table public.sauna_photos
  add column if not exists tag text
    check (tag in ('exterior','bath','sauna','jjimjil','lounge'));

comment on column public.sauna_photos.tag is
  '사진 종류(사진 에이전트 판정). exterior=외관 bath=탕 sauna=사우나실 jjimjil=찜질방 lounge=휴게 공간';

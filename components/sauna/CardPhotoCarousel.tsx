"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { getSaunaPhotoUrls } from "@/lib/data/queries";
import { SaunaImage } from "./SaunaImage";

/* ── 카드 사진 배치 로더 ──
 * 목록엔 카드가 수백 장이라 카드마다 쿼리를 쏘지 않는다. 화면 근처에 온 카드의 id 를
 * 잠깐 모았다가 한 번의 쿼리로 가져오고, 결과는 모듈 캐시에 남겨 재방문 때 재사용한다. */
const cache = new Map<string, string[]>();
const waiters = new Map<string, ((urls: string[]) => void)[]>();
let queue = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
const BATCH = 40;

function flush() {
  timer = null;
  const ids = [...queue];
  queue = new Set();
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    getSaunaPhotoUrls(chunk)
      .catch(() => ({}) as Record<string, string[]>)
      .then((res) => {
        for (const id of chunk) {
          const urls = res[id] ?? [];
          cache.set(id, urls);
          waiters.get(id)?.forEach((fn) => fn(urls));
          waiters.delete(id);
        }
      });
  }
}

function loadPhotos(id: string, cb: (urls: string[]) => void) {
  const hit = cache.get(id);
  if (hit) return cb(hit);
  waiters.set(id, [...(waiters.get(id) ?? []), cb]);
  queue.add(id);
  timer ??= setTimeout(flush, 80);
}

/**
 * 목록 카드 사진 — 썸네일 한 장으로 시작해, 카드가 화면에 가까워지면 갤러리 사진을 받아
 * 가로 스와이프(스냅)로 넘겨볼 수 있게 한다. 상세에 들어가지 않고도 분위기를 훑는 용도.
 * 데스크톱(hover 가능 포인터)에선 좌우 화살표를 띄운다. 부모는 relative + 고정 높이.
 */
export function CardPhotoCarousel({
  saunaId,
  thumbnail,
  alt,
  sizes,
  grayscale = false,
  disabled = false,
}: {
  saunaId: string;
  thumbnail: string | null;
  alt: string;
  sizes: string;
  grayscale?: boolean;
  /** 폐업 카드 등 — 썸네일만 보여준다. */
  disabled?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [photos, setPhotos] = useState<string[]>(
    () => cache.get(saunaId) ?? [],
  );
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    if (disabled || !thumbnail || cache.has(saunaId)) return;
    const el = rootRef.current;
    if (!el) return;
    let alive = true;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        loadPhotos(saunaId, (urls) => alive && setPhotos(urls));
      },
      { rootMargin: "400px 0px" },
    );
    io.observe(el);
    return () => {
      alive = false;
      io.disconnect();
    };
  }, [saunaId, thumbnail, disabled]);

  // 썸네일을 첫 장으로 두고, 갤러리에서 같은 URL 은 뺀다.
  const urls = thumbnail
    ? [thumbnail, ...photos.filter((u) => u !== thumbnail)]
    : [];

  if (disabled || urls.length <= 1) {
    return (
      <div ref={rootRef} className="relative h-full w-full">
        <SaunaImage
          src={thumbnail}
          alt={alt}
          sizes={sizes}
          grayscale={grayscale}
        />
      </div>
    );
  }

  const total = urls.length;
  const go = (e: React.MouseEvent, dir: 1 | -1) => {
    // 카드 전체가 상세 링크라, 화살표 클릭이 이동으로 새지 않게 막는다.
    e.preventDefault();
    e.stopPropagation();
    const track = trackRef.current;
    if (!track) return;
    const next = Math.min(total - 1, Math.max(0, idx + dir));
    track.scrollTo({ left: next * track.clientWidth, behavior: "smooth" });
  };

  return (
    <div ref={rootRef} className="group relative h-full w-full">
      <div
        ref={trackRef}
        onScroll={(e) => {
          const t = e.currentTarget;
          setIdx(Math.round(t.scrollLeft / t.clientWidth));
        }}
        className="no-scrollbar flex h-full w-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain"
      >
        {urls.map((u, i) => (
          <div key={u} className="relative h-full w-full flex-none snap-center">
            <SaunaImage
              src={u}
              alt={i === 0 ? alt : `${alt} ${i + 1}`}
              sizes={sizes}
              grayscale={grayscale}
            />
          </div>
        ))}
      </div>

      {/* 데스크톱 전용 화살표 — 터치 기기는 스와이프 */}
      {idx > 0 && (
        <button
          type="button"
          aria-label="이전 사진"
          onClick={(e) => go(e, -1)}
          className="absolute left-[8px] top-1/2 hidden h-[28px] w-[28px] -translate-y-1/2 items-center justify-center rounded-full bg-white/85 text-ink opacity-0 shadow-[0_1px_6px_rgba(0,0,0,0.15)] transition-opacity group-hover:opacity-100 [@media(hover:hover)]:flex"
        >
          <ChevronLeft size={16} />
        </button>
      )}
      {idx < total - 1 && (
        <button
          type="button"
          aria-label="다음 사진"
          onClick={(e) => go(e, 1)}
          className="absolute right-[8px] top-1/2 hidden h-[28px] w-[28px] -translate-y-1/2 items-center justify-center rounded-full bg-white/85 text-ink opacity-0 shadow-[0_1px_6px_rgba(0,0,0,0.15)] transition-opacity group-hover:opacity-100 [@media(hover:hover)]:flex"
        >
          <ChevronRight size={16} />
        </button>
      )}

      <div className="pointer-events-none absolute bottom-[10px] left-1/2 flex -translate-x-1/2 gap-[5px]">
        {urls.map((u, i) => (
          <span
            key={u}
            className={`h-[5px] rounded-full transition-all ${
              i === idx ? "w-[14px] bg-white" : "w-[5px] bg-white/60"
            }`}
          />
        ))}
      </div>
    </div>
  );
}

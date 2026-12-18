import type { PhotoTag } from "@/lib/data/types";

/** 사진 종류 라벨 — 사진 에이전트가 판정한 tag(sauna_photos.tag). */
const LABEL: Record<PhotoTag, string> = {
  exterior: "외관",
  bath: "탕 내부",
  sauna: "사우나실",
  jjimjil: "찜질방",
  lounge: "휴게 공간",
};

/** 갤러리 우하단의 옅은 배지. 사진을 가리지 않도록 작고 반투명하게. */
export function PhotoTagBadge({ tag }: { tag: PhotoTag }) {
  return (
    <span className="pointer-events-none absolute bottom-[12px] right-[12px] rounded-full bg-black/30 px-[8px] py-[4px] text-[10px] font-medium leading-none text-white/80 backdrop-blur-sm">
      {LABEL[tag]}
    </span>
  );
}

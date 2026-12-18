"use client";

import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

/**
 * 모바일 전용 바텀시트(네이버지도식). 끄는 동안엔 손가락을 그대로 따라가고,
 * 놓으면 3단(full / mid / peek) 중 **가장 가까운 단**에 정착한다.
 * - full: 위 TOP_GAP 만 남기고 거의 전체 / mid: restRatio 위치 / peek: 핸들 띠만(SHEET_HANDLE_PX)
 * - 정확한 지점에 멈출 필요가 없다 — 대충 그 근처면 그 단으로 붙는다.
 * - 핸들(또는 접힘 상태의 띠)을 톡 치면 단을 오르내린다(peek↔mid↔full).
 * - 상세 모드(withClose): 충분히 아래로 끌면 onClose 로 닫힘.
 * 데스크톱(lg+)에서는 호출 측에서 이 컴포넌트 대신 좌측 패널을 쓴다.
 *
 * 높이는 부모(지도 루트, 픽셀 높이 지정됨)의 100%(h-full)를 그대로 따른다.
 */
const TOP_GAP = 56; // full 단에서 위로 남겨두는 지도 영역(px)
const TAP_SLOP = 8; // 이만큼 못 움직였으면 드래그가 아니라 탭(= 단 이동)으로 본다
const NEAR_PEEK = 12; // peek 에서 이 안쪽이면 '접힘'으로 본다(전면 드래그 판)
// 던지듯 끈 경우(속도) 가장 가까운 단을 지나쳐 그 방향의 다음 단으로 보낸다.
const FLING_PX_PER_MS = 0.5;

/** 핸들 띠의 실제 높이(px). 다 내렸을 때 이만큼만 남기려면 peekPx 에 이 값을 준다. */
export const SHEET_HANDLE_PX = 30;

/** 바깥에서 시트를 움직이는 명령 창구(목록 → 상세 전환 등). */
export type BottomSheetHandle = {
  /** 시트 상단을 높이의 ratio 위치로 끌어올린다. 이미 그보다 위면 그대로 둔다. */
  raiseTo: (ratio: number) => void;
};

export function BottomSheet({
  children,
  peekPx = 150,
  restRatio = 0.58,
  startAt = "mid",
  withClose = false,
  onClose,
  onCoverChange,
  handleRef,
  zClassName = "z-[8]",
}: {
  children: ReactNode;
  peekPx?: number;
  /** mid 단의 위치(시트 상단이 화면 높이의 몇 %). 클수록 지도가 더 넓게 남는다. */
  restRatio?: number;
  /** 진입 시 정착할 단. 지도가 주인공인 화면은 "peek"(핸들만). */
  startAt?: "mid" | "peek";
  withClose?: boolean;
  onClose?: () => void;
  /** 시트가 실제로 가리는 높이(px). 지도 중심 보정·플로팅 버튼 위치에 쓴다. 드래그가 끝났을 때만 알린다. */
  onCoverChange?: (px: number) => void;
  /** 바깥에서 시트를 움직일 때 쓰는 핸들(raiseTo). */
  handleRef?: RefObject<BottomSheetHandle | null>;
  zClassName?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [h, setH] = useState(0);
  const [y, setY] = useState<number | null>(null); // translateY(px). null=진입 전(아래 숨김)
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{
    startPointer: number;
    startY: number;
    moved: boolean;
    lastPointer: number;
    lastAt: number;
    v: number; // 최근 이동 속도(px/ms, +면 아래로) — 던지듯 끈 경우 판정
  } | null>(null);
  // 접힘 판(오버레이)에서 드래그를 시작했는지 — 드래그 중 판이 사라지지 않게 붙잡아 둔다.
  const [overlayHeld, setOverlayHeld] = useState(false);

  // 3단(네이버지도식) — 놓으면 가장 가까운 단으로 붙는다.
  // 위 경계 TOP_GAP(거의 전체) ~ 아래 경계 peek(핸들만). 상세는 더 내리면 닫힘.
  const peek = h ? Math.max(TOP_GAP, h - peekPx) : 0; // 다 접힌 단
  const mid = h ? Math.max(TOP_GAP, Math.min(Math.round(h * restRatio), peek)) : 0;
  // 위→아래 순. mid 가 양 끝과 붙어버리는 낮은 화면에서는 중복을 걷어낸다.
  const snaps = h
    ? [TOP_GAP, mid, peek].filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a - b)
    : [];
  const dragMax = withClose ? h : peek; // 상세는 화면 밖까지 끌어 닫을 수 있음
  const closeAt = h ? h - Math.round(peekPx * 0.6) : 0; // 상세: 이보다 더 내리면 닫힘

  /** 놓은 위치·속도로 정착할 단을 고른다. 기본은 최근접, 던졌으면 그 방향 다음 단. */
  function snapFor(cur: number, v: number): number {
    if (!snaps.length) return cur;
    let i = 0;
    for (let k = 1; k < snaps.length; k++) {
      if (Math.abs(snaps[k] - cur) < Math.abs(snaps[i] - cur)) i = k;
    }
    if (v <= -FLING_PX_PER_MS && snaps[i] >= cur) i = Math.max(0, i - 1);
    if (v >= FLING_PX_PER_MS && snaps[i] <= cur) i = Math.min(snaps.length - 1, i + 1);
    return snaps[i];
  }

  // 시트 실제 높이 추적(부모 높이가 늦게 잡혀도 ResizeObserver 로 반영).
  // 높이가 처음 잡히는 순간 시작 위치로 슬라이드 진입(콜백 안에서 처리 → 진입 애니메이션).
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const nh = el.offsetHeight;
      setH(nh);
      // 진입 단 — peek 계산과 같은 식으로 접어야 낮은 화면에서도 어긋나지 않는다.
      const nPeek = Math.max(TOP_GAP, nh - peekPx);
      const start =
        startAt === "peek" ? nPeek : Math.max(TOP_GAP, Math.min(Math.round(nh * restRatio), nPeek));
      setY((prev) => (prev === null && nh ? start : prev));
    });
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 바깥 명령으로 위치 이동(목록→상세 전환처럼 시트를 올려야 할 때).
  // 이미 그보다 위로 올려 둔 상태면 내리지 않는다 — 사용자가 잡아둔 높이를 뺏지 않게.
  useImperativeHandle(handleRef, () => ({
    raiseTo(ratio: number) {
      if (!h) return;
      // 요청 높이보다 낮지 않은(= 더 많이 보이는) 가장 가까운 단으로 — 중간에 어정쩡하게 서지 않게.
      const target = Math.round(h * ratio);
      const snap = [...snaps].reverse().find((s) => s <= target) ?? snaps[0] ?? TOP_GAP;
      setY((prev) => (prev === null ? snap : Math.min(prev, snap)));
    },
  }));

  // 가리는 높이를 부모에 알린다 — 드래그 중엔 매 프레임 리렌더가 되므로 정착했을 때만.
  useEffect(() => {
    if (dragging || y === null || !h) return;
    onCoverChange?.(Math.max(0, h - y));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [h, y, dragging]);

  // 접힘 = 가장 내려간 단 근처. 이땐 보이는 띠에 핸들밖에 없으므로
  // 띠 전체를 드래그·탭 영역으로 쓴다(좁은 핸들을 정확히 겨냥하지 않아도 되게).
  const collapsed = y !== null && !!h && y >= peek - NEAR_PEEK;

  /** 탭 — 현재 단에서 한 칸 위로. 맨 위(full)에서는 다시 접힌 단으로 돌아간다. */
  function stepFromTap(cur: number): number {
    if (!snaps.length) return cur;
    const above = [...snaps].reverse().find((s) => s < cur - NEAR_PEEK);
    return above ?? snaps[snaps.length - 1];
  }

  function onPointerDown(e: React.PointerEvent) {
    setDragging(true);
    drag.current = {
      startPointer: e.clientY,
      startY: y ?? 0,
      moved: false,
      lastPointer: e.clientY,
      lastAt: e.timeStamp,
      v: 0,
    };
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d) return;
    const dy = e.clientY - d.startPointer;
    if (Math.abs(dy) > TAP_SLOP) d.moved = true;
    const dt = e.timeStamp - d.lastAt;
    if (dt > 0) d.v = (e.clientY - d.lastPointer) / dt;
    d.lastPointer = e.clientY;
    d.lastAt = e.timeStamp;
    // 끄는 동안엔 손가락 그대로 따라간다. 위 TOP_GAP ~ 아래 dragMax.
    setY(Math.max(TOP_GAP, Math.min(d.startY + dy, dragMax)));
  }
  function onPointerUp() {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setDragging(false);
    // 거의 안 움직였으면 탭 — 한 단 위로(맨 위면 접힘으로).
    // 다 내리면 핸들만 남으므로 '다시 여는 법'이 이 탭 하나로 분명해진다.
    if (!d.moved) {
      setY(stepFromTap(d.startY));
      return;
    }
    const cur = y ?? 0;
    if (withClose && cur > closeAt) {
      onClose?.();
      return;
    }
    // 놓은 자리에서 가장 가까운 단으로 — 정확히 멈출 필요 없이 근처면 붙는다.
    setY(snapFor(cur, d.v));
  }

  return (
    <div
      ref={ref}
      className={`absolute inset-x-0 bottom-0 ${zClassName} flex h-full flex-col rounded-t-[18px] bg-card shadow-[0_-6px_24px_rgba(0,0,0,0.16)] ${
        dragging ? "" : "transition-transform duration-300"
      }`}
      style={{ transform: y === null ? "translateY(100%)" : `translateY(${y}px)` }}
    >
      {/* 그랩 핸들 — 바(5px)는 그대로 두고 터치 타깃만 넉넉히 확장.
          레이아웃 패딩(9+5+16=30px = SHEET_HANDLE_PX) + 투명 오버레이(위 20px·아래 14px)로
          ≈64px 히트 영역. 위쪽은 시트 밖(지도)이라 뭐와도 겹치지 않고,
          아래 14px 는 콘텐츠 상단 패딩 위라 버튼·입력의 본체와 겹치지 않는다. */}
      <div
        className="relative flex-none cursor-grab touch-none select-none pb-[16px] pt-[9px] active:cursor-grabbing"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className="mx-auto h-[5px] w-[44px] rounded-full bg-[#D8D5D1]" />
        <div className="absolute inset-x-0 -bottom-[14px] -top-[20px]" />
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>

      {/* 접힘 상태 — 보이는 건 핸들 띠뿐이므로 시트 전체를 드래그·탭 판으로 덮는다.
          좁은 핸들을 겨냥하지 않아도 아무 데나 끌거나 톡 치면 다시 펴진다. */}
      {(collapsed || overlayHeld) && (
        <div
          role="button"
          tabIndex={0}
          aria-label="목록 펼치기"
          className="absolute inset-0 cursor-grab touch-none select-none"
          onPointerDown={(e) => {
            // 끌어올리는 도중 collapsed 가 풀려 이 판이 사라지면 포인터 캡처까지 끊긴다 —
            // 자기 드래그가 끝날 때까지는 남아 있도록 표시해 둔다.
            setOverlayHeld(true);
            onPointerDown(e);
          }}
          onPointerMove={onPointerMove}
          onPointerUp={() => {
            setOverlayHeld(false);
            onPointerUp();
          }}
          onPointerCancel={() => {
            setOverlayHeld(false);
            onPointerUp();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setY(mid);
            }
          }}
        />
      )}
    </div>
  );
}

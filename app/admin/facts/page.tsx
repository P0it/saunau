import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getAdminUser } from "@/lib/admin";
import { FactInbox } from "@/components/admin/FactInbox";

export const dynamic = "force-dynamic"; // 세션·검수 현황 — 캐시 금지

export const metadata: Metadata = {
  title: "사실 검수함",
  robots: { index: false, follow: false },
};

/**
 * 운영자 사실 검수함 — 크롤 에이전트(pnpm crawl:agent)가 근거와 함께 모은 값 중
 * 규칙으로 자동 반영되지 않은 것(블로그 1건뿐, 영업시간·요금, 기존 값과 충돌 등)을 승인·반려한다.
 * 권한은 ADMIN_EMAILS 로 서버에서 강제하고, 관리자가 아니면 404.
 */
export default async function AdminFactsPage() {
  const user = await getAdminUser();
  if (!user) notFound();

  return (
    <div className="flex flex-col gap-[16px] px-[20px] pb-[32px] pt-[24px]">
      <div>
        <h1 className="text-[22px] font-bold tracking-[-0.02em] text-ink">사실 검수함</h1>
        <p className="mt-[6px] text-[13px] leading-[1.6] text-muted">
          수집 에이전트가 찾았지만 자동 반영 기준(업주 정보, 또는 블로그 2건 이상 일치)을 못
          넘은 값입니다. 근거 문장과 원문을 확인하고 승인하면 시설 정보에 바로 반영됩니다.
        </p>
      </div>
      <FactInbox />
    </div>
  );
}

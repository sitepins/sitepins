"use client";

import OrgSwitcher from "@/components/org-switcher";
import { useOrgId } from "@/hooks/use-org-id";
import { useSafeLocale } from "@/hooks/use-safe-locale";
import { getOrgDashboardMenu } from "@/lib/menu";
import {
  SidebarLayout,
  SidebarMenu,
  SidebarUserMenu,
} from "@/partials/sidebar-layout";
import { TOrg } from "@/redux/features/orgs/type";
import { GlobalSearch } from "./global-search";

export default function OrgSidebar({ orgs }: { orgs: TOrg[] }) {
  const locale = useSafeLocale();
  const { effectiveOrgId } = useOrgId(orgs);

  const menuItems = getOrgDashboardMenu(locale).map((item) => ({
    ...item,
    href: item.href({ orgId: effectiveOrgId || "" }),
  }));

  return (
    <SidebarLayout
      header={<OrgSwitcher orgs={orgs} />}
      headerClassName="py-3.5"
      navClassName="overflow-hidden flex flex-col"
      footer={<SidebarUserMenu orgs={orgs} />}
      footerClassName="bg-light p-4"
      className="h-svh overflow-hidden"
    >
      <div className="mt-4 px-4 xl:mt-0">
        <GlobalSearch />
      </div>
      <div className="flex flex-1 flex-col overflow-y-auto px-4 pt-4">
        <SidebarMenu
          items={menuItems}
          listClassName="flex-1 space-y-1"
          iconClassName="size-5 stroke-[1.5]"
          labelClassName="text-text-strong flex-1"
        />
      </div>
    </SidebarLayout>
  );
}

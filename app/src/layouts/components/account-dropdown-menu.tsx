"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { usePwaInstall } from "@/hooks/use-pwa-install";
import SidebarStatusItem from "@/layouts/components/sidebar-status-item";
import { signOutToLogin } from "@/lib/auth/auth-client";
import { IS_DEMO } from "@/lib/constant";
import { getFooterAccountMenu } from "@/lib/menu";
import { Download, LogOut } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import { useState, type ReactElement } from "react";

type TAccountDropdownMenuProps = {
  children: ReactElement;
  align?: "start" | "center" | "end";
  user?: {
    full_name?: string | null;
    email?: string | null;
  };
};

export default function AccountDropdownMenu({
  children,
  align = "start",
  user,
}: TAccountDropdownMenuProps) {
  const locale = useLocale();
  const { isInstallable, promptInstall } = usePwaInstall();

  const [isOpen, setIsOpen] = useState(false);
  const [showLogoutAlert, setShowLogoutAlert] = useState(false);

  const tCommon = useTranslations("common");
  const footerAccountMenu = getFooterAccountMenu(locale);

  const handleSignout = async () => {
    if (IS_DEMO) {
      toast.error(tCommon("logout.demo_disabled"));
      return;
    }
    await signOutToLogin();
  };

  return (
    <>
      <DropdownMenu open={isOpen} onOpenChange={setIsOpen}>
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        <DropdownMenuContent
          align={align}
          sideOffset={10}
          collisionPadding={10}
          className="bg-background w-62 px-1"
        >
          <div className="flex flex-col gap-1">
            {user && (
              <>
                <div className="px-3 py-1.5">
                  <p className="text-text-strong truncate text-sm font-medium">
                    {user.full_name || tCommon("labels.user")}
                  </p>
                  {user.email && (
                    <p className="text-muted-foreground truncate text-xs">
                      {user.email}
                    </p>
                  )}
                </div>
                <DropdownMenuSeparator className="my-0.5" />
              </>
            )}
            {footerAccountMenu.map((item) => {
              const href = item.href as string;
              const isExternal = href.startsWith("http");
              return (
                <DropdownMenuItem
                  key={item.name}
                  asChild
                  className="cursor-pointer"
                >
                  <Link
                    href={href}
                    target={isExternal ? "_blank" : "_self"}
                    rel={isExternal ? "noopener nofollow" : ""}
                    className="flex w-full items-center px-3 py-1.5"
                    onClick={() => setIsOpen(false)}
                  >
                    <item.icon className="size-4" />
                    <span className="text-sm font-medium">{item.name}</span>
                  </Link>
                </DropdownMenuItem>
              );
            })}
            {isInstallable && (
              <DropdownMenuItem
                className="cursor-pointer px-3 py-1.5"
                onClick={async () => {
                  setIsOpen(false);
                  await promptInstall();
                }}
              >
                <Download className="size-4" />
                <span className="text-sm font-medium">
                  {tCommon("pwa.install_app")}
                </span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              variant="destructive"
              className="cursor-pointer px-3 py-1.5"
              onClick={() => {
                setIsOpen(false);
                setShowLogoutAlert(true);
              }}
            >
              <LogOut className="size-4" />
              <span className="text-sm">{tCommon("logout.label")}</span>
            </DropdownMenuItem>

            <SidebarStatusItem onClick={() => setIsOpen(false)} />
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={showLogoutAlert} onOpenChange={setShowLogoutAlert}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tCommon("logout.confirm_title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {tCommon("logout.confirm_description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("actions.cancel")}</AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button variant={"destructive"} onMouseDown={handleSignout}>
                {tCommon("logout.label")}
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

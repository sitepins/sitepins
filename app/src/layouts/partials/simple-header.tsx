"use client";

import AccountDropdownMenu from "@/components/account-dropdown-menu";
import Avatar from "@/components/avatar";
import Logo from "@/components/logo";
import { Button } from "@/components/ui/button";
import { useHydrated } from "@/hooks/use-hydrated";
import LanguageSwitcher from "@/layouts/components/language-switcher";
import { authClient } from "@/lib/auth/auth-client";
import { ChevronDown } from "lucide-react";
import { useTranslations } from "next-intl";
import Link from "next/link";

type TSession = ReturnType<typeof authClient.useSession>["data"];

export default function SimpleHeader({ auth }: { auth?: TSession }) {
  const tCommon = useTranslations("common");
  const tAuth = useTranslations("auth.login");
  const hasMounted = useHydrated();

  return (
    <header className="py-3">
      <div className="container px-4">
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex shrink-0 items-center">
            <Logo />
          </div>

          <div className="flex items-center gap-1.5 sm:gap-3">
            <LanguageSwitcher compact />

            {hasMounted &&
              (auth?.user ? (
                <AccountDropdownMenu align="end" user={auth.user}>
                  <Button
                    type="button"
                    variant="ghost"
                    className="flex h-auto items-center gap-2 rounded-full px-1 py-1 sm:gap-2.5 sm:pe-2.5"
                    aria-label={auth.user.full_name || tCommon("labels.user")}
                  >
                    <Avatar
                      email={auth.user.email || ""}
                      alt={auth.user.full_name || tCommon("labels.name")}
                      src={auth.user.image || ""}
                      width={32}
                      height={32}
                      className="size-8 rounded-full object-cover"
                    />
                    <span className="hidden text-sm font-medium sm:inline-block">
                      {auth.user.full_name}
                    </span>
                    <ChevronDown className="text-muted-foreground hidden size-4 sm:inline-block" />
                  </Button>
                </AccountDropdownMenu>
              ) : (
                <Link href="/login" className="flex items-center">
                  <Button
                    size="sm"
                    className="h-8 px-3 text-xs sm:h-9 sm:px-4 sm:text-sm"
                  >
                    {tAuth("submit")}
                  </Button>
                </Link>
              ))}
          </div>
        </div>
      </div>
    </header>
  );
}

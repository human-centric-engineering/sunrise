'use client';

/**
 * The admin sidebar's phone layout (Sunrise Issue #1390).
 *
 * Below the `md` breakpoint the sidebar is an off-canvas menu. It is opened by
 * a button in `<AdminHeader>` and drawn by `<AdminSidebar>`, which the admin
 * layout renders as siblings, so the open state lives here and both read it.
 *
 * Without a provider, as when either component renders on its own in a test,
 * the menu reads as closed and opening it does nothing.
 */

import { createContext, useContext, useMemo, useState } from 'react';
import { Menu } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

/** The id of the sidebar element, which the menu button controls. */
export const ADMIN_SIDEBAR_ID = 'admin-sidebar';

interface AdminMobileNavValue {
  open: boolean;
  setOpen: (open: boolean) => void;
}

const CLOSED: AdminMobileNavValue = { open: false, setOpen: () => {} };

const AdminMobileNavContext = createContext<AdminMobileNavValue>(CLOSED);

export function AdminMobileNavProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const value = useMemo(() => ({ open, setOpen }), [open]);
  return <AdminMobileNavContext.Provider value={value}>{children}</AdminMobileNavContext.Provider>;
}

export function useAdminMobileNav(): AdminMobileNavValue {
  return useContext(AdminMobileNavContext);
}

/** The header's menu button, shown below the `md` breakpoint only. */
export function AdminMobileNavButton() {
  const t = useTranslations('admin.shell');
  const { open, setOpen } = useAdminMobileNav();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="-ml-2 h-9 w-9 shrink-0 md:hidden"
      onClick={() => setOpen(true)}
      aria-label={t('openNavigation')}
      aria-expanded={open}
      aria-controls={ADMIN_SIDEBAR_ID}
    >
      <Menu className="h-5 w-5" />
    </Button>
  );
}

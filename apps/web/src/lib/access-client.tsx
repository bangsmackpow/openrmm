import { createContext, useContext, type ReactNode } from "react";
import { isAdminRole, type AppPermissions, type OperationalPermission } from "#/lib/access";

export interface AppAccessValue {
  role: string | null;
  canAdmin: boolean;
  readOnly: boolean;
  permissions: AppPermissions;
}

const EMPTY_ACCESS: AppAccessValue = {
  role: null,
  canAdmin: false,
  readOnly: true,
  permissions: {
    scripts: false,
    terminal: false,
    remoteAccess: false,
    fileTransfer: false,
    software: false,
    patches: false,
    vulnerabilities: false,
    devices: false,
  },
};

const AppAccessContext = createContext<AppAccessValue>(EMPTY_ACCESS);

export function AppAccessProvider({
  role,
  permissions,
  children,
}: {
  role: string | null;
  permissions: AppPermissions;
  children: ReactNode;
}) {
  return (
    <AppAccessContext.Provider
      value={{
        role,
        canAdmin: isAdminRole(role),
        readOnly: !Object.values(permissions).some(Boolean),
        permissions,
      }}
    >
      {children}
    </AppAccessContext.Provider>
  );
}

export function useAppAccess(): AppAccessValue {
  return useContext(AppAccessContext);
}

export function canAccess(access: AppAccessValue, permission: OperationalPermission): boolean {
  return Boolean(access.permissions[permission]);
}

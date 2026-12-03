import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { command, hasToken, query, setToken } from "./api";

type Ctx = { adminId: string | null; loading: boolean; denied: boolean; signIn(token: string): Promise<void>; signOut(): Promise<void> };
const Session = createContext<Ctx | null>(null);

/** 后台只接受管理员账号（由接口配置 ADMINS 决定）；其他身份登录后提示无权限 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [adminId, setAdminId] = useState<string | null>(null);
  const [loading, setLoading] = useState(hasToken());
  const [denied, setDenied] = useState(false);

  const refresh = useCallback(async () => {
    if (!hasToken()) return setLoading(false);
    try {
      const me = await query<{ kind: string; id: string }>("auth.me");
      if (me.kind === "admin") {
        setAdminId(me.id);
        setDenied(false);
      } else {
        setToken(null);
        setDenied(true);
      }
    } catch {
      setAdminId(null);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo<Ctx>(
    () => ({
      adminId,
      loading,
      denied,
      async signIn(token) {
        setToken(token);
        setLoading(true);
        await refresh();
      },
      async signOut() {
        await command("auth.logout").catch(() => undefined);
        setToken(null);
        setAdminId(null);
      },
    }),
    [adminId, loading, denied, refresh],
  );
  return <Session.Provider value={value}>{children}</Session.Provider>;
}

export function useSession() {
  const c = useContext(Session);
  if (!c) throw new Error("SessionProvider missing");
  return c;
}

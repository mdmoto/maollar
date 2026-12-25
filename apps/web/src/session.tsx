import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { command, hasToken, query, setToken } from "./api";

type Me = { kind: string; id: string; email?: string };
type Ctx = { me: Me | null; loading: boolean; signIn(token: string): Promise<void>; signOut(): Promise<void> };
const Session = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(hasToken());

  const refresh = useCallback(async () => {
    if (!hasToken()) {
      setMe(null);
      setLoading(false);
      return;
    }
    try {
      const m = await query<Me>("auth.me");
      // 买家端只接受买家账号；商家账号请用商家端
      if (m.kind !== "buyer") {
        setToken(null);
        setMe(null);
      } else setMe(m);
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo<Ctx>(
    () => ({
      me,
      loading,
      async signIn(token) {
        setToken(token);
        setLoading(true);
        await refresh();
      },
      async signOut() {
        await command("auth.logout").catch(() => undefined);
        setToken(null);
        setMe(null);
      },
    }),
    [me, loading, refresh],
  );
  return <Session.Provider value={value}>{children}</Session.Provider>;
}

export function useSession() {
  const c = useContext(Session);
  if (!c) throw new Error("SessionProvider missing");
  return c;
}

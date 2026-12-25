import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { command, hasToken, query, setToken } from "./api";

/** 还差通行密钥确认时：hasPasskey 决定是"用通行密钥确认"还是"先添加通行密钥" */
type PasskeyStep = { hasPasskey: boolean; email: string | null };
type Ctx = {
  adminId: string | null;
  loading: boolean;
  denied: boolean;
  /** 邮箱验证码登录后还要用通行密钥确认（docs/07 B48）；null 表示不需要或已确认 */
  passkeyStep: PasskeyStep | null;
  signIn(token: string): Promise<void>;
  signOut(): Promise<void>;
};
const Session = createContext<Ctx | null>(null);

/** 后台只接受管理员账号（由接口配置 ADMINS 决定）；其他身份登录后提示无权限 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [adminId, setAdminId] = useState<string | null>(null);
  const [loading, setLoading] = useState(hasToken());
  const [denied, setDenied] = useState(false);
  const [passkeyStep, setPasskeyStep] = useState<PasskeyStep | null>(null);

  const refresh = useCallback(async () => {
    if (!hasToken()) return setLoading(false);
    try {
      const me = await query<{ kind: string; id: string; email?: string; passkeyRequired?: boolean; hasPasskey?: boolean }>("auth.me");
      if (me.kind === "admin") {
        setAdminId(me.id);
        setDenied(false);
        setPasskeyStep(me.passkeyRequired ? { hasPasskey: Boolean(me.hasPasskey), email: me.email ?? null } : null);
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
      passkeyStep,
      async signIn(token) {
        setToken(token);
        setLoading(true);
        await refresh();
      },
      async signOut() {
        await command("auth.logout").catch(() => undefined);
        setToken(null);
        setAdminId(null);
        setPasskeyStep(null);
      },
    }),
    [adminId, loading, denied, passkeyStep, refresh],
  );
  return <Session.Provider value={value}>{children}</Session.Provider>;
}

export function useSession() {
  const c = useContext(Session);
  if (!c) throw new Error("SessionProvider missing");
  return c;
}

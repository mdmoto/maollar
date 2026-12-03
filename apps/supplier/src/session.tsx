import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { hasToken, query, setToken } from "./api";

export type Supplier = {
  supplierId: string;
  status: "invited" | "joined" | "submitted" | "approved" | "rejected";
  companyName: string | null;
  companyNameEn: string | null;
  province: string | null;
  city: string | null;
  categories: string[];
  documents: { docType: string; sha256: string }[];
  provenance: Record<string, string>;
  attestation: { contentHash: string; at: string } | null;
  rejection: { reasonCode: string; note?: string } | null;
  shipping: { market: string; rule: Record<string, unknown> }[];
};

type Session = {
  signedIn: boolean;
  loading: boolean;
  supplier: Supplier | null;
  notSupplier: boolean;
  refresh(): Promise<void>;
  signIn(token: string): Promise<void>;
  signOut(): void;
};

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [signedIn, setSignedIn] = useState(hasToken());
  const [loading, setLoading] = useState(hasToken());
  const [supplier, setSupplier] = useState<Supplier | null>(null);
  const [notSupplier, setNotSupplier] = useState(false);

  const refresh = useCallback(async () => {
    if (!hasToken()) return;
    setLoading(true);
    try {
      const me = await query<{ kind: string; id: string }>("auth.me");
      if (me.kind !== "supplier") {
        setNotSupplier(true);
        return;
      }
      setNotSupplier(false);
      setSupplier(await query<Supplier>("supplier.get", { supplierId: me.id }));
    } catch {
      if (!hasToken()) setSignedIn(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value: Session = {
    signedIn,
    loading,
    supplier,
    notSupplier,
    refresh,
    async signIn(t) {
      setToken(t);
      setSignedIn(true);
      await refresh();
    },
    signOut() {
      setToken(null);
      setSignedIn(false);
      setSupplier(null);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const s = useContext(Ctx);
  if (!s) throw new Error("SessionProvider missing");
  return s;
}

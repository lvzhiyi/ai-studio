import { useEffect, useState, type FormEvent, type ReactNode } from "react";

export const MANAGED = document.querySelector('meta[name="studio-managed"]')?.getAttribute("content") === "1";

export function SessionGate({ children }: { children: (user: string, logout: () => void) => ReactNode }) {
  const [user, setUser] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/session", { cache: "no-store" }).then(async (res) => {
      if (!res.ok) throw new Error();
      setUser((await res.json()).user);
    }).catch(() => setError("无法读取会话，请刷新后重试。")).finally(() => setLoading(false));
    const expire = () => setUser(null);
    window.addEventListener("studio-session-expired", expire);
    return () => window.removeEventListener("studio-session-expired", expire);
  }, []);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/session", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: fields.get("username"), password: fields.get("password") }) });
      if (res.status === 401) setError("账号或密码不正确。");
      else if (res.status === 429) setError("登录尝试过多，请稍后再试。");
      else if (!res.ok) throw new Error();
      else setUser((await res.json()).user);
    } catch { setError("登录服务暂不可用，请稍后再试。"); }
    finally { setBusy(false); }
  }

  async function logout() {
    try {
      const res = await fetch("/session/logout", { method: "POST" });
      if (!res.ok) throw new Error();
      setUser(null);
      window.location.hash = "/drama";
      setError("");
    } catch { setError("未能退出，请重试。"); }
  }

  if (loading) return <div className="pad">正在读取会话…</div>;
  if (user) return <>{error && <div role="alert" className="pad">{error}</div>}{children(user, () => void logout())}</>;
  return <main className="content"><form className="card stack studio-login" onSubmit={login}>
    <h1>登录 AI Studio</h1>
    <label>账号<input name="username" autoComplete="username" maxLength={32} required /></label>
    <label>密码<input name="password" type="password" autoComplete="current-password" maxLength={128} required /></label>
    <button className="btn primary" disabled={busy}>{busy ? "正在登录…" : "登录"}</button>
    {error && <div role="alert">{error}</div>}
  </form></main>;
}

export function sessionResponse(status: number) {
  if (MANAGED && status === 401) window.dispatchEvent(new Event("studio-session-expired"));
}

import { useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { config } from "../../config";
import { fetchWithAuth } from "../utils/authClient";

type AdminData = {
  users_count: number;
  resources_count: number;
  screenshots_count: number;
  screenshotStackLenght: number;
  methods: Array<{ method: string | null; count: number }>;
  data: Array<{
    user_id: number;
    user_created: string | null;
    resources_count: number;
  }>;
};

type PageState = "loading" | "ready" | "forbidden" | "error";

const numberFormat = new Intl.NumberFormat();

function StatCard({ label, value, icon, accent = "text-primary" }: {
  label: string;
  value: number;
  icon: string;
  accent?: string;
}) {
  return (
    <div className="card p-5 animate-slide-up">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm text-text-soft">{label}</p>
          <p className="mt-2 text-3xl font-semibold tracking-tight text-text">
            {numberFormat.format(value)}
          </p>
        </div>
        <div className={`flex h-10 w-10 items-center justify-center rounded-lg bg-surface ${accent}`}>
          <i className={`${icon} text-base`} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(date);
}

export default function AdminPage({ isLogin }: { isLogin: boolean }) {
  const [state, setState] = useState<PageState>("loading");
  const [adminData, setAdminData] = useState<AdminData | null>(null);

  const loadAdminData = async () => {
    setState("loading");
    const response = await fetchWithAuth(`${config.VITE_API_URL}/admin`);

    if (response.status === 401) {
      setState("forbidden");
      return;
    }
    if (response.status === 403) {
      setState("forbidden");
      return;
    }
    if (!response.ok) {
      setState("error");
      return;
    }

    try {
      setAdminData(await response.json() as AdminData);
      setState("ready");
    } catch {
      setState("error");
    }
  };

  useEffect(() => {
    if (isLogin) void loadAdminData();
  }, [isLogin]);

  if (!isLogin) return <Navigate to="/login" replace />;
  if (state === "forbidden") {
    return (
      <section className="mx-auto flex max-w-md flex-col items-center py-20 text-center animate-fade-in">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-danger/10 text-danger">
          <i className="fa-solid fa-lock" aria-hidden="true" />
        </div>
        <h1 className="mt-5 text-2xl font-semibold tracking-tight text-text">Admin access required</h1>
        <p className="mt-2 text-sm leading-6 text-text-soft">
          Your account is signed in, but it does not have permission to view this area.
        </p>
        <Link to="/dashboard" className="btn btn-ghost mt-6">Back to dashboard</Link>
      </section>
    );
  }

  if (state === "error") {
    return (
      <section className="mx-auto flex max-w-md flex-col items-center py-20 text-center animate-fade-in">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-warning/10 text-warning">
          <i className="fa-solid fa-triangle-exclamation" aria-hidden="true" />
        </div>
        <h1 className="mt-5 text-2xl font-semibold tracking-tight text-text">Couldn’t load admin data</h1>
        <p className="mt-2 text-sm text-text-soft">Try again in a moment.</p>
        <button type="button" onClick={() => void loadAdminData()} className="btn btn-primary mt-6">Try again</button>
      </section>
    );
  }

  const metrics = adminData ? [
    { label: "Users", value: adminData.users_count, icon: "fa-solid fa-users" },
    { label: "Saved resources", value: adminData.resources_count, icon: "fa-solid fa-bookmark" },
    { label: "Screenshots", value: adminData.screenshots_count, icon: "fa-regular fa-image", accent: "text-primary-soft" },
    { label: "Processing queue", value: adminData.screenshotStackLenght, icon: "fa-solid fa-list-check", accent: "text-warning" },
  ] : [];

  return (
    <section className="mx-auto max-w-6xl animate-fade-in">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.16em] text-primary-soft">
            <i className="fa-solid fa-shield-halved" aria-hidden="true" /> Admin
          </div>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-text">Workspace overview</h1>
          <p className="mt-1 text-sm text-text-soft">A quiet look at your LinkIng workspace.</p>
        </div>
        <Link to="/dashboard" className="btn btn-ghost self-start sm:self-auto">
          <i className="fa-solid fa-arrow-left" aria-hidden="true" /> Dashboard
        </Link>
      </div>

      {state === "loading" ? (
        <div className="mt-7 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map((item) => <div key={item} className="card h-30 animate-skeleton" />)}
        </div>
      ) : (
        <>
          <div className="mt-7 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {metrics.map((metric) => <StatCard key={metric.label} {...metric} />)}
          </div>

          <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
            <div className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-border px-5 py-4">
                <div>
                  <h2 className="text-sm font-semibold text-text">User activity</h2>
                  <p className="mt-0.5 text-xs text-text-soft">Resource counts by account</p>
                </div>
                <span className="chip">{adminData?.data.length ?? 0} accounts</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[460px] text-left text-sm">
                  <thead className="bg-surface/50 text-xs font-medium text-text-soft">
                    <tr>
                      <th className="px-5 py-3">User</th>
                      <th className="px-5 py-3">Joined</th>
                      <th className="px-5 py-3 text-right">Resources</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {adminData?.data.map((user) => (
                      <tr key={user.user_id} className="transition-colors hover:bg-surface/60">
                        <td className="px-5 py-3.5 font-medium text-text">User #{user.user_id}</td>
                        <td className="px-5 py-3.5 text-text-soft">{formatDate(user.user_created)}</td>
                        <td className="px-5 py-3.5 text-right font-medium text-text">{numberFormat.format(user.resources_count)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <aside className="card p-5">
              <div className="flex items-center gap-2">
                <i className="fa-regular fa-images text-primary" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-text">Screenshot methods</h2>
              </div>
              <p className="mt-1 text-xs text-text-soft">How stored previews were created.</p>
              <div className="mt-5 space-y-3">
                {adminData?.methods.length ? adminData.methods.map(({ method, count }) => (
                  <div key={method ?? "unknown"} className="flex items-center justify-between gap-3 text-sm">
                    <span className="chip max-w-[200px] truncate">{method ?? "Unknown"}</span>
                    <span className="font-semibold text-text">{numberFormat.format(count)}</span>
                  </div>
                )) : <p className="text-sm text-text-soft">No screenshots yet.</p>}
              </div>
            </aside>
          </div>
        </>
      )}
    </section>
  );
}

import { useEffect, useState } from "react";
import type { AdminLesson, AdminSubject, Device, Family } from "../../../packages/contracts/src/admin.ts";
import type { Report } from "../../../packages/contracts/src/usage.ts";
import { AdminError, type AdminApi } from "./admin-api.ts";

export type UsageProps = {
  api: AdminApi; families: Family[]; devices: Device[]; lessons: AdminLesson[]; subjects: AdminSubject[];
  reportError: (error: unknown) => void;
};

export function duration(ms: number) {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const s = total % 60;
  return [h && h + " godz.", m && m + " min", s && s + " s"].filter(Boolean).join(" ") || (ms ? "< 1 s" : "0 s");
}

function date(timestamp: string) {
  return new Date(timestamp).toLocaleString("pl-PL", { timeZone: "Europe/Warsaw" });
}

export function useUsage({ api, families, devices, lessons, subjects, reportError }: UsageProps,
  path: string, page = 1, visible = true) {
  const dashboard = path === "activity";
  const [familyId, family] = useState("");
  const [deviceId, device] = useState("");
  const [subjectId, subject] = useState("");
  const [period, periodChange] = useState(dashboard ? "7" : "all");
  const [retry, refresh] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: Report }>();
  const params = new URLSearchParams({ period });
  if (familyId) params.set("familyId", familyId);
  if (deviceId) params.set("deviceId", deviceId);
  if (subjectId) params.set("subjectId", subjectId);
  if (page > 1) params.set("page", String(page));
  const key = path + "?" + params;
  useEffect(() => {
    if (!visible) return;
    let active = true;
    setResult(undefined);
    void api.usage(key).then(data => { if (active) setResult({ key, data }); }, error => {
      if (!active) return;
      if (error instanceof AdminError && [401, 403].includes(error.status)) reportError(error);
      setResult({ key });
    });
    return () => { active = false; };
  }, [api, key, retry, lessons, visible, reportError]);
  const current = result?.key === key ? result : undefined;
  const controls = <div className="usage-filters">
    <label>Rodzina<select value={familyId} onChange={e => { family(e.target.value); device(""); }}>
      <option value="">Wszystkie rodziny</option>
      {families.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
    </select></label>
    <label>Urządzenie<select value={deviceId} onChange={e => device(e.target.value)}>
      <option value="">Wszystkie urządzenia</option>
      {devices.filter(d => !familyId || d.familyId === familyId).map(d =>
        <option key={d.id} value={d.id}>{d.label} · {d.id.slice(0, 8)}</option>)}
    </select></label>
    {dashboard && <label>Przedmiot<select value={subjectId} onChange={e => subject(e.target.value)}>
      <option value="">Wszystkie przedmioty</option>
      {subjects.map(s => <option key={s.id} value={s.id}>{s.namePl}</option>)}
    </select></label>}
    <label>Okres<select value={period} onChange={e => periodChange(e.target.value)}>
      <option value="all">Cały okres</option><option value="7">Ostatnie 7 dni</option><option value="30">Ostatnie 30 dni</option>
    </select></label>
    {!current ? <p role="status">Pobieranie statystyk…</p> : !current.data &&
      <button onClick={() => refresh(n => n + 1)}>Statystyki niedostępne. Ponów</button>}
  </div>;
  return { report: current?.data, controls, period };
}

export function LessonStats({ report, page, change }: { report: Report; page: number; change: (page: number) => void }) {
  const total = report.lessons[0];
  return <>
    <dl className="usage-summary">
      <div><dt>Wyświetlenia</dt><dd>{total?.views ?? 0}</dd></div>
      <div><dt>Czas nauki</dt><dd>{duration(total?.activeMs ?? 0)}</dd></div>
      <div><dt>Średni czas sesji</dt><dd>{duration(total ? total.activeMs / total.views : 0)}</dd></div>
      <div><dt>Ostatnie otwarcie</dt><dd>{total ? date(total.lastAccess) : "Brak"}</dd></div>
    </dl>
    <section className="panel"><h3>Historia sesji</h3>
      {!total && <p>Brak sesji w wybranym zakresie.</p>}
      <ol className="session-list" start={(page - 1) * 25 + 1}>
        {report.history.map((s, i) => <li key={i}>{date(s.startedAt)} · <strong>{duration(s.activeMs)}</strong>
          <p>Rodzina: {s.family} · Urządzenie: {s.device}</p></li>)}
      </ol>
      <div className="toolbar">
        {page > 1 && <button onClick={() => change(page - 1)}>Poprzednie sesje</button>}
        {page * 25 < (total?.views ?? 0) && <button onClick={() => change(page + 1)}>Następne sesje</button>}
      </div>
    </section>
  </>;
}

export const explanation = <p>Czas nauki to przybliżony czas wyświetlania lekcji na urządzeniu. Nie mierzy uwagi ani postępów.
  Sesje przypisujemy do dnia otwarcia według czasu polskiego.</p>;

function Bars({ title, rows }: { title: string; rows: { label: string; value: number; text: string }[] }) {
  const max = rows.reduce((n, r) => Math.max(n, r.value), 1);
  return <section className="panel"><h3>{title}</h3>
    <ul className="usage-bars">{rows.map((r, i) => <li key={i}>
      <span>{r.label}</span><strong>{r.text}</strong>
      <progress aria-label={r.label} value={r.value} max={max} />
    </li>)}</ul>
  </section>;
}

export function Activity(props: UsageProps) {
  const { report, controls, period } = useUsage(props, "activity");
  const totals = report?.lessons ?? [];
  const names = new Map(props.lessons.map(l => [l.id, l.title]));
  const subjects = new Map(props.subjects.map(s => [s.id, s.namePl]));
  const bySubject = new Map<string, number>();
  for (const l of totals) bySubject.set(l.subjectId, (bySubject.get(l.subjectId) ?? 0) + l.activeMs);
  function ranking(metric: "views" | "activeMs") {
    return [...totals].sort((a,b) => b[metric] - a[metric] || a.lessonId.localeCompare(b.lessonId)).slice(0, 5)
      .map(l => ({ label: names.get(l.lessonId) ?? "Usunięta lekcja", value: l[metric],
        text: metric === "views" ? String(l.views) : duration(l.activeMs) }));
  }
  const daily = new Map(report?.daily.map(item => [item.day, item]));
  const dates = period === "all" ? [...daily.keys()] : Array.from({ length: Number(period) }, (_, i) =>
    new Date(Date.parse(report?.today ?? "2000-01-01") - (Number(period) - 1 - i) * 86400000).toISOString().slice(0, 10));
  return <section>
    <div className="page-heading"><div><h2 id="admin-view-heading" tabIndex={-1}>Aktywność</h2>{explanation}</div></div>
    {controls}
    {report && (!totals.length ? <p className="panel">Brak aktywności w wybranym zakresie.</p> : <>
      <dl className="usage-summary">
        <div><dt>Czas nauki</dt><dd>{duration(totals.reduce((n,l) => n + l.activeMs, 0))}</dd></div>
        <div><dt>Wyświetlenia</dt><dd>{totals.reduce((n,l) => n + l.views, 0)}</dd></div>
        <div><dt>Otwarte lekcje</dt><dd>{totals.length}</dd></div>
        <div><dt>Aktywne dni</dt><dd>{daily.size}</dd></div>
      </dl>
      <div className="usage-panels">
        <Bars title="Aktywność dzienna" rows={dates.map(day => {
          const item = daily.get(day);
          return { label: day.split("-").reverse().join("."), value: item?.activeMs ?? 0,
            text: duration(item?.activeMs ?? 0) + " · otwarcia: " + (item?.views ?? 0) };
        })} />
        <Bars title="Czas nauki według przedmiotów" rows={[...bySubject].map(([id,value]) =>
          ({ label: subjects.get(id) ?? "Inny", value, text: duration(value) }))} />
        <Bars title="Najczęściej otwierane lekcje" rows={ranking("views")} />
        <Bars title="Najdłużej oglądane lekcje" rows={ranking("activeMs")} />
      </div>
    </>)}
  </section>;
}

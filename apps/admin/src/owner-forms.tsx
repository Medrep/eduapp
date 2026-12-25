import { useConfirmation } from "./admin-ui.tsx";
import { useState, type FormEvent } from "react";
import {
  type AdminLesson, type AdminSubject, type Family, type LessonInput, type SubjectInput, type Visibility,
} from "../../../packages/contracts/src/admin.ts";

export const ownerFamilyId = "00000000-0000-4000-8000-000000000001";
export const lessonStatus = { draft: "Szkic", published: "Opublikowana", unpublished: "Ukryta" };

export function dateLabel(value: string | null) {
  return value ? new Date(value).toLocaleString("pl-PL") : "—";
}

export function formText(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

export function LessonForm({ lesson, subjects, families, busy, save, onDirty }: {
  lesson?: AdminLesson; subjects: AdminSubject[]; families: Family[]; busy: boolean; save: (input: LessonInput) => void; onDirty?: () => void;
}) {
  const confirmation = useConfirmation();
  const [sameSubject, setSameSubject] = useState(Boolean(lesson));
  const [order, setOrder] = useState(String(lesson?.sortOrder ?? ""));
  const [scope, setScope] = useState<Visibility>(lesson?.visibility ?? "selected");
  const enabledFamilies = families.filter(family => family.enabled);
  const defaultFamilies = lesson?.familyIds ?? enabledFamilies.filter(family => family.id === ownerFamilyId).map(family => family.id);
  const [assignments, setAssignments] = useState(defaultFamilies);
  const selectableSubjects = subjects.filter(subject => !subject.archivedAt || subject.id === lesson?.subjectId);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const grade = formText(form, "grade");
    const input: LessonInput = {
      ...(order ? { sortOrder: Number(order) } : {}),
      title: formText(form, "title"), subjectId: formText(form, "subjectId"),
      description: formText(form, "description") || null, grade: grade ? Number(grade) : null,
      visibility: scope, familyIds: scope === "all" ? [] : assignments,
    };
    if (scope === "all") confirmation.confirm({
      title: "Udostępnić wszystkim rodzinom?",
      detail: lesson?.status === "published"
        ? "Zmiana widoczności opublikowanej lekcji może dotrzeć do urządzeń po synchronizacji."
        : "Po publikacji lekcja będzie dostępna dla wszystkich aktywnych rodzin.",
      label: "Zapisz dla wszystkich rodzin", action: () => save(input),
    });
    else save(input);
  }

  return <><form onSubmit={submit} onChange={onDirty} className="stack-form lesson-form">
    <label>Tytuł<input name="title" required maxLength={120} defaultValue={lesson?.title ?? ""} disabled={busy} /></label>
    <div className="lesson-fields"><label>Przedmiot<select name="subjectId" required onChange={event => {
      setSameSubject(event.target.value === lesson?.subjectId);
      if (lesson) setOrder(event.target.value === lesson.subjectId ? String(lesson.sortOrder ?? "") : "");
    }} defaultValue={lesson?.subjectId ?? ""} disabled={busy}>
      <option value="">Wybierz przedmiot</option>
      {selectableSubjects.map(subject => <option key={subject.id} value={subject.id}>{subject.namePl}</option>)}
    </select></label>
    <label>Klasa (opcjonalnie)<select name="grade" defaultValue={lesson?.grade ?? ""} disabled={busy}>
      <option value="">Bez oznaczenia</option>
      {[1, 2, 3, 4, 5, 6, 7, 8].map(grade => <option key={grade} value={grade}>{grade}</option>)}
    </select></label></div>
    <label>Kolejność<input type="number" name="sortOrder" min={0} max={2147483647} step={1} value={order}
      required={sameSubject && lesson?.sortOrder !== undefined}
      placeholder="Na końcu przedmiotu" disabled={busy} onChange={event => setOrder(event.target.value)} /></label>
    <label>Opis (opcjonalnie)<textarea name="description" maxLength={500} defaultValue={lesson?.description ?? ""} disabled={busy} /></label>
    <label>Udostępnij<select value={scope} disabled={busy} onChange={event => setScope(event.target.value === "all" ? "all" : "selected")}>
      <option value="selected">Wybrane rodziny</option><option value="all">Wszystkie rodziny</option>
    </select></label>
    {scope === "selected" && <fieldset disabled={busy}>
      <legend>Przypisane rodziny</legend>
      {enabledFamilies.map(family => <label key={family.id} className="checkbox">
        <input type="checkbox" checked={assignments.includes(family.id)} onChange={event => {
          const checked = event.target.checked;
          setAssignments(current => checked ? [...current, family.id] : current.filter(id => id !== family.id));
        }} />{family.label}
      </label>)}
      {!enabledFamilies.length && <p>Brak aktywnych rodzin.</p>}
    </fieldset>}
    <button type="submit" className="primary" disabled={busy || !selectableSubjects.length}>
      {lesson ? "Zapisz zmiany" : "Zapisz szkic"}
    </button>
  </form>{confirmation.dialog}</>;
}

function subjectSlug(name: string) {
  return name.toLowerCase().replaceAll("ł", "l").normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 50).replace(/-$/, "");
}

export function SubjectForm({ subject, subjects, busy, save }: {
  subjects: AdminSubject[];
  subject?: AdminSubject; busy: boolean; save: (input: SubjectInput) => void;
}) {
  const [slug, setSlug] = useState(subject?.slug ?? "");
  const [manual, setManual] = useState(false);
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!subject && !/^[a-z0-9-]{2,50}$/.test(slug)) {
      setError("Podaj identyfikator URL (2–50 znaków: małe litery a–z, cyfry i łączniki).");
      return;
    }
    if (!subject && subjects.some(item => item.slug === slug)) {
      setError("Ten identyfikator URL jest już zajęty. Wpisz inny.");
      return;
    }
    const form = new FormData(event.currentTarget);
    save({ namePl: formText(form, "namePl"), slug: subject?.slug ?? formText(form, "slug"), sortOrder: Number(formText(form, "sortOrder")) });
  }

  return <form onSubmit={submit} className="stack-form">
    <label>Nazwa przedmiotu<input name="namePl" maxLength={60} required defaultValue={subject?.namePl ?? ""}
      onChange={event => {
        if (!subject && !manual) {
          setSlug(subjectSlug(event.target.value));
          setError("");
        }
      }} /></label>
    <label>Identyfikator URL<input name="slug" maxLength={50} aria-required="true" aria-invalid={Boolean(error)}
      aria-describedby={error ? "slug-error" : undefined} autoCapitalize="none" value={slug} readOnly={Boolean(subject)}
      onChange={event => { setManual(true); setSlug(event.target.value); setError(""); }} /></label>
    {error && <p id="slug-error" role="alert">{error}</p>}
    <label>Kolejność<input name="sortOrder" type="number" min={-2147483648} max={2147483647} step={1} required defaultValue={subject?.sortOrder ?? 0} /></label>
    <button type="submit" className="primary" disabled={busy}>{subject ? "Zapisz przedmiot" : "Dodaj przedmiot"}</button>
  </form>;
}

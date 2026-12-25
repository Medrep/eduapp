import { boundedText, record, timestamp, uuid } from "./device.ts";

export type Metrics = { views: number; activeMs: number };
export type LessonTotal = Metrics & { lessonId: string; subjectId: string; lastAccess: string };
export type Report = {
  today: string;
  lessons: LessonTotal[];
  daily: (Metrics & { day: string })[];
  history: { startedAt: string; activeMs: number; family: string; device: string }[];
};

const natural = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const day = (s: unknown) => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s));

export function isReport(value: unknown): value is Report {
  return record(value) && day(value.today) &&
    Array.isArray(value.lessons) && value.lessons.every(item => record(item) && uuid(item.lessonId) &&
      uuid(item.subjectId) && natural(item.views) && natural(item.activeMs) && timestamp(item.lastAccess)) &&
    Array.isArray(value.daily) && value.daily.every(item => record(item) && day(item.day) &&
      natural(item.views) && natural(item.activeMs)) &&
    Array.isArray(value.history) && value.history.length <= 25 && value.history.every(item => record(item) &&
      timestamp(item.startedAt) && natural(item.activeMs) && boundedText(item.family, 80) && boundedText(item.device, 80));
}

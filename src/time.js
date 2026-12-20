import { TZ } from "./constants.js";

export function limaDateISO(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function limaDateTimeLabel(isoOrDate) {
  const date = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  return new Intl.DateTimeFormat("es-PE", {
    timeZone: TZ,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function limaLongDate(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const utcNoon = new Date(Date.UTC(y, m - 1, d, 17, 0, 0));
  return new Intl.DateTimeFormat("es-PE", {
    timeZone: TZ,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(utcNoon);
}

export function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function weekdayUtc(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Semana de pago: sábado a viernes, en calendario de Lima. */
export function fridayOfPaymentWeek(isoDate) {
  const wd = weekdayUtc(isoDate);
  if (wd === 6) return addDays(isoDate, 6);
  if (wd === 5) return isoDate;
  return addDays(isoDate, 5 - wd);
}

export function saturdayOfPaymentWeek(fridayIso) {
  return addDays(fridayIso, -6);
}

export function paymentSaturday(fridayIso) {
  return addDays(fridayIso, 1);
}

export function previousFriday(fridayIso) {
  return addDays(fridayIso, -7);
}

export function nowIso() {
  return new Date().toISOString();
}

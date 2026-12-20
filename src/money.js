export function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function parseMoney(value) {
  if (typeof value === "number") return roundMoney(value);
  if (typeof value !== "string") return NaN;
  const normalized = value.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^-?\d+(\.\d{1,2})?$/.test(normalized)) return NaN;
  return roundMoney(Number(normalized));
}

export function formatSoles(value) {
  const amount = roundMoney(value);
  return (
    "S/ " +
    amount.toLocaleString("es-PE", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

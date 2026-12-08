/**
 * How an open buyer discrepancy should be read.
 *
 * Cesión and reemplazo apply only when the contracting party changed.
 * The other three groups stay on the current reservation.
 */

export const BUYER_SECTIONS = [
  {
    id: "texto",
    title: "Misma persona, texto distinto",
    explanation:
      "El comprador es el mismo. Cambia un punto, una abreviatura, una letra o lo completo del nombre. La reserva se queda.",
  },
  {
    id: "copropietario",
    title: "Mismo contrato, distinto grupo",
    explanation:
      "Entra o sale un copropietario, o los mismos nombres están separados de otra forma. La reserva se queda. Se corrige la lista de titulares.",
  },
  {
    id: "sociedad",
    title: "Sociedad frente a persona",
    explanation:
      "Un lado nombra a una sociedad y el otro a una persona. El comprador del contrato no cambia hasta saber quién firmó.",
  },
  {
    id: "otra_persona",
    title: "Otra persona",
    explanation:
      "El comprador de la hoja no es el titular de la reserva. Cesión si esa venta continúa. Reemplazo si la venta anterior murió.",
  },
] as const;

export type BuyerSectionId = (typeof BUYER_SECTIONS)[number]["id"];

const STOP = new Set(["de", "del", "la", "las", "los", "y", "e", "sa", "da"]);

function fold(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/-/g, "")
    .replace(/[.,;:()]/g, " ")
    .replace(/\bs\s*a\b/g, "sa")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(name: string): string[] {
  return fold(name)
    .split(" ")
    .filter((token) => token.length > 1 && !STOP.has(token));
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = new Array<number>(b.length + 1);
  const next = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    next[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min(next[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = next[j];
  }
  return prev[b.length];
}

function tokenClose(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 2) return false;
  const limit = Math.min(a.length, b.length) >= 5 ? 2 : 1;
  return editDistance(a, b) <= limit;
}

/** Every meaningful token of the shorter name is present, allowing one-letter typos. */
function covers(shorter: string[], longer: string[]): boolean {
  if (shorter.length < 2) return false;
  const pool = [...longer];
  return shorter.every((token) => {
    const index = pool.findIndex((other) => tokenClose(token, other));
    if (index < 0) return false;
    pool.splice(index, 1);
    return true;
  });
}

function sameParty(a: string, b: string): boolean {
  const left = fold(a);
  const right = fold(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const leftTokens = tokens(a);
  const rightTokens = tokens(b);
  if (leftTokens.length === 0 || rightTokens.length === 0) return false;
  if (covers(leftTokens, rightTokens) || covers(rightTokens, leftTokens)) return true;
  return (
    leftTokens.length === 1 &&
    rightTokens.length === 1 &&
    tokenClose(leftTokens[0], rightTokens[0])
  );
}

function parties(raw: string): string[] {
  return raw
    .split(/\s*(?:\/|\s-\s|\r?\n)\s*/)
    .map((part) => part.trim())
    .filter((part) => fold(part).length >= 3);
}

function isCompany(raw: string): boolean {
  const folded = fold(raw);
  return (
    /\bsa\b/.test(folded) ||
    /sociedad|inversion|international coffee|corporacion|industria|negocio/.test(folded)
  );
}

function companyCore(raw: string): string {
  return raw.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}

function overlaps(left: string[], right: string[]): boolean {
  return left.some((party) => right.some((other) => sameParty(party, other) || sameParty(companyCore(party), companyCore(other))));
}

/**
 * Group a discrepancy for the Compradores page.
 * A missing titular is not the same person as a named sheet buyer.
 */
export function classifyBuyerCase(titular: string | null, sheetBuyer: string): BuyerSectionId {
  const leftRaw = (titular ?? "").trim();
  const rightRaw = sheetBuyer.trim();
  const left = parties(leftRaw);
  const right = parties(rightRaw);
  const leftParties = left.length > 0 ? left : [leftRaw];
  const rightParties = right.length > 0 ? right : [rightRaw];

  if (leftParties.length > 1 || rightParties.length > 1) {
    return overlaps(leftParties, rightParties) ? "copropietario" : "otra_persona";
  }

  const a = leftParties[0] ?? "";
  const b = rightParties[0] ?? "";
  const aCompany = isCompany(a);
  const bCompany = isCompany(b);
  if (aCompany !== bCompany) {
    const company = companyCore(aCompany ? a : b);
    const person = companyCore(aCompany ? b : a);
    if (sameParty(company, person)) return "texto";
    return "sociedad";
  }
  if (sameParty(a, b) || sameParty(companyCore(a), companyCore(b))) return "texto";
  return "otra_persona";
}

/**
 * Boulevard 5 disponibilidad buyer rule.
 *
 * Status follows the sheet. The confirmed titular does not.
 * A free unit closes its confirmed reservation in one database transaction.
 * A sold unit whose buyer cell disagrees with that titular becomes an
 * observation for Torre de Control. This module never renames a client
 * and never writes reservation_clients.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { RvUnitStatus } from "@/lib/reservas/types";
import { splitClientNames, normalizePersonName } from "./excel-parser";

const PROJECT = "boulevard-5";
const SOURCE_COLUMN = "BG";

export type ActiveReservation = {
  id: string;
  status: "CONFIRMED" | "PENDING_REVIEW";
  titular: string | null;
};

type OpenDiscrepancy = {
  id: string;
  unit_id: string;
  reservation_id: string;
  sheet_buyer_normalized: string;
};

export type BuyerReconcileContext = {
  activeByUnit: Map<string, ActiveReservation>;
  openByUnit: Map<string, OpenDiscrepancy[]>;
  /** False when the primary titular query failed. Observations must not run. */
  titularesKnown: boolean;
  schemaMissing: boolean;
  failed: boolean;
};

type DbError = { code?: string; message?: string };

export function isMissingBuyerReconcileSchema(error: DbError | null): boolean {
  if (!error) return false;
  const message = error.message ?? "";
  return (
    error.code === "PGRST202" ||
    error.code === "PGRST205" ||
    error.code === "42P01" ||
    error.code === "42883" ||
    message.includes("buyer_discrepancies") ||
    message.includes("release_confirmed_reservation_from_sheet") ||
    message.includes("resolve_buyer_discrepancy")
  );
}

function emptyContext(): BuyerReconcileContext {
  return {
    activeByUnit: new Map(),
    openByUnit: new Map(),
    titularesKnown: true,
    schemaMissing: false,
    failed: false,
  };
}

export async function loadBuyerReconcileContext(
  supabase: SupabaseClient,
  projectSlug: string,
  unitIds: string[],
  errors: string[],
): Promise<BuyerReconcileContext | null> {
  if (projectSlug !== PROJECT || unitIds.length === 0) return null;

  const ctx = emptyContext();

  const { data: reservations, error: resErr } = await supabase
    .from("reservations")
    .select("id, unit_id, status")
    .in("unit_id", unitIds)
    .in("status", ["CONFIRMED", "PENDING_REVIEW"]);

  if (resErr) {
    errors.push(`Reservas activas de Boulevard 5: ${resErr.message}`);
    ctx.titularesKnown = false;
    ctx.failed = true;
    return ctx;
  }

  const confirmedIds: string[] = [];
  for (const row of reservations ?? []) {
    const status = row.status as ActiveReservation["status"];
    ctx.activeByUnit.set(row.unit_id, {
      id: row.id,
      status,
      titular: null,
    });
    if (status === "CONFIRMED") confirmedIds.push(row.id);
  }

  if (confirmedIds.length > 0) {
    const { data: links, error: linkErr } = await supabase
      .from("reservation_clients")
      .select("reservation_id, rv_clients(full_name)")
      .in("reservation_id", confirmedIds)
      .eq("is_primary", true);

    if (linkErr) {
      errors.push(`Titulares de Boulevard 5: ${linkErr.message}`);
      ctx.titularesKnown = false;
      ctx.failed = true;
      return ctx;
    }

    const titularByReservation = new Map<string, string>();
    type LinkRow = {
      reservation_id: string;
      rv_clients: { full_name: string } | { full_name: string }[] | null;
    };
    for (const link of (links ?? []) as unknown as LinkRow[]) {
      const client = Array.isArray(link.rv_clients) ? link.rv_clients[0] : link.rv_clients;
      if (client?.full_name) titularByReservation.set(link.reservation_id, client.full_name);
    }
    for (const active of ctx.activeByUnit.values()) {
      if (active.status === "CONFIRMED") {
        active.titular = titularByReservation.get(active.id) ?? null;
      }
    }
  }

  const { data: openRows, error: openErr } = await supabase
    .from("buyer_discrepancies")
    .select("id, unit_id, reservation_id, sheet_buyer_normalized")
    .eq("status", "OPEN")
    .in("unit_id", unitIds);

  if (openErr) {
    if (isMissingBuyerReconcileSchema(openErr)) {
      ctx.schemaMissing = true;
      ctx.failed = true;
      errors.push(
        "Migración 079 no está aplicada. No se cierran reservas de unidades libres ni se registran compradores en conflicto.",
      );
      return ctx;
    }
    errors.push(`Discrepancias de comprador: ${openErr.message}`);
    ctx.failed = true;
    return ctx;
  }

  for (const row of (openRows ?? []) as OpenDiscrepancy[]) {
    const list = ctx.openByUnit.get(row.unit_id) ?? [];
    list.push(row);
    ctx.openByUnit.set(row.unit_id, list);
  }

  return ctx;
}

export function sheetFreesUnit(projectSlug: string, status: RvUnitStatus): boolean {
  return projectSlug === PROJECT && status === "AVAILABLE";
}

/**
 * True when the generic status write must not run. The release function owns
 * the status, or the sheet says free while a live reservation is still open
 * and the release did not succeed.
 */
export function blockGenericStatusWrite(input: {
  projectSlug: string;
  nextStatus: RvUnitStatus;
  active: ActiveReservation | null;
  released: boolean;
}): boolean {
  if (!sheetFreesUnit(input.projectSlug, input.nextStatus) || !input.active) return false;
  if (input.active.status === "CONFIRMED") return !input.released;
  return input.active.status === "PENDING_REVIEW";
}

export async function releaseConfirmedReservation(
  supabase: SupabaseClient,
  ctx: BuyerReconcileContext,
  input: {
    unitId: string;
    unitNumber: string;
    sheetLabel: string | null;
    fileKey: string;
    runId: string;
    changedBy: string;
  },
  errors: string[],
): Promise<boolean> {
  if (ctx.schemaMissing) return false;

  const { error } = await supabase.rpc("release_confirmed_reservation_from_sheet", {
    p_unit_id: input.unitId,
    p_sheet_label: input.sheetLabel,
    p_file_key: input.fileKey,
    p_sync_run_id: input.runId || null,
    p_changed_by: input.changedBy,
  });

  if (error) {
    if (isMissingBuyerReconcileSchema(error)) {
      ctx.schemaMissing = true;
      ctx.failed = true;
      errors.push(
        "Migración 079 no está aplicada. No se cierran reservas de unidades libres ni se registran compradores en conflicto.",
      );
      return false;
    }
    ctx.failed = true;
    errors.push(
      `Unidad ${input.unitNumber}: la hoja la marca libre y la reserva confirmada no se cerró (${error.message})`,
    );
    return false;
  }

  ctx.openByUnit.delete(input.unitId);
  return true;
}

export async function observeSoldBuyer(
  supabase: SupabaseClient,
  ctx: BuyerReconcileContext,
  input: {
    projectId: string;
    unitId: string;
    unitNumber: string;
    reservation: ActiveReservation;
    sheetBuyer: string;
    sheetAsesor: string | null;
    sheetStatus: string;
    fileKey: string;
    runId: string;
  },
  errors: string[],
): Promise<void> {
  if (ctx.schemaMissing || !ctx.titularesKnown) return;
  if (input.reservation.status !== "CONFIRMED") return;

  const normalized = normalizePersonName(input.sheetBuyer);
  if (!normalized) return;

  const titularKey = input.reservation.titular
    ? normalizePersonName(input.reservation.titular)
    : null;

  if (titularKey && titularKey === normalized) {
    await obsoleteOpen(supabase, ctx, input.unitId, null, errors);
    return;
  }

  const open = ctx.openByUnit.get(input.unitId) ?? [];
  const same = open.find(
    (row) =>
      row.reservation_id === input.reservation.id &&
      row.sheet_buyer_normalized === normalized,
  );

  if (same) {
    const { error } = await supabase
      .from("buyer_discrepancies")
      .update({
        sheet_buyer: input.sheetBuyer,
        sheet_asesor: input.sheetAsesor,
        titular_name: input.reservation.titular,
        sheet_status: input.sheetStatus,
        file_key: input.fileKey,
        sync_run_id: input.runId || null,
        source_column: SOURCE_COLUMN,
        updated_at: new Date().toISOString(),
      })
      .eq("id", same.id)
      .eq("status", "OPEN");
    if (error) {
      noteWriteError(ctx, errors, input.unitNumber, error);
    }
    await obsoleteOpen(supabase, ctx, input.unitId, same.id, errors);
    return;
  }

  await obsoleteOpen(supabase, ctx, input.unitId, null, errors);
  if (ctx.schemaMissing) return;

  const { data, error } = await supabase
    .from("buyer_discrepancies")
    .insert({
      project_id: input.projectId,
      unit_id: input.unitId,
      reservation_id: input.reservation.id,
      sheet_buyer: input.sheetBuyer,
      sheet_buyer_normalized: normalized,
      sheet_asesor: input.sheetAsesor,
      titular_name: input.reservation.titular,
      sheet_status: input.sheetStatus,
      file_key: input.fileKey,
      sync_run_id: input.runId || null,
      source_column: SOURCE_COLUMN,
    })
    .select("id")
    .single();

  if (error) {
    if (error.code === "23505") return;
    noteWriteError(ctx, errors, input.unitNumber, error);
    return;
  }

  const created: OpenDiscrepancy = {
    id: data.id,
    unit_id: input.unitId,
    reservation_id: input.reservation.id,
    sheet_buyer_normalized: normalized,
  };
  ctx.openByUnit.set(input.unitId, [created]);
}

async function obsoleteOpen(
  supabase: SupabaseClient,
  ctx: BuyerReconcileContext,
  unitId: string,
  keepId: string | null,
  errors: string[],
): Promise<void> {
  const open = ctx.openByUnit.get(unitId) ?? [];
  const drop = open.filter((row) => row.id !== keepId);
  if (drop.length === 0) {
    if (keepId) ctx.openByUnit.set(unitId, open.filter((row) => row.id === keepId));
    else ctx.openByUnit.delete(unitId);
    return;
  }

  const { error } = await supabase
    .from("buyer_discrepancies")
    .update({ status: "OBSOLETE", updated_at: new Date().toISOString() })
    .in(
      "id",
      drop.map((row) => row.id),
    )
    .eq("status", "OPEN");

  if (error) {
    noteWriteError(ctx, errors, unitId, error);
    return;
  }

  if (keepId) {
    const kept = open.find((row) => row.id === keepId);
    ctx.openByUnit.set(unitId, kept ? [kept] : []);
  } else {
    ctx.openByUnit.delete(unitId);
  }
}

function noteWriteError(
  ctx: BuyerReconcileContext,
  errors: string[],
  unitNumber: string,
  error: DbError,
): void {
  if (isMissingBuyerReconcileSchema(error)) {
    if (!ctx.schemaMissing) {
      ctx.schemaMissing = true;
      ctx.failed = true;
      errors.push(
        "Migración 079 no está aplicada. No se cierran reservas de unidades libres ni se registran compradores en conflicto.",
      );
    }
    return;
  }
  ctx.failed = true;
  errors.push(`Unidad ${unitNumber}: no se registró el comprador de la hoja (${error.message ?? "error"})`);
}

/** Exact folded-name match, then create. Never renames an existing client. */
export async function findOrCreateSheetBuyers(
  supabase: SupabaseClient,
  sheetBuyer: string,
): Promise<string[]> {
  const names = splitClientNames(sheetBuyer);
  if (names.length === 0) {
    throw new Error("El comprador de la hoja no tiene un nombre utilizable.");
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const id = await findOrCreateOneClient(supabase, name);
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

async function findOrCreateOneClient(supabase: SupabaseClient, fullName: string): Promise<string> {
  const { data: exact, error: exactErr } = await supabase
    .from("rv_clients")
    .select("id")
    .eq("full_name", fullName)
    .order("created_at", { ascending: true })
    .limit(1);

  if (exactErr) throw new Error(exactErr.message);
  if (exact && exact.length > 0) return exact[0].id;

  const folded = normalizePersonName(fullName);
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data: candidates, error: candErr } = await supabase
      .from("rv_clients")
      .select("id, full_name")
      .order("created_at", { ascending: true })
      .range(from, from + pageSize - 1);

    if (candErr) throw new Error(candErr.message);

    const match = (candidates ?? []).find(
      (row) => normalizePersonName(row.full_name) === folded,
    );
    if (match) return match.id;
    if (!candidates || candidates.length < pageSize) break;
  }

  const { data: created, error: createErr } = await supabase
    .from("rv_clients")
    .insert({ full_name: fullName })
    .select("id")
    .single();

  if (createErr || !created) {
    throw new Error(createErr?.message ?? "No se pudo crear el comprador.");
  }
  return created.id;
}

export function matchActiveSalesperson(
  people: { id: string; full_name: string }[],
  sheetAsesor: string | null,
): { id: string; full_name: string } | null {
  if (!sheetAsesor || !sheetAsesor.trim()) return null;
  const key = normalizePersonName(sheetAsesor);
  return people.find((person) => normalizePersonName(person.full_name) === key) ?? null;
}

export async function resolveActiveSalesperson(
  supabase: SupabaseClient,
  sheetAsesor: string | null,
): Promise<{ id: string; full_name: string } | null> {
  if (!sheetAsesor || !sheetAsesor.trim()) return null;

  const { data, error } = await supabase
    .from("salespeople")
    .select("id, full_name")
    .eq("is_active", true);

  if (error) throw new Error(error.message);
  return matchActiveSalesperson(data ?? [], sheetAsesor);
}

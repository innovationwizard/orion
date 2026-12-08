import { requireRole, ADMIN_ROLES } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { jsonOk, jsonError, parseJson } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import { z } from "zod";
import {
  findOrCreateSheetBuyers,
  isMissingBuyerReconcileSchema,
  resolveActiveSalesperson,
} from "@/lib/sync/buyer-reconcile";

const resolveSchema = z.object({
  resolution: z.enum(["cesion", "reemplazo"]),
});

/**
 * POST /api/admin/compradores/[id]
 *
 * Resolves one open buyer discrepancy.
 * Cesión carries the deposit and the original salesperson.
 * Reemplazo closes the old sale with no carry and uses the sheet asesor.
 *
 * Auth: master + torredecontrol.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireRole(ADMIN_ROLES);
  if (auth.response) return auth.response;
  if (!auth.user) return jsonError(401, "Sesión requerida");

  const { id } = await params;
  const { data: input, error: pErr } = await parseJson(request, resolveSchema);
  if (pErr) return jsonError(400, pErr.error, pErr.details);

  const supabase = createAdminClient();

  const { data: row, error: readErr } = await supabase
    .from("buyer_discrepancies")
    .select("id, status, sheet_buyer, sheet_asesor, unit_id, reservation_id")
    .eq("id", id)
    .maybeSingle();

  if (readErr) {
    if (isMissingBuyerReconcileSchema(readErr)) {
      return jsonError(
        503,
        "Falta aplicar la migración 079_buyer_reconciliation.sql en el editor SQL de Supabase.",
      );
    }
    console.error("[POST /api/admin/compradores]", readErr);
    return jsonError(500, readErr.message);
  }
  if (!row) return jsonError(404, "La discrepancia no existe");
  if (row.status !== "OPEN") {
    return jsonError(409, "Esa discrepancia ya no está abierta. Actualice la lista.");
  }

  let salespersonId: string | null = null;
  if (input.resolution === "reemplazo") {
    let asesor: { id: string; full_name: string } | null;
    try {
      asesor = await resolveActiveSalesperson(supabase, row.sheet_asesor);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonError(500, message);
    }
    if (!asesor) {
      return jsonError(
        409,
        row.sheet_asesor
          ? `No hay un asesor activo que corresponda a "${row.sheet_asesor}".`
          : "La hoja no trae asesor. El reemplazo no se puede registrar.",
      );
    }
    salespersonId = asesor.id;
  }

  let clientIds: string[];
  try {
    clientIds = await findOrCreateSheetBuyers(supabase, row.sheet_buyer);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(400, message);
  }

  const { data: reservationId, error: rpcErr } = await supabase.rpc("resolve_buyer_discrepancy", {
    p_discrepancy_id: id,
    p_resolution: input.resolution,
    p_admin_user_id: auth.user.id,
    p_client_ids: clientIds,
    p_salesperson_id: salespersonId,
  });

  if (rpcErr) {
    if (isMissingBuyerReconcileSchema(rpcErr)) {
      return jsonError(
        503,
        "Falta aplicar la migración 079_buyer_reconciliation.sql en el editor SQL de Supabase.",
      );
    }
    const message = rpcErr.message ?? "No se pudo resolver la discrepancia";
    const conflict = /ya fue resuelta|ya no está|no está confirmada|no está activo|requiere el asesor/i.test(
      message,
    );
    if (!conflict) console.error("[POST /api/admin/compradores]", rpcErr);
    return jsonError(conflict ? 409 : 500, message);
  }

  await logAudit(auth.user, {
    eventType: "reservation.buyer_reconciled",
    resourceType: "buyer_discrepancy",
    resourceId: id,
    details: {
      resolution: input.resolution,
      reservation_id: reservationId,
      previous_reservation_id: row.reservation_id,
      unit_id: row.unit_id,
      sheet_buyer: row.sheet_buyer,
    },
    request,
  });

  return jsonOk({ reservation_id: reservationId, resolution: input.resolution });
}

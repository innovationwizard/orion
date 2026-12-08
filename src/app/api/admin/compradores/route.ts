import { requireRole, ADMIN_ROLES } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { jsonOk, jsonError } from "@/lib/api";
import {
  isMissingBuyerReconcileSchema,
  matchActiveSalesperson,
} from "@/lib/sync/buyer-reconcile";
import { classifyBuyerCase } from "@/lib/sync/buyer-sections";

/**
 * GET /api/admin/compradores
 *
 * Open Boulevard 5 buyer discrepancies for Torre de Control.
 * Auth: master + torredecontrol.
 */
export async function GET() {
  const auth = await requireRole(ADMIN_ROLES);
  if (auth.response) return auth.response;

  const supabase = createAdminClient();

  const { data: rows, error } = await supabase
    .from("buyer_discrepancies")
    .select(
      "id, unit_id, reservation_id, sheet_buyer, sheet_asesor, titular_name, sheet_status, file_key, source_column, created_at",
    )
    .eq("status", "OPEN")
    .order("created_at", { ascending: true });

  if (error) {
    if (isMissingBuyerReconcileSchema(error)) {
      return jsonError(
        503,
        "Falta aplicar la migración 079_buyer_reconciliation.sql en el editor SQL de Supabase.",
      );
    }
    console.error("[GET /api/admin/compradores]", error);
    return jsonError(500, error.message);
  }

  const list = rows ?? [];
  const unitIds = [...new Set(list.map((row) => row.unit_id))];
  const reservationIds = [...new Set(list.map((row) => row.reservation_id))];

  const [unitsRes, reservationsRes, peopleRes] = await Promise.all([
    unitIds.length
      ? supabase.from("rv_units").select("id, unit_number").in("id", unitIds)
      : Promise.resolve({ data: [], error: null }),
    reservationIds.length
      ? supabase
          .from("reservations")
          .select("id, deposit_amount, deposit_date, salesperson_id")
          .in("id", reservationIds)
      : Promise.resolve({ data: [], error: null }),
    supabase.from("salespeople").select("id, full_name, is_active"),
  ]);

  if (unitsRes.error) return jsonError(500, unitsRes.error.message);
  if (reservationsRes.error) return jsonError(500, reservationsRes.error.message);
  if (peopleRes.error) return jsonError(500, peopleRes.error.message);

  const unitNumber = new Map((unitsRes.data ?? []).map((unit) => [unit.id, unit.unit_number]));
  const reservation = new Map((reservationsRes.data ?? []).map((row) => [row.id, row]));
  const people = peopleRes.data ?? [];
  const personName = new Map(people.map((person) => [person.id, person.full_name]));
  const activePeople = people.filter((person) => person.is_active);

  const discrepancias = list.map((row) => {
    const reserva = reservation.get(row.reservation_id);
    const asesorHoja = matchActiveSalesperson(activePeople, row.sheet_asesor);
    return {
      id: row.id,
      unit_number: unitNumber.get(row.unit_id) ?? row.unit_id,
      titular_name: row.titular_name,
      sheet_buyer: row.sheet_buyer,
      sheet_asesor: row.sheet_asesor,
      sheet_status: row.sheet_status,
      file_key: row.file_key,
      source_column: row.source_column,
      created_at: row.created_at,
      reserva_asesor: reserva ? personName.get(reserva.salesperson_id) ?? null : null,
      deposit_amount: reserva?.deposit_amount ?? null,
      deposit_date: reserva?.deposit_date ?? null,
      asesor_resuelto_id: asesorHoja?.id ?? null,
      asesor_resuelto_nombre: asesorHoja?.full_name ?? null,
      seccion: classifyBuyerCase(row.titular_name, row.sheet_buyer),
    };
  });

  return jsonOk({ discrepancias });
}

"use client";

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import SiteNav from "@/components/site-nav";
import { BUYER_SECTIONS, type BuyerSectionId } from "@/lib/sync/buyer-sections";

type Discrepancia = {
  id: string;
  unit_number: string;
  titular_name: string | null;
  sheet_buyer: string;
  sheet_asesor: string | null;
  sheet_status: string;
  file_key: string;
  source_column: string;
  created_at: string;
  reserva_asesor: string | null;
  deposit_amount: number | string | null;
  deposit_date: string | null;
  asesor_resuelto_id: string | null;
  asesor_resuelto_nombre: string | null;
  seccion: BuyerSectionId;
};

type Resolution = "cesion" | "reemplazo";

function formatGtq(amount: number | string | null): string {
  if (amount == null || amount === "") return "sin enganche registrado";
  const value = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(value)) return "sin enganche registrado";
  return new Intl.NumberFormat("es-GT", { style: "currency", currency: "GTQ" }).format(value);
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString("es-GT", { dateStyle: "medium", timeStyle: "short" });
}

export function CompradoresClient() {
  const [rows, setRows] = useState<Discrepancia[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; resolution: Resolution } | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/compradores", { cache: "no-store" });
      const body = (await res.json()) as { discrepancias?: Discrepancia[]; error?: string };
      if (!res.ok) {
        setError(body.error ?? "No se pudo cargar la lista");
        setRows([]);
        return;
      }
      setError(null);
      setRows(body.discrepancias ?? []);
    } catch {
      setError("No se pudo cargar la lista");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const confirm = async (row: Discrepancia) => {
    if (!pending || pending.id !== row.id) return;
    setSavingId(row.id);
    setError(null);
    try {
      const res = await fetch(`/api/admin/compradores/${row.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resolution: pending.resolution }),
      });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) {
        setError(body.error ?? "No se pudo registrar la resolución");
        return;
      }
      setPending(null);
      setRows((current) => current.filter((item) => item.id !== row.id));
    } catch {
      setError("No se pudo registrar la resolución");
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="p-[clamp(16px,3vw,32px)] grid gap-6 max-w-[1100px] mx-auto">
      <SiteNav />
      <div>
        <h1 style={{ fontSize: "1.5rem", fontWeight: 700, marginBottom: "0.35rem" }}>Compradores</h1>
        <p style={{ color: "#475569", marginTop: 0, maxWidth: 720 }}>
          {loading
            ? "Los casos abiertos de Boulevard 5 se agrupan en cuatro tipos."
            : rows.length === 1
              ? "Hay 1 caso abierto en Boulevard 5, agrupado abajo."
              : `Hay ${rows.length} casos abiertos en Boulevard 5, agrupados abajo.`}
          {" "}Cesión y reemplazo solo aplican cuando el comprador de la hoja es otra persona.
        </p>

        {error && (
          <p style={{ color: "#b91c1c", background: "#fef2f2", padding: "0.75rem 1rem", borderRadius: 8 }}>
            {error}
          </p>
        )}

        {loading ? (
          <p style={{ color: "#64748b" }}>Cargando...</p>
        ) : (
          <div style={{ display: "grid", gap: "2rem" }}>
            {BUYER_SECTIONS.map((section) => {
              const items = rows
                .filter((row) => row.seccion === section.id)
                .sort((a, b) => a.unit_number.localeCompare(b.unit_number, "es", { numeric: true }));
              return (
                <section key={section.id} style={{ display: "grid", gap: "0.75rem" }}>
                  <div>
                    <h2 style={{ fontSize: "1.15rem", fontWeight: 700, margin: "0 0 0.3rem" }}>
                      {section.title}
                      <span style={{ color: "#64748b", fontWeight: 600 }}> · {items.length}</span>
                    </h2>
                    <p style={{ color: "#475569", margin: 0, maxWidth: 720 }}>{section.explanation}</p>
                  </div>
                  {items.length === 0 ? (
                    <p style={{ color: "#64748b", margin: 0 }}>Ninguno.</p>
                  ) : (
                    items.map((row) => (
                      <CaseCard
                        key={row.id}
                        row={row}
                        chosen={pending?.id === row.id ? pending.resolution : null}
                        saving={savingId === row.id}
                        onChoose={(resolution) => setPending({ id: row.id, resolution })}
                        onConfirm={() => void confirm(row)}
                        onCancel={() => setPending(null)}
                      />
                    ))
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function CaseCard({
  row,
  chosen,
  saving,
  onChoose,
  onConfirm,
  onCancel,
}: {
  row: Discrepancia;
  chosen: Resolution | null;
  saving: boolean;
  onChoose: (resolution: Resolution) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const deposit = formatGtq(row.deposit_amount);
  const titular = row.titular_name ?? "sin titular";
  const asesorReserva = row.reserva_asesor ?? "sin asesor";
  const asesorHoja = row.asesor_resuelto_nombre ?? row.sheet_asesor ?? "sin asesor en la hoja";
  const actionable = row.seccion === "otra_persona";

  return (
    <article
      style={{
        border: "1px solid #e2e8f0",
        borderRadius: 12,
        padding: "1rem 1.1rem",
        background: "#fff",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <strong style={{ fontSize: "1.05rem" }}>Apto. {row.unit_number}</strong>
        <span style={{ color: "#64748b", fontSize: "0.85rem" }}>
          Hoja: {row.sheet_status} · {formatWhen(row.created_at)}
        </span>
      </div>
      <p style={{ margin: "0.75rem 0 0.25rem" }}>
        Reserva confirmada: <strong>{titular}</strong>
        <span style={{ color: "#64748b" }}> · {asesorReserva} · {deposit}</span>
        {row.deposit_date ? <span style={{ color: "#64748b" }}> · {row.deposit_date}</span> : null}
      </p>
      <p style={{ margin: actionable ? "0 0 0.9rem" : 0 }}>
        Hoja de disponibilidad: <strong>{row.sheet_buyer}</strong>
        <span style={{ color: "#64748b" }}> · {asesorHoja} · columna {row.source_column}</span>
      </p>

      {actionable && (
        <>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" disabled={saving} onClick={() => onChoose("cesion")} style={buttonStyle(chosen === "cesion")}>
              Cesión
            </button>
            <button
              type="button"
              disabled={saving || !row.asesor_resuelto_id}
              onClick={() => onChoose("reemplazo")}
              style={buttonStyle(chosen === "reemplazo")}
            >
              Reemplazo
            </button>
          </div>

          {!row.asesor_resuelto_id && (
            <p style={{ color: "#9a3412", fontSize: "0.85rem", marginBottom: 0 }}>
              El reemplazo está detenido: no hay un asesor activo para &quot;{row.sheet_asesor ?? "la hoja"}&quot;.
              La cesión sí se puede registrar, con {asesorReserva}.
            </p>
          )}

          {chosen === "cesion" && (
            <ConfirmBlock
              saving={saving}
              text={`La venta continúa. Se cierra la reserva de ${titular} como cesión y se abre una reserva confirmada para ${row.sheet_buyer}. Se trasladan ${deposit} y el asesor ${asesorReserva}.`}
              label="Confirmar cesión"
              onConfirm={onConfirm}
              onCancel={onCancel}
            />
          )}
          {chosen === "reemplazo" && (
            <ConfirmBlock
              saving={saving}
              text={`La venta anterior se desiste sin traslado. Se abre una reserva confirmada para ${row.sheet_buyer} con ${asesorHoja}. El enganche de ${titular} no pasa.`}
              label="Confirmar reemplazo"
              onConfirm={onConfirm}
              onCancel={onCancel}
            />
          )}
        </>
      )}
    </article>
  );
}

function buttonStyle(selected: boolean): CSSProperties {
  return {
    padding: "0.45rem 0.9rem",
    borderRadius: 8,
    border: selected ? "1px solid #1d4ed8" : "1px solid #cbd5e1",
    background: selected ? "#1d4ed8" : "#fff",
    color: selected ? "#fff" : "#0f172a",
    fontWeight: 600,
    cursor: "pointer",
  };
}

function ConfirmBlock({
  text,
  label,
  saving,
  onConfirm,
  onCancel,
}: {
  text: string;
  label: string;
  saving: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div style={{ marginTop: "0.9rem", background: "#f8fafc", borderRadius: 8, padding: "0.8rem 0.9rem" }}>
      <p style={{ marginTop: 0 }}>{text}</p>
      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          disabled={saving}
          onClick={onConfirm}
          style={{ ...buttonStyle(true), cursor: saving ? "wait" : "pointer" }}
        >
          {saving ? "Guardando..." : label}
        </button>
        <button type="button" disabled={saving} onClick={onCancel} style={buttonStyle(false)}>
          Cancelar
        </button>
      </div>
    </div>
  );
}

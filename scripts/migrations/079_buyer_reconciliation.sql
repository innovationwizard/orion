-- Migration 079: Boulevard 5 buyer reconciliation
--
-- Disponibilidad is authoritative for unit status. It is not authoritative for
-- the contracting party. A confirmed reservation keeps its titular until one
-- of two things happens:
--
--   1. The sheet marks the unit free (Disponible, Liberado, CD). The confirmed
--      reservation is closed in the same transaction that sets the unit
--      AVAILABLE. The client row stays.
--   2. The sheet marks the unit sold (PCV, Promesa, Vendido) under a different
--      buyer. The sync stores an observation. Torre de Control resolves it as
--      cesión (the deal continues: deposit and original salesperson carry) or
--      reemplazo (the old sale closes with no carry; the new reservation uses
--      the sheet buyer and the sheet asesor).
--
-- Run this file in the Supabase SQL editor. The app does not apply it.

BEGIN;

-- ---------------------------------------------------------------------------
-- Lineage on the reservation that closed
-- ---------------------------------------------------------------------------

ALTER TABLE reservations
  ADD COLUMN IF NOT EXISTS close_kind text,
  ADD COLUMN IF NOT EXISTS superseded_by_reservation_id uuid,
  ADD COLUMN IF NOT EXISTS predecessor_reservation_id uuid;

ALTER TABLE reservations
  DROP CONSTRAINT IF EXISTS reservations_superseded_by_fk;
ALTER TABLE reservations
  ADD CONSTRAINT reservations_superseded_by_fk
  FOREIGN KEY (superseded_by_reservation_id) REFERENCES reservations (id);

ALTER TABLE reservations
  DROP CONSTRAINT IF EXISTS reservations_predecessor_fk;
ALTER TABLE reservations
  ADD CONSTRAINT reservations_predecessor_fk
  FOREIGN KEY (predecessor_reservation_id) REFERENCES reservations (id);

ALTER TABLE reservations
  DROP CONSTRAINT IF EXISTS reservations_close_kind_chk;
ALTER TABLE reservations
  ADD CONSTRAINT reservations_close_kind_chk CHECK (
    close_kind IS NULL
    OR (status = 'DESISTED' AND close_kind IN ('desistimiento', 'cesion'))
  );

ALTER TABLE reservations
  DROP CONSTRAINT IF EXISTS reservations_cesion_link_chk;
ALTER TABLE reservations
  ADD CONSTRAINT reservations_cesion_link_chk CHECK (
    close_kind IS DISTINCT FROM 'cesion'
    OR superseded_by_reservation_id IS NOT NULL
  );

COMMENT ON COLUMN reservations.close_kind IS
  'How a DESISTED reservation closed. desistimiento: the sale ended. cesion: the purchaser changed and the deal continued on superseded_by_reservation_id. NULL on older desistimientos.';
COMMENT ON COLUMN reservations.superseded_by_reservation_id IS
  'The reservation that replaced this one when Torre de Control resolved a buyer discrepancy.';
COMMENT ON COLUMN reservations.predecessor_reservation_id IS
  'The reservation this one replaced.';

CREATE INDEX IF NOT EXISTS idx_reservations_superseded_by
  ON reservations (superseded_by_reservation_id)
  WHERE superseded_by_reservation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reservations_predecessor
  ON reservations (predecessor_reservation_id)
  WHERE predecessor_reservation_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Observations. The sheet buyer is not the titular.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS buyer_discrepancies (
  id                       uuid PRIMARY KEY DEFAULT uuid_v7(),
  project_id               uuid NOT NULL REFERENCES projects (id),
  unit_id                  uuid NOT NULL REFERENCES rv_units (id),
  reservation_id           uuid NOT NULL REFERENCES reservations (id),
  sheet_buyer              text NOT NULL,
  sheet_buyer_normalized   text NOT NULL,
  sheet_asesor             text,
  titular_name             text,
  sheet_status             text NOT NULL,
  file_key                 text NOT NULL,
  sync_run_id              uuid REFERENCES sync_runs (id),
  source_column            text NOT NULL DEFAULT 'BG',
  status                   text NOT NULL DEFAULT 'OPEN'
                             CHECK (status IN ('OPEN', 'RESOLVED', 'OBSOLETE')),
  resolution               text
                             CHECK (resolution IS NULL OR resolution IN ('cesion', 'reemplazo')),
  resolved_reservation_id  uuid REFERENCES reservations (id),
  resolved_by              uuid,
  resolved_at              timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT buyer_discrepancies_sheet_buyer_not_blank CHECK (btrim(sheet_buyer) <> ''),
  CONSTRAINT buyer_discrepancies_status_shape CHECK (
    (
      status = 'OPEN'
      AND resolution IS NULL
      AND resolved_reservation_id IS NULL
      AND resolved_at IS NULL
    )
    OR (
      status = 'RESOLVED'
      AND resolution IS NOT NULL
      AND resolved_reservation_id IS NOT NULL
      AND resolved_at IS NOT NULL
    )
    OR (
      status = 'OBSOLETE'
      AND resolution IS NULL
      AND resolved_reservation_id IS NULL
    )
  )
);

COMMENT ON TABLE buyer_discrepancies IS
  'A Boulevard 5 disponibilidad row whose buyer does not match the primary titular of the confirmed reservation. Torre de Control resolves each open row as cesión or reemplazo.';

CREATE UNIQUE INDEX IF NOT EXISTS buyer_discrepancies_one_open
  ON buyer_discrepancies (unit_id, reservation_id, sheet_buyer_normalized)
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS buyer_discrepancies_open_created
  ON buyer_discrepancies (created_at)
  WHERE status = 'OPEN';

ALTER TABLE buyer_discrepancies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS buyer_discrepancies_select ON buyer_discrepancies;
CREATE POLICY buyer_discrepancies_select ON buyer_discrepancies
  FOR SELECT TO authenticated
  USING (jwt_role() IN ('master', 'torredecontrol'));

-- ---------------------------------------------------------------------------
-- Sheet says the unit is free. Close the confirmed reservation with the status.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION release_confirmed_reservation_from_sheet(
  p_unit_id      uuid,
  p_sheet_label  text,
  p_file_key     text,
  p_sync_run_id  uuid,
  p_changed_by   text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old_status rv_unit_status;
  v_res        reservations%ROWTYPE;
  v_label      text;
  v_reason     text;
BEGIN
  IF p_changed_by IS NULL OR btrim(p_changed_by) = '' THEN
    RAISE EXCEPTION 'changed_by requerido';
  END IF;

  SELECT status INTO v_old_status
  FROM rv_units
  WHERE id = p_unit_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unidad no encontrada: %', p_unit_id;
  END IF;

  SELECT * INTO v_res
  FROM reservations
  WHERE unit_id = p_unit_id
    AND status = 'CONFIRMED'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No hay reserva confirmada que liberar en la unidad %', p_unit_id;
  END IF;

  v_label := coalesce(nullif(btrim(p_sheet_label), ''), '(vacío)');
  v_reason := 'Sync disponibilidad ' || coalesce(p_file_key, '')
    || ': la hoja marca la unidad como ' || v_label
    || '. La reserva confirmada se cierra.'
    || CASE
         WHEN p_sync_run_id IS NULL THEN ''
         ELSE ' Corrida ' || p_sync_run_id::text || '.'
       END;

  UPDATE reservations SET
    status = 'DESISTED',
    close_kind = 'desistimiento',
    desistimiento_reason = v_reason,
    desistimiento_date = (now() AT TIME ZONE 'America/Guatemala')::date,
    reviewed_at = now(),
    reviewed_by = NULL
  WHERE id = v_res.id;

  UPDATE rv_units SET
    status = 'AVAILABLE',
    status_detail = 'Sync desde Excel OneDrive',
    status_changed_at = now()
  WHERE id = p_unit_id;

  INSERT INTO unit_status_log (unit_id, old_status, new_status, changed_by, reservation_id, reason)
  VALUES (p_unit_id, v_old_status, 'AVAILABLE', p_changed_by, v_res.id, v_reason);

  UPDATE buyer_discrepancies SET
    status = 'OBSOLETE',
    updated_at = now()
  WHERE unit_id = p_unit_id
    AND status = 'OPEN';

  RETURN v_res.id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Torre de Control chooses cesión or reemplazo.
-- Lock order matches the release function: unit, reservation, discrepancy.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION resolve_buyer_discrepancy(
  p_discrepancy_id uuid,
  p_resolution     text,
  p_admin_user_id  uuid,
  p_client_ids     uuid[],
  p_salesperson_id uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_unit_id       uuid;
  v_reservation_id uuid;
  v_disc          buyer_discrepancies%ROWTYPE;
  v_old           reservations%ROWTYPE;
  v_new_id        uuid;
  v_salesperson   uuid;
  v_notes         text;
  v_reason        text;
  v_close_kind    text;
  v_i             int;
BEGIN
  IF p_resolution NOT IN ('cesion', 'reemplazo') THEN
    RAISE EXCEPTION 'Resolución inválida: %', p_resolution;
  END IF;

  IF p_client_ids IS NULL OR cardinality(p_client_ids) < 1 THEN
    RAISE EXCEPTION 'Se requiere al menos un comprador';
  END IF;

  SELECT unit_id, reservation_id
  INTO v_unit_id, v_reservation_id
  FROM buyer_discrepancies
  WHERE id = p_discrepancy_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Discrepancia no encontrada: %', p_discrepancy_id;
  END IF;

  PERFORM 1 FROM rv_units WHERE id = v_unit_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unidad no encontrada: %', v_unit_id;
  END IF;

  PERFORM 1 FROM reservations WHERE id = v_reservation_id FOR UPDATE;

  SELECT * INTO v_disc
  FROM buyer_discrepancies
  WHERE id = p_discrepancy_id
  FOR UPDATE;

  IF v_disc.status = 'RESOLVED' THEN
    IF v_disc.resolution = p_resolution AND v_disc.resolved_reservation_id IS NOT NULL THEN
      RETURN v_disc.resolved_reservation_id;
    END IF;
    RAISE EXCEPTION 'La discrepancia ya fue resuelta como %', v_disc.resolution;
  END IF;

  IF v_disc.status <> 'OPEN' THEN
    RAISE EXCEPTION 'La discrepancia ya no está abierta (%)', v_disc.status;
  END IF;

  SELECT * INTO v_old
  FROM reservations
  WHERE id = v_reservation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reserva no encontrada: %', v_reservation_id;
  END IF;

  IF v_old.status <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'La reserva ya no está confirmada (%)', v_old.status;
  END IF;

  IF v_old.unit_id <> v_unit_id THEN
    RAISE EXCEPTION 'La reserva no pertenece a la unidad de la discrepancia';
  END IF;

  IF (SELECT count(*) FROM rv_clients c WHERE c.id = ANY (p_client_ids)) <> cardinality(p_client_ids) THEN
    RAISE EXCEPTION 'Uno de los compradores no existe';
  END IF;

  IF p_resolution = 'cesion' THEN
    v_salesperson := v_old.salesperson_id;
    v_close_kind := 'cesion';
    v_reason := 'Cesión de derechos. El comprador de la hoja (' || v_disc.sheet_buyer
      || ') sustituye a ' || coalesce(v_disc.titular_name, 'sin titular')
      || '. El enganche y el asesor de esta reserva pasan a la reserva nueva.';
    v_notes := 'Cesión de derechos registrada por Torre de Control desde disponibilidad ('
      || v_disc.file_key || ', columna ' || v_disc.source_column
      || '). Reserva anterior ' || v_old.id::text
      || '. Comprador en la hoja: ' || v_disc.sheet_buyer || '.';
  ELSE
    IF p_salesperson_id IS NULL THEN
      RAISE EXCEPTION 'El reemplazo requiere el asesor de la hoja';
    END IF;
    PERFORM 1 FROM salespeople
    WHERE id = p_salesperson_id
      AND is_active;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El asesor de la hoja no está activo';
    END IF;
    v_salesperson := p_salesperson_id;
    v_close_kind := 'desistimiento';
    v_reason := 'Reemplazo de comprador. Esta reserva se cierra sin traslado de enganche ni de asesor. La hoja indica a '
      || v_disc.sheet_buyer || '.';
    v_notes := 'Reemplazo de comprador registrado por Torre de Control desde disponibilidad ('
      || v_disc.file_key || ', columna ' || v_disc.source_column
      || '). Reserva anterior ' || v_old.id::text
      || ' cerrada sin traslado. Comprador en la hoja: ' || v_disc.sheet_buyer || '.';
  END IF;

  UPDATE reservations SET
    status = 'DESISTED',
    desistimiento_reason = v_reason,
    desistimiento_date = (now() AT TIME ZONE 'America/Guatemala')::date,
    reviewed_at = now(),
    reviewed_by = p_admin_user_id
  WHERE id = v_old.id;

  INSERT INTO reservations (
    unit_id,
    salesperson_id,
    status,
    deposit_amount,
    deposit_date,
    deposit_bank,
    receipt_type,
    depositor_name,
    receipt_image_url,
    notes,
    is_resale,
    reviewed_at,
    reviewed_by,
    predecessor_reservation_id
  ) VALUES (
    v_old.unit_id,
    v_salesperson,
    'CONFIRMED',
    CASE WHEN p_resolution = 'cesion' THEN v_old.deposit_amount ELSE NULL END,
    CASE WHEN p_resolution = 'cesion' THEN v_old.deposit_date ELSE NULL END,
    CASE WHEN p_resolution = 'cesion' THEN v_old.deposit_bank ELSE NULL END,
    CASE WHEN p_resolution = 'cesion' THEN v_old.receipt_type ELSE NULL END,
    CASE WHEN p_resolution = 'cesion' THEN v_old.depositor_name ELSE NULL END,
    CASE WHEN p_resolution = 'cesion' THEN v_old.receipt_image_url ELSE NULL END,
    v_notes,
    false,
    now(),
    p_admin_user_id,
    v_old.id
  )
  RETURNING id INTO v_new_id;

  FOR v_i IN 1 .. cardinality(p_client_ids) LOOP
    INSERT INTO reservation_clients (reservation_id, client_id, is_primary)
    VALUES (v_new_id, p_client_ids[v_i], v_i = 1);
  END LOOP;

  UPDATE reservations SET
    close_kind = v_close_kind,
    superseded_by_reservation_id = v_new_id
  WHERE id = v_old.id;

  -- The entrega expediente must follow the live confirmed reservation.
  -- Leaving it on the closed row would keep the previous buyer on the board.
  UPDATE entregas SET
    reservation_id = v_new_id,
    updated_at = now(),
    updated_by = p_admin_user_id
  WHERE unit_id = v_old.unit_id;

  UPDATE buyer_discrepancies SET
    status = 'RESOLVED',
    resolution = p_resolution,
    resolved_reservation_id = v_new_id,
    resolved_by = p_admin_user_id,
    resolved_at = now(),
    updated_at = now()
  WHERE id = p_discrepancy_id;

  UPDATE buyer_discrepancies SET
    status = 'OBSOLETE',
    updated_at = now()
  WHERE unit_id = v_unit_id
    AND status = 'OPEN'
    AND id <> p_discrepancy_id;

  RETURN v_new_id;
END;
$$;

REVOKE ALL ON FUNCTION release_confirmed_reservation_from_sheet(uuid, text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION release_confirmed_reservation_from_sheet(uuid, text, text, uuid, text) TO service_role;

REVOKE ALL ON FUNCTION resolve_buyer_discrepancy(uuid, text, uuid, uuid[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION resolve_buyer_discrepancy(uuid, text, uuid, uuid[], uuid) TO service_role;

COMMIT;

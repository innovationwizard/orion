-- ============================================================================
-- Migration 078: rv_units.aproximacion_fha
-- ============================================================================
-- Nullable amount from the disponibilidad header "Aproximacion - FHA".
-- Run this in the Supabase SQL editor before the next OneDrive sync.
-- This file is not applied by the app.
-- ============================================================================

ALTER TABLE rv_units
  ADD COLUMN IF NOT EXISTS aproximacion_fha numeric(14,2);

COMMENT ON COLUMN rv_units.aproximacion_fha IS
  'Per-unit amount under the disponibilidad header "Aproximacion - FHA". Null when that header is not on the project matrix.';

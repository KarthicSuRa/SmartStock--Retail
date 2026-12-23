-- =============================================================================
-- Migration 0990: provider settings column on till connections
-- =============================================================================
-- The sale intake reads pos_configurations.config (currency, Square
-- notification URL and similar), but no migration ever created it, so every
-- delivery failed with "configuration_unavailable".

ALTER TABLE public.pos_configurations
  ADD COLUMN IF NOT EXISTS config JSONB NOT NULL DEFAULT '{}'::jsonb;

-- =============================================================================
-- Service level is a percentage
-- =============================================================================
-- A fraction such as 0.95 was accepted and then read as 50%, which gives zero
-- safety stock without any warning.

UPDATE public.reorder_config SET service_level_pct = service_level_pct * 100
  WHERE service_level_pct > 0 AND service_level_pct <= 1;

ALTER TABLE public.reorder_config DROP CONSTRAINT IF EXISTS reorder_config_service_level_range;
ALTER TABLE public.reorder_config ADD CONSTRAINT reorder_config_service_level_range
  CHECK (service_level_pct IS NULL OR service_level_pct BETWEEN 50 AND 99.99) NOT VALID;

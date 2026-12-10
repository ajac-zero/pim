-- Guarantee existing managed PimOS rows (`machine IS NOT NULL`, added by 0631) are
-- never marked `is_legacy_default = true` regardless of migration application order.
UPDATE pim_app.computers
SET is_legacy_default = false
WHERE machine IS NOT NULL AND is_legacy_default = true;

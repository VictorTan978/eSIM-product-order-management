-- The first version compared "liveUnitId" = "esimUnitId", which is NULL (not false) when
-- liveUnitId is NULL, and a CHECK accepts NULL: a live attempt could drop its slot and let a
-- second live attempt in. Require the slot explicitly.
ALTER TABLE "ProviderOrder" DROP CONSTRAINT "ProviderOrder_live_slot";
ALTER TABLE "ProviderOrder"
  ADD CONSTRAINT "ProviderOrder_live_slot" CHECK (
    ("status" =  'FAILED' AND "liveUnitId" IS NULL)
    OR ("status" <> 'FAILED' AND "liveUnitId" IS NOT NULL AND "liveUnitId" = "esimUnitId")
  );

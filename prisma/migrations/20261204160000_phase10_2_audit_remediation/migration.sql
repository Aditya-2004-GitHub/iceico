-- AlterTable: campaigns (lease ownership & error observability for durable materialization)
ALTER TABLE "campaigns"
  ADD COLUMN IF NOT EXISTS "materialization_owner_id" UUID,
  ADD COLUMN IF NOT EXISTS "materialization_lease_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "materialization_error" VARCHAR(500);

-- Trigger 1: Protect immutable snapshot fields on campaign_recipients while allowing delivery status/timestamp updates
CREATE OR REPLACE FUNCTION prevent_campaign_recipient_snapshot_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
     OR NEW.snapshot_version IS DISTINCT FROM OLD.snapshot_version
     OR NEW.snapshot_json IS DISTINCT FROM OLD.snapshot_json THEN
    RAISE EXCEPTION 'Campaign recipient snapshot fields are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_campaign_recipient_snapshot_mutation ON "campaign_recipients";
CREATE TRIGGER trg_prevent_campaign_recipient_snapshot_mutation
  BEFORE UPDATE ON "campaign_recipients"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_campaign_recipient_snapshot_mutation();

-- Trigger 2: Protect immutable exclusion records on campaign_audience_exclusions
CREATE OR REPLACE FUNCTION prevent_campaign_exclusion_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.detail IS DISTINCT FROM OLD.detail
     OR NEW.snapshot_json IS DISTINCT FROM OLD.snapshot_json THEN
    RAISE EXCEPTION 'Campaign audience exclusion records are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_campaign_exclusion_mutation ON "campaign_audience_exclusions";
CREATE TRIGGER trg_prevent_campaign_exclusion_mutation
  BEFORE UPDATE ON "campaign_audience_exclusions"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_campaign_exclusion_mutation();

-- Trigger 3: Enforce cross-table mutual exclusion between campaign_recipients and campaign_audience_exclusions
CREATE OR REPLACE FUNCTION enforce_campaign_recipient_exclusion_disjoint_recipient()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "campaign_audience_exclusions" e
    WHERE e."tenant_id" = NEW."tenant_id"
      AND e."campaign_id" = NEW."campaign_id"
      AND e."contact_id" = NEW."contact_id"
  ) THEN
    RAISE EXCEPTION 'Contact % already exists in campaign_audience_exclusions for campaign %', NEW."contact_id", NEW."campaign_id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_disjoint_campaign_recipient ON "campaign_recipients";
CREATE TRIGGER trg_enforce_disjoint_campaign_recipient
  BEFORE INSERT ON "campaign_recipients"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_campaign_recipient_exclusion_disjoint_recipient();

CREATE OR REPLACE FUNCTION enforce_campaign_recipient_exclusion_disjoint_exclusion()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "campaign_recipients" r
    WHERE r."tenant_id" = NEW."tenant_id"
      AND r."campaign_id" = NEW."campaign_id"
      AND r."contact_id" = NEW."contact_id"
  ) THEN
    RAISE EXCEPTION 'Contact % already exists in campaign_recipients for campaign %', NEW."contact_id", NEW."campaign_id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_disjoint_campaign_exclusion ON "campaign_audience_exclusions";
CREATE TRIGGER trg_enforce_disjoint_campaign_exclusion
  BEFORE INSERT ON "campaign_audience_exclusions"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_campaign_recipient_exclusion_disjoint_exclusion();

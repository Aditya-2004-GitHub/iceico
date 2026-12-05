-- AUD-1: Make cross-table recipient/exclusion mutual-exclusion triggers concurrency-safe
-- Uses 64-bit transaction-scoped advisory lock (pg_advisory_xact_lock(hashtextextended(...)))
-- keyed identically on (tenant_id, campaign_id, contact_id) in both BEFORE INSERT triggers.
-- Lock is acquired in identical order before checking the opposite table and released automatically at tx end.

CREATE OR REPLACE FUNCTION enforce_campaign_recipient_exclusion_disjoint_recipient()
RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      NEW."tenant_id"::text || ':' || NEW."campaign_id"::text || ':' || NEW."contact_id"::text,
      0
    )
  );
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

CREATE OR REPLACE FUNCTION enforce_campaign_recipient_exclusion_disjoint_exclusion()
RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      NEW."tenant_id"::text || ':' || NEW."campaign_id"::text || ':' || NEW."contact_id"::text,
      0
    )
  );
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

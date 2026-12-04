ALTER TABLE "public"."Episode"
DROP CONSTRAINT "Episode_publicationStatus_check";

ALTER TABLE "public"."Episode"
ADD CONSTRAINT "Episode_publicationStatus_check"
CHECK ("publicationStatus" IN ('DRAFT', 'PUBLISHED', 'SCHEDULED'));

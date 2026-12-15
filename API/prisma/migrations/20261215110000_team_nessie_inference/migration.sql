-- No team inherits access. Removing and re-granting access changes the generation.
ALTER TABLE "teams" ADD COLUMN "nessie_inference_grant" UUID;

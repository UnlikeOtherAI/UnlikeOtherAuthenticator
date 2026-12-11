SET lock_timeout = '5s';
SET statement_timeout = '120s';

UPDATE "refresh_tokens"
SET "client_id" = 'sha256:' || encode(digest('uoa:refresh-client:v1:' || "client_id", 'sha256'), 'hex')
WHERE "client_id" NOT LIKE 'sha256:%';

UPDATE "debug_login_grants"
SET "client_id" = 'sha256:' || encode(digest('uoa:refresh-client:v1:' || "client_id", 'sha256'), 'hex')
WHERE "client_id" NOT LIKE 'sha256:%';

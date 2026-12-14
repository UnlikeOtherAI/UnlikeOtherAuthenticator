#!/bin/sh
set -eu

test -n "${UOA_APP_DB_PASSWORD:-}"
test -n "${UOA_ADMIN_DB_PASSWORD:-}"

psql --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=app_password="$UOA_APP_DB_PASSWORD" \
  --set=admin_password="$UOA_ADMIN_DB_PASSWORD" <<'SQL'
CREATE ROLE uoa_app NOLOGIN;
CREATE ROLE uoa_admin NOLOGIN BYPASSRLS;
CREATE ROLE uoa_migrator NOLOGIN BYPASSRLS;

CREATE ROLE uoa_app_login LOGIN PASSWORD :'app_password';
GRANT uoa_app TO uoa_app_login;

CREATE ROLE uoa_admin_login LOGIN PASSWORD :'admin_password' CREATEROLE BYPASSRLS;
GRANT uoa_admin TO uoa_admin_login WITH ADMIN OPTION;
GRANT uoa_migrator TO uoa_admin_login WITH ADMIN OPTION;
GRANT uoa_app TO uoa_admin_login WITH ADMIN OPTION;

ALTER DATABASE uoa OWNER TO uoa_admin_login;
GRANT CONNECT ON DATABASE uoa TO uoa_app_login;
SQL

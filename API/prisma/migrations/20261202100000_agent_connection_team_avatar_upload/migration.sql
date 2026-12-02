ALTER TABLE agent_connection_grants
  ADD COLUMN team_avatar_upload boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT agent_connection_avatar_exact_team
    CHECK (NOT team_avatar_upload OR NOT all_teams);

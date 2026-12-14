# Prompt — cadeom self-hosted authenticator deployments

> Install the authenticator on all three cadeom provider domains, link only development for now,
> make `jeromej@cadeom.com` the initial superadmin, and make the deployments run through GitHub
> Actions like cadeom. Keep secret values in secret storage.

> Disable Google login for now. Use username and password login only.

Provider origins:

- `https://dev-auth.cadeom.com`
- `https://staging-auth.cadeom.com`
- `https://auth.cadeom.com`

The implementation must not use UnlikeOtherAI's Google Cloud project, database, credentials or
production domain. It must use environment-isolated deployment credentials, databases and runtime
secrets, and only development may be linked to the cadeom application during this phase.

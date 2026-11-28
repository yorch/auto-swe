# Docker operations for local development and production deployments.
# Package scripts (yarn docker:infra:*, yarn docker:app:*) remain the portable
# entry point; this is an additional front for machines with `just`.

set shell := ["bash", "-cu"]

# The Temporal Web UI is behind a Compose profile so it never starts in a
# production stack (docker-compose.infra.yml is layered under
# docker-compose.prod.yml too). The local recipes opt in through
# scripts/compose.mjs, which ADDS the profile to COMPOSE_PROFILES: Compose's own
# `--profile` flag replaces that variable, so `objectstore` from .env would be
# dropped and Garage would never start.
local := "node scripts/compose.mjs --add-profile temporal-ui"

infra := local + " -f docker-compose.infra.yml"
dev := local + " -f docker-compose.app.yml -f docker-compose.infra.yml"
prod := "docker compose -f docker-compose.infra.yml -f docker-compose.prod.yml"
prod_traefik := prod + " -f docker-compose.traefik.yml"
prod_watchtower := prod + " -f docker-compose.watchtower.yml"
prod_full := prod_traefik + " -f docker-compose.watchtower.yml"

# List available recipes.
default:
    @just --list

# One-command local bring-up: .env, infra, database, model credentials, gateway + worker + web. Pass flags through (e.g. `just quickstart --check`).
quickstart *args:
    node scripts/quickstart.mjs {{ args }}

# Start backing services for native development (Postgres, Temporal + Web UI, Garage with COMPOSE_PROFILES=objectstore).
infra-up:
    {{ infra }} up -d

# Stop backing services for native development.
infra-down:
    {{ infra }} down

# Follow backing-service logs. Pass a service name to filter them.
infra-logs service="":
    {{ infra }} logs -f {{ service }}

# Show backing-service status.
infra-ps:
    {{ infra }} ps

# Build the local application images.
dev-build:
    {{ dev }} build

# Build and start the complete local Docker stack.
dev-up:
    {{ dev }} up -d --build

# Stop the complete local Docker stack.
dev-down:
    {{ dev }} down

# Follow local stack logs. Pass a service name to filter them.
dev-logs service="":
    {{ dev }} logs -f {{ service }}

# Show local stack status.
dev-ps:
    {{ dev }} ps

# Restart local application and infrastructure services.
dev-restart:
    {{ dev }} restart

# Pull the published production images.
prod-pull:
    {{ prod }} pull

# Pull and start production with directly published host ports.
prod-up: prod-pull
    {{ prod }} up -d --remove-orphans

# Built from the base files only so teardown does not need the Traefik
# domains; --remove-orphans catches overlay-only services (watchtower), and
# `--profile '*'` catches every profiled service (the Temporal UI, Garage) — a
# profile-disabled service is NOT treated as an orphan, so without it a
# previously-running container survives every `down`. A named profile here
# would replace COMPOSE_PROFILES and leave the others running.

# Stop the production stack, whichever overlays started it.
# Teardown deliberately needs no deploy secrets: `docker compose` interpolates
# every `${VAR:?}` in the chain before it looks at the subcommand, so `down`
# would otherwise demand the production values. The placeholders are overridden
# by nothing and used by nothing — they only satisfy interpolation.
prod-down:
    POSTGRES_PASSWORD=teardown-placeholder JWT_SECRET=teardown-placeholder \
    BETTER_AUTH_SECRET=teardown-placeholder CONFIG_ENCRYPTION_KEY=teardown-placeholder \
    NEXT_PUBLIC_API_URL=teardown-placeholder \
    {{ prod }} --profile '*' down --remove-orphans

# Follow production logs. Pass a service name to filter them.
prod-logs service="":
    {{ prod }} logs -f {{ service }}

# Show production stack status.
prod-ps:
    {{ prod }} ps

# Restart production services without changing images.
prod-restart:
    {{ prod }} restart

# Pull and start production behind the external Traefik network.
prod-traefik-up:
    {{ prod_traefik }} pull
    {{ prod_traefik }} up -d --remove-orphans

# Pull and start production with opt-in Watchtower updates.
prod-watchtower-up:
    {{ prod_watchtower }} pull
    {{ prod_watchtower }} up -d --remove-orphans

# Pull and start production behind Traefik with Watchtower updates enabled.
prod-full-up:
    {{ prod_full }} pull
    {{ prod_full }} up -d --remove-orphans

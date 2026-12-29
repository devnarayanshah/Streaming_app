# Convenience wrappers around Docker Compose profiles.
#
#   make dev          build + start the dev stack in the background
#   make dev-fg       build + start the dev stack in the foreground
#   make prod         build + start the prod stack in the background
#   make prod-fg      build + start the prod stack in the foreground
#   make stop         stop whichever app profile is running
#   make down         stop everything (keeps data)
#   make clean        stop everything and delete volumes (wipes data + deps)
#   make logs         follow all logs
#   make ps           show container status
#
# Dev and prod use different host ports, so `make dev` and `make prod` can even
# run at the same time.

COMPOSE ?= docker compose

.PHONY: help dev dev-fg prod prod-fg stop dev-down prod-down down clean logs ps config validate

help:
	@printf '%s\n' \
		'make dev       Start the development stack (detached)' \
		'make dev-fg    Start the development stack (foreground logs)' \
		'make prod      Start the production stack (detached)' \
		'make prod-fg   Start the production stack (foreground logs)' \
		'make dev-down  Stop just the dev app containers' \
		'make prod-down Stop just the prod app containers' \
		'make stop      Stop dev and prod apps, keep Postgres/Redis' \
		'make down      Stop all containers, keep volumes' \
		'make clean     Stop all containers and delete volumes' \
		'make logs      Follow logs from the running stack' \
		'make ps        Show container status' \
		'make config    Print the resolved Compose config' \
		'make validate  Check shell syntax and Compose config'

dev:
	$(COMPOSE) --profile dev up -d --build

dev-fg:
	$(COMPOSE) --profile dev up --build

prod:
	$(COMPOSE) --profile prod up -d --build

prod-fg:
	$(COMPOSE) --profile prod up --build

stop:
	$(COMPOSE) --profile dev --profile prod stop frontend-dev backend-dev media-dev origin-dev worker-dev frontend-prod backend-prod media-prod origin-prod worker-prod

dev-down:
	$(COMPOSE) --profile dev rm -sf frontend-dev backend-dev media-dev origin-dev worker-dev

prod-down:
	$(COMPOSE) --profile prod rm -sf frontend-prod backend-prod media-prod origin-prod worker-prod

down:
	$(COMPOSE) --profile dev --profile prod down

clean:
	$(COMPOSE) --profile dev --profile prod down --volumes --remove-orphans

logs:
	$(COMPOSE) --profile dev --profile prod logs -f --tail=100

ps:
	$(COMPOSE) --profile dev --profile prod ps

config:
	$(COMPOSE) --profile dev --profile prod config

# `make validate` must work from a fresh checkout without a populated .env,
# while still honoring real values exported in the environment. Compose still
# requires these variables at runtime; placeholders are only for this check.
validate:
	@find . -path '*/node_modules' -prune -o -type f -name '*.sh' -print0 | xargs -0 -r -n1 sh -n
	@POSTGRES_DB="$${POSTGRES_DB:-streamingapp}" \
		POSTGRES_USER="$${POSTGRES_USER:-streamingapp}" \
		POSTGRES_PASSWORD="$${POSTGRES_PASSWORD:-validate-placeholder}" \
		REDIS_PASSWORD="$${REDIS_PASSWORD:-validate-placeholder}" \
		MEDIA_HOOK_SECRET="$${MEDIA_HOOK_SECRET:-validate-placeholder}" \
		MEDIA_EVENT_SECRET="$${MEDIA_EVENT_SECRET:-validate-placeholder}" \
		WORKER_HOOK_SECRET="$${WORKER_HOOK_SECRET:-validate-placeholder}" \
		PLAYBACK_TOKEN_SECRET="$${PLAYBACK_TOKEN_SECRET:-validate-placeholder}" \
		$(COMPOSE) --profile dev --profile prod config --quiet

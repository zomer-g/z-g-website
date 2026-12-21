#!/bin/sh
# xhostd build step: runs once per deploy, as root, with NO env and NO database.
#
# The old Render build also ran `prisma db push` and prisma/ensure-dashboard-content.ts.
# Both need the database, so they moved to launch.sh. Every page is
# force-dynamic, so `next build` reads no data — but importing src/lib/prisma.ts
# throws when DATABASE_URL is unset, so the build gets a placeholder that
# nothing ever connects to.
set -eu
export DATABASE_URL="postgresql://build:build@127.0.0.1:1/build"
export NEXT_TELEMETRY_DISABLED=1

npm ci --include=dev --no-audit --no-fund

# Seed uploads go into public/uploads BEFORE the build, so next start serves
# them as static files. At boot the app runs as `app` and could not write into
# this root-owned tree anyway.
node scripts/restore-seed-uploads.mjs

# Type checking runs before the push (npx tsc --noEmit), not here: it cost
# 99 s of the 600 s limit (see next.config.ts).
SKIP_BUILD_TYPECHECK=1 npx next build

# Keep the image small: xhostd stops a deploy at 600s, and exporting the image
# took ~535s on 2026-12-21 even with the build itself cached. Neither of these
# is read at run time:
#  • .next/cache/turbopack — the build's incremental cache (~200 MB). Every
#    deploy builds from scratch, so nothing ever reuses it.
#  • npm's download cache from `npm ci` (~230 MB, a second copy of every package).
rm -rf .next/cache/turbopack
npm cache clean --force

# The image optimizer writes its cache under .next/cache at run time.
mkdir -p .next/cache
chmod -R a+rwX .next/cache

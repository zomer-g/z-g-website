// Copies the git-committed seed files into public/uploads.
//
// Anything in `public/seed-uploads/` (the seed media thumbnails that ship in
// the repo) is copied into `public/uploads/` when it's missing, so next start
// serves them as static files. On xhostd it runs in install.sh, before
// `next build`; locally it runs on every `npm run dev` / `npm start`. It is
// idempotent — existing files are never touched.
//
// Runtime uploads are not files: they are stored in Postgres (uploaded_files)
// and served by src/app/uploads/[filename]/route.ts.

import { readdir, copyFile, mkdir, access } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

const SEED_DIR = path.join(process.cwd(), "public", "seed-uploads");
const UPLOADS_DIR = path.join(process.cwd(), "public", "uploads");

async function exists(p) {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (!(await exists(SEED_DIR))) {
    // Nothing to restore from — leave the uploads dir as-is.
    return;
  }
  await mkdir(UPLOADS_DIR, { recursive: true });

  const files = await readdir(SEED_DIR);
  let restored = 0;
  for (const name of files) {
    const dest = path.join(UPLOADS_DIR, name);
    if (await exists(dest)) continue; // don't clobber runtime uploads
    await copyFile(path.join(SEED_DIR, name), dest);
    restored++;
  }
  if (restored > 0) {
    console.log(`[restore-seed-uploads] restored ${restored} seed file(s) to public/uploads`);
  }
}

main().catch((err) => {
  // A restore failure must not block the server from starting.
  console.error("[restore-seed-uploads] failed:", err);
});

<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Branches and deploys

Work on a branch of its own → merge into `staging` to test → merge into `main` to go live.

- A push to `staging` deploys https://staging-7eleven.vercel.app (Vercel `staging-7eleven`, its own database).
- A push to `main` deploys **live** (Vercel `deposit-crm`). Ask Arius before each one.
- A new SQL file in `drizzle/` is applied by hand to that site's database, before the code that needs it.
  Run it with `node scripts/apply-sql.mjs <staging|live> <file>`: it previews, `--apply` runs it and logs it in `drizzle/APPLIED.md`. Ask Arius before each `--apply` on live.
- Once per clone: `git config core.hooksPath .githooks`, so `pnpm check` runs on every push. Before merging to `main`: `pnpm build && pnpm test:e2e` (`scripts/e2e/README.md`).

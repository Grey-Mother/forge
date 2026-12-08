import { defineConfig } from 'drizzle-kit';

// NOTE: drizzle-kit requires a default export.
// `pnpm db:generate` writes SQL migrations from the table definitions; commit them.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/integrations/postgres/postgres.definitions.ts',
  out: './src/integrations/postgres/migrations',
});

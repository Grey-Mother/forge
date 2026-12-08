import { bigint, integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';

export const pets = pgTable('pets', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  breed: text('breed'),
  age: integer('age'),
  created: bigint('created', { mode: 'number' }).notNull(),
  modified: bigint('modified', { mode: 'number' }).notNull(),
});

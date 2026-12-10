import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"


// users table
// kind: "password" (username+password), "google" (linked via Google OAuth),
// or "device" (anonymous per-device user created on first visit).
export const usersTable = sqliteTable("users_table", {
  id: integer().primaryKey({ autoIncrement: true }),
  googleOauthId: text().unique(),
  email: text(),
  kind: text({ enum: ["password", "google", "device"] }).notNull().default("password"),
  key: text().notNull().$defaultFn(() => crypto.randomUUID()),
  username: text().notNull().unique(),
  password: text(),
  createdAt: text().$defaultFn(() => new Date().toISOString()),
})

// refresh tokens table (persisted so sessions survive API restarts)
// Only a hash of the JWT jti is stored; the token itself is never persisted.
export const refreshTokensTable = sqliteTable("refresh_tokens_table", {
  id: integer().primaryKey({ autoIncrement: true }),
  jtiHash: text().notNull().unique(),
  userId: integer().notNull().references(() => usersTable.id),
  familyId: text().notNull(),
  deviceId: integer().references(() => devicesTable.id),
  deviceInfo: text().notNull().default("Unknown"),
  createdAt: text().notNull().$defaultFn(() => new Date().toISOString()),
  expiresAt: text().notNull(),
  revokedAt: text(),
  replacedByJtiHash: text(),
})

// devices table: one row per recognized browser/device, identified by a
// long-lived HttpOnly cookie holding an unhashed secret whose hash lives here.
export const devicesTable = sqliteTable("devices_table", {
  id: integer().primaryKey({ autoIncrement: true }),
  userId: integer().notNull().references(() => usersTable.id),
  secretHash: text().notNull().unique(),
  label: text().notNull().default("Unknown"),
  userAgent: text(),
  createdAt: text().notNull().$defaultFn(() => new Date().toISOString()),
  lastSeenAt: text().notNull().$defaultFn(() => new Date().toISOString()),
  revokedAt: text(),
})

// resources table
export const resourcesTable = sqliteTable("resources_table", {
  id: integer().primaryKey({ autoIncrement: true }),
  owner: text().notNull().references(() => usersTable.username),
  title: text().notNull(),
  resourceUrl: text(),
  sourceUrl: text(),
  createdAt: text(),
  updatedAt: text(),
  tags: text('tags', { mode: 'json' }).$type<string[]>().default([]),
  hasImage: integer().notNull().default(1),
})

// screenshots table
export const screenshotsTable = sqliteTable("screenshots_table", {
  id: integer().primaryKey({ autoIncrement: true }),
  resourceId: integer("resource_id").notNull().references(() => resourcesTable.id),
  image: text(),
  contentType: text(),
  hasImage: integer().default(1),
  height: integer(),
  width: integer(),
  methodUsed: text({ enum: ["openGraph", "puppeteer"] }).default("openGraph")
})

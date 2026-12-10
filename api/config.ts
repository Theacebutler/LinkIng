import { configDotenv } from "dotenv";
configDotenv({ path: [".env", "../.env"] });

export const config = {
  NODE_ENV: process.env.NODE_ENV,
  IS_PROD: process.env.NODE_ENV === "production",
  PORT: process.env.PORT,
  JWT_SECRET: Bun.env.JWT_SECRET,
  REFRESH_SECRET: Bun.env.REFRESH_SECRET,
  // Falls back to JWT_SECRET when unset (see warning below)
  THUMBNAIL_HMAC_SECRET: Bun.env.THUMBNAIL_HMAC_SECRET || Bun.env.JWT_SECRET,
  THUMBNAIL_WIDTH: 600,
  GOOGLE_CLIENT_ID: Bun.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: Bun.env.GOOGLE_CLIENT_SECRET,
  FRONTEND_URL: process.env.FRONTEND_URL as string,
  PINO_TOKEN: process.env.PINO_TOKEN as string,
  // PINO_ID: process.env.PINO_ID,
  DB_CONN: Bun.env.DB_CONN,
  TOKEN_EXP: "15m", // access token lifetime (jose format)
  REFRESH_EXP: "30d", // refresh token lifetime (jose format)
  ACCESS_TTL_SECONDS: 15 * 60,
  REFRESH_TTL_DAYS: 30,
  DEVICE_TTL_DAYS: 365,
  HASH_ALG: 'HS256',
  JWT_ISSUER: "gatherlink",
  JWT_AUDIENCE: "gatherlink_frontend",
  SALT_ROUNDS: 10,
  MAX_SCREENSHOT_TRIES: 3,
}

Object.entries(config).map((kv) => {
  if (kv[1] === undefined) {
    console.warn(`config.${kv[0]} is not set`)
  }
})

if (!config.JWT_SECRET || config.JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must be set and at least 32 characters");
}
if (!config.REFRESH_SECRET || config.REFRESH_SECRET.length < 32) {
  throw new Error("REFRESH_SECRET must be set and at least 32 characters");
}
if (!Bun.env.THUMBNAIL_HMAC_SECRET) {
  console.warn("THUMBNAIL_HMAC_SECRET is not set, falling back to JWT_SECRET for signing thumbnail URLs");
}
if (!config.GOOGLE_CLIENT_ID) {
  throw new Error("GOOGLE_CLIENT_ID must be set");
}
if (!config.GOOGLE_CLIENT_SECRET) {
  throw new Error("GOOGLE_CLIENT_SECRET must be set");
}
if (!config.FRONTEND_URL) {
  // config.FRONTEND_URL = "http://localhost:5173"
  console.warn("FRONTEND_URL is not set, defaulting to http://localhost:5173")
  throw new Error("FRONTEND_URL must be set");
}

import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  BOT_TOKEN: z.string().min(1),
  MONGODB_URI: z.string().min(1),
  MONGODB_DATABASE_NAME: z.string().min(1),
  REDIS_URL: z.string().url(),
  ADMIN_TELEGRAM_IDS: z.string().default(""),
  PAYMENT_PROVIDER: z.literal("gobiz").default("gobiz"),
  GOPAY_MERCHANT_ID: z.string().min(1),
  GOJEK_EMAIL: z.string().email().optional(),
  GOJEK_PASSWORD: z.string().min(1).optional(),
  GOPAY_ACCESS_TOKEN: z.string().min(1).optional(),
  QRIS_STATIC_PAYLOAD: z.string().min(1).optional(),
  QRIS_IMAGE_PATH: z.string().min(1).optional(),
  PAYMENT_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
  PAYMENT_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  DEFAULT_CURRENCY: z.string().length(3).default("IDR"),
  ADMIN_CONTACT: z.string().default(""),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV === "production" && !env.GOPAY_ACCESS_TOKEN && !(env.GOJEK_EMAIL && env.GOJEK_PASSWORD)) {
    ctx.addIssue({ code: "custom", path: ["GOPAY_ACCESS_TOKEN"], message: "Provide access token or GoJek email and password in production" });
  }
  if (env.NODE_ENV === "production" && !env.QRIS_STATIC_PAYLOAD && !env.QRIS_IMAGE_PATH) {
    ctx.addIssue({ code: "custom", path: ["QRIS_STATIC_PAYLOAD"], message: "Provide QRIS static payload or image path in production" });
  }
});

export type AppConfig = z.infer<typeof envSchema> & { adminTelegramIds: ReadonlySet<string> };

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(source);
  return { ...parsed, adminTelegramIds: new Set(parsed.ADMIN_TELEGRAM_IDS.split(",").map((id) => id.trim()).filter(Boolean)) };
}

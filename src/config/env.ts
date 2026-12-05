import "dotenv/config";
import { z } from "zod";

const optionalString = () =>
  z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  );

const optionalEmail = () =>
  z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().email().optional(),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  BOT_TOKEN: z.string().min(1),
  MONGODB_URI: z.string().min(1),
  MONGODB_DATABASE_NAME: z.string().min(1),
  REDIS_URL: z.preprocess(
    (value) => {
      if (typeof value === "string" && value.startsWith("//")) return `rediss:${value}`;
      return value;
    },
    z.string().url(),
  ),
  ADMIN_TELEGRAM_IDS: z.string().default(""),
  FORCE_SUB_ENABLED: z.preprocess((v) => v === "true" || v === true, z.boolean()).default(false),
  FORCE_SUB_CHANNEL: z.string().default(""),
  FORCE_SUB_LINK: z.string().default(""),
  FORCE_SUB_NAME: z.string().default("Channel Resmi"),
  TESTIMONIAL_ENABLED: z.preprocess((v) => v === "true" || v === true, z.boolean()).default(false),
  TESTIMONIAL_CHANNEL: z.string().default(""),
  AUDIT_LOG_CHANNEL_ENABLED: z.preprocess((v) => v === "true" || v === true, z.boolean()).default(false),
  AUDIT_LOG_CHANNEL: z.string().default(""),
  // Channel controls (aligned with bot-tele)
  FORCE_SUB_ENABLED: z.string().default("true"),
  FORCE_SUB_CHANNEL: optionalString(),
  FORCE_SUB_LINK: optionalString(),
  FORCE_SUB_NAME: z.string().default("Channel Resmi"),
  TESTIMONIAL_ENABLED: z.string().default("true"),
  TESTIMONIAL_CHANNEL: optionalString(),
  TESTIMONIAL_LINK: optionalString(),
  LOG_CHANNEL_ENABLED: z.string().default("true"),
  LOG_CHANNEL: optionalString(),
  LOG_CHANNEL_LINK: optionalString(),
  PAYMENT_PROVIDER: z.literal("gobiz").default("gobiz"),
  GOPAY_MERCHANT_ID: z.string().min(1),
  GOJEK_EMAIL: optionalEmail(),
  GOJEK_PASSWORD: optionalString(),
  GOPAY_ACCESS_TOKEN: optionalString(),
  QRIS_STATIC_PAYLOAD: optionalString(),
  QRIS_IMAGE_PATH: optionalString(),
  PAYMENT_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
  PAYMENT_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  DEFAULT_CURRENCY: z.string().length(3).default("IDR"),
  ADMIN_CONTACT: z.string().default(""),
  VPS_CREDENTIAL_SECRET: z.string().min(16),
  VPS_SSH_PRIVATE_KEY_PATH: optionalString(),
  // GPT Auto API
  GPT_API_BASE_URL: z.string().url().default("https://gpt.dankastur.com"),
  GPT_API_KEY: optionalString(),
  GPT_MAX_CREATE_RETRIES: z.coerce.number().int().min(1).max(20).default(5),
  GPT_POLL_TIMEOUT_MS: z.coerce.number().int().min(10_000).default(600_000),
}).superRefine((env, ctx) => {
  const hasGojekCredentials = Boolean(env.GOJEK_EMAIL && env.GOJEK_PASSWORD);
  const hasAccessToken = Boolean(env.GOPAY_ACCESS_TOKEN);
  const hasQrisPayload = Boolean(env.QRIS_STATIC_PAYLOAD);
  const hasQrisImage = Boolean(env.QRIS_IMAGE_PATH);

  if (!hasGojekCredentials && !hasAccessToken) {
    ctx.addIssue({
      code: "custom",
      path: ["GOPAY_ACCESS_TOKEN"],
      message: "Provide either GoJek email + password or GoPay access token",
    });
  }

  if (!hasQrisPayload && !hasQrisImage) {
    ctx.addIssue({
      code: "custom",
      path: ["QRIS_STATIC_PAYLOAD"],
      message: "Provide either QRIS static payload or QRIS image path",
    });
  }
});

export type AppConfig = z.infer<typeof envSchema> & { adminTelegramIds: ReadonlySet<string> };

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(source);
  return {
    ...parsed,
    adminTelegramIds: new Set(
      parsed.ADMIN_TELEGRAM_IDS.split(",").map((id) => id.trim()).filter(Boolean),
    ),
  };
}

import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: ["*.password", "*.token", "*.accessToken", "*.authorization", "*.apiKey", "*.result", "*.headers.authorization"],
    censor: "[REDACTED]",
  },
});

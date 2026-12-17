import type { ConfigServiceRequest, ConfigServiceResult, ConfigServiceUsage } from "../types";

/**
 * قرارداد اتصال آینده به سرویس مستقل کانفیگ.
 * عمداً هیچ پیاده‌سازی شبکه‌ای یا تولید کانفیگ در نسخهٔ فعلی ندارد.
 */
export interface ConfigService {
  create(request: ConfigServiceRequest): Promise<ConfigServiceResult>;
  getConfig(configId: string): Promise<ConfigServiceResult | null>;
  requestReplacement(configId: string, requestId: string, idempotencyKey: string, reason: string): Promise<ConfigServiceResult>;
  getUsage(configId: string): Promise<ConfigServiceUsage | null>;
}

export class ConfigServiceNotConfiguredError extends Error {
  constructor() {
    super("سرویس مستقل ساخت کانفیگ هنوز متصل نشده است.");
    this.name = "ConfigServiceNotConfiguredError";
  }
}

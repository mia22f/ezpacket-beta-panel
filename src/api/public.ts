import type { Env } from "../types";
import { getPublicProducts } from "../services/commerce";
import { publicSettingsSubset, readSettings } from "../services/settings";
import { json } from "../utils";

export async function handlePublicApi(env: Env, pathname: string): Promise<Response | null> {
  if (pathname === "/api/public/settings") {
    const settings = await readSettings(env, false);
    return json({ settings: publicSettingsSubset(settings) });
  }
  if (pathname === "/api/public/products") {
    const settings = await readSettings(env, false);
    return json({ sales_enabled: settings.sales_enabled === true, products: await getPublicProducts(env) });
  }
  return null;
}

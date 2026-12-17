import type { TelegramInlineKeyboardButton } from "../types";

export type ButtonColor = "default" | "red" | "blue" | "green";

export const TELEGRAM_BUTTON_STYLES = {
  default: { title: "پیش‌فرض", style: undefined },
  red: { title: "قرمز", style: "danger" },
  blue: { title: "آبی", style: "primary" },
  green: { title: "سبز", style: "success" },
} as const;

export const UNSUPPORTED_BUTTON_STYLES = {
  yellow: "تلگرام این رنگ را برای Inline Keyboard ارائه نمی‌کند.",
  orange: "تلگرام این رنگ را برای Inline Keyboard ارائه نمی‌کند.",
} as const;

export function applyButtonStyle(button: TelegramInlineKeyboardButton, color: ButtonColor): TelegramInlineKeyboardButton {
  const style = TELEGRAM_BUTTON_STYLES[color]?.style;
  if (!style) {
    const { style: _ignored, ...plain } = button;
    return plain;
  }
  return { ...button, style };
}

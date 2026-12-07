/**
 * Interactive menu definitions. The outbox stores only the JSON selector
 * (`{menu:"l0_history"}` or `{menu:"user_admin", level}`). The Hebrew button
 * text is rebuilt here on every send, including a sweeper resume, so a stored
 * row is never delivered as raw JSON.
 */

import { isAccessLevel } from "@/lib/core/db/accessLevel";
import { sendWhatsAppInteractiveButtons, type InteractiveButton } from "@/lib/domain/whatsapp/client";
import { isAdminRole, type PermissionLevel } from "@/lib/security/auth";

export const L0_BUTTON_DAILY = "l0_daily_summary";
export const L0_BUTTON_SPECIFIC = "l0_specific_user";
export const ADMIN_ACTION_ADD_USER = "admin_action_add_user";
export const ADMIN_ACTION_DELETE_USER = "admin_action_delete_user";
export const ADMIN_ACTION_LIST_USERS = "admin_action_list_users";

const L0_HISTORY_BODY = "בחר סוג דוח היסטוריית שיחות:\n1. סיכום יומי\n2. משתמש ספציפי";
const L0_HISTORY_BUTTONS: InteractiveButton[] = [
  { id: L0_BUTTON_DAILY, title: "סיכום יומי" },
  { id: L0_BUTTON_SPECIFIC, title: "משתמש ספציפי" },
];

export type InteractiveMenu = { menu: "l0_history" } | { menu: "user_admin"; level: PermissionLevel };

export function interactiveMenuBody(menu: InteractiveMenu): string {
  return JSON.stringify(menu);
}

export function parseInteractiveMenu(body: string): InteractiveMenu {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("interactive_menu_invalid");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("interactive_menu_invalid");
  const menu = (parsed as { menu?: unknown }).menu;
  if (menu === "l0_history") return { menu: "l0_history" };
  if (menu === "user_admin") {
    const level = (parsed as { level?: unknown }).level;
    if (!isAccessLevel(level)) {
      throw new Error("interactive_menu_invalid");
    }
    return { menu: "user_admin", level };
  }
  throw new Error("interactive_menu_invalid");
}

function userAdminMenu(level: PermissionLevel): { bodyText: string; buttons: InteractiveButton[] } {
  const buttons: InteractiveButton[] = [
    { id: ADMIN_ACTION_ADD_USER, title: "הוסף משתמש" },
    { id: ADMIN_ACTION_DELETE_USER, title: "מחק משתמש" },
  ];
  const lines = ["בחר את הפעולה שברצונך לבצע:", "1. הוסף משתמש", "2. מחק משתמש"];
  if (isAdminRole(level)) {
    buttons.push({ id: ADMIN_ACTION_LIST_USERS, title: "טבלת משתמשים" });
    lines.push("3. טבלת משתמשים");
  }
  return { bodyText: lines.join("\n"), buttons };
}

/** Sends the menu the JSON names. Invalid JSON throws and is never sent as text. */
export async function sendInteractiveMenu(
  to: string,
  body: string,
  signal?: AbortSignal | null
): Promise<void> {
  const menu = parseInteractiveMenu(body);
  if (menu.menu === "l0_history") {
    await sendWhatsAppInteractiveButtons({
      to,
      bodyText: L0_HISTORY_BODY,
      buttons: L0_HISTORY_BUTTONS,
      signal,
    });
    return;
  }
  const spec = userAdminMenu(menu.level);
  await sendWhatsAppInteractiveButtons({
    to,
    bodyText: spec.bodyText,
    buttons: spec.buttons,
    signal,
  });
}

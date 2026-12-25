import type { Services } from "../protocol/registry.js";
import type { Notify } from "./stripe-payments.js";

/** 给所有管理员发提醒邮件（自动退回、补退等）；某个地址发不出去不影响其他地址和业务处理 */
export function adminNotifier(services: Services): Notify {
  return async (subject, text) => {
    for (const to of Object.keys(services.auth.admins)) {
      await services.mailer.send({ to, subject, text }).catch((e: Error) => console.error(JSON.stringify({ notify: "admin", to, error: e.message })));
    }
  };
}

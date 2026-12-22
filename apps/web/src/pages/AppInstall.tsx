import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useI18n } from "../i18n";
import { detectPlatform, useInstallPrompt, type Platform } from "../install";
import type { MessageKey } from "../messages";

/** 手机上打开的地址（iOS 描述文件里写的也是它），构建时由部署脚本传入 */
const MOBILE_URL = import.meta.env.VITE_MOBILE_URL ?? "https://m.maollar.com";

const STEPS: Record<Exclude<Platform, "installed">, MessageKey[]> = {
  "ios-safari": ["app.ios.1", "app.ios.2", "app.ios.3"],
  "ios-other": ["app.iosOther.1", "app.iosOther.2"],
  android: ["app.android.1", "app.android.2"],
  desktop: ["app.desktop.1", "app.desktop.2"],
};

/**
 * 安装页（原 download.maollar.com 的替代）：iOS 下载描述文件（主屏幕图标，全屏打开商城），
 * 安卓和电脑用浏览器自己的"安装应用"。装的都是同一个网站，打开就是最新版本，不需要应用商店。
 */
export function AppInstall() {
  const { t } = useI18n();
  const [platform] = useState<Platform>(detectPlatform);
  const install = useInstallPrompt();
  const [started, setStarted] = useState(false);
  const mobileHost = new URL(MOBILE_URL).host;

  let action: ReactNode = null;
  if (platform === "ios-safari") {
    action = (
      <a className="button" href="/maollar.mobileconfig" onClick={() => setStarted(true)}>
        {t("app.install")}
      </a>
    );
  } else if (install) {
    action = (
      <button type="button" onClick={() => void install()}>
        {t("app.install")}
      </button>
    );
  }

  return (
    <div className="app-install">
      <div className="app-head">
        <img className="app-icon" src="/logo-180.png" alt="" width="96" height="96" />
        <div>
          <h1>MaoMall 猫楽商城</h1>
          <p className="app-tagline">{t("app.tagline")}</p>
          {platform === "installed" ? <p className="banner ok">{t("app.installed")}</p> : action}
        </div>
      </div>

      {platform !== "installed" && (
        <section className={started ? "app-steps highlight" : "app-steps"} aria-live="polite">
          <h2>{t(platform === "ios-safari" ? "app.ios.title" : platform === "android" ? "app.android.title" : platform === "desktop" ? "app.desktop.title" : "app.iosOther.title")}</h2>
          <ol>
            {STEPS[platform].map((k) => (
              <li key={k}>{t(k).replace("{host}", mobileHost)}</li>
            ))}
          </ol>
          {platform === "ios-safari" && <p className="muted">{t("app.ios.alt")}</p>}
        </section>
      )}

      <section className="app-facts">
        <h2>{t("app.about.title")}</h2>
        <ul>
          <li>{t("app.about.same")}</li>
          <li>{t("app.about.update")}</li>
          <li>{t("app.about.remove")}</li>
        </ul>
        <p>
          <Link to="/">{t("app.browse")}</Link>
        </p>
      </section>
    </div>
  );
}

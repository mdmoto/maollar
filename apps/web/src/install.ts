/**
 * 安装到主屏幕：浏览器在允许安装时会发出 beforeinstallprompt（安卓和电脑上的 Chrome、Edge、三星浏览器；Safari 没有）。
 * 这个事件每次打开页面只来一次，而且可能在页面组件挂载之前就来了，所以在模块加载时就接住，存起来给各处的"安装"按钮用。
 */
import { useEffect, useState } from "react";

type InstallPrompt = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> };

let pending: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((f) => f());

if (typeof window !== "undefined") {
  // 不拦截浏览器自己的安装提示，只把事件留下来
  window.addEventListener("beforeinstallprompt", (e) => {
    pending = e as InstallPrompt;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    pending = null;
    notify();
  });
}

/** 浏览器允许安装时返回一个函数，调用后弹出系统的安装确认；否则返回 null */
export function useInstallPrompt(): (() => Promise<void>) | null {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    listeners.add(f);
    return () => {
      listeners.delete(f);
    };
  }, []);
  if (!pending) return null;
  const ev = pending;
  return async () => {
    await ev.prompt();
    await ev.userChoice.catch(() => null);
    pending = null;
    notify();
  };
}

export type Platform = "installed" | "ios-safari" | "ios-other" | "android" | "desktop";

export function detectPlatform(): Platform {
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone || window.matchMedia?.("(display-mode: standalone)").matches) return "installed";
  const ua = nav.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1);
  // 描述文件只能在 Safari 里下载安装；iOS 上的 Chrome、Firefox、Edge 和各种 App 内置浏览器都不行
  if (ios) return /CriOS|FxiOS|EdgiOS|OPiOS|MicroMessenger|FBAN|FBAV|Instagram|Line\//.test(ua) ? "ios-other" : "ios-safari";
  if (/Android/.test(ua)) return "android";
  return "desktop";
}

interface ImportMetaEnv {
  /** 商城地址（买家端） */
  readonly VITE_SHOP_URL?: string;
  /** 公开账本（透明站）地址 */
  readonly VITE_LEDGER_URL?: string;
  /** 应用下载页地址 */
  readonly VITE_DOWNLOAD_URL?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}

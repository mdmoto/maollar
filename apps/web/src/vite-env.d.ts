interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
  readonly VITE_GOOGLE_CLIENT_ID?: string;
  readonly VITE_APPLE_CLIENT_ID?: string;
  /** 手机端地址，iOS 描述文件和安装页用（部署脚本传入） */
  readonly VITE_MOBILE_URL?: string;
}

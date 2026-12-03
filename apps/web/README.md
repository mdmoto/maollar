# 买家端

React + React Router，单页应用（服务端渲染见 docs/07 B39）。一套响应式代码覆盖电脑和手机，后续用 Capacitor 打包 App。

- 语言：英语、泰语、阿拉伯语（从右往左）；字体 IBM Plex Sans / Thai / Arabic（OFL-1.1，随应用打包）
- 页面：首页与搜索、商品详情（零利润价格拆分、发往各国的大致运费、带来源标记的参数、工厂盖章记录、给 AI 助手的商品编号和接口地址）、购物车、登录（邮箱验证码、Google、Apple）、填地址下单付款、订单（付款、取消、确认收货）
- 环境变量：`VITE_API_BASE`、`VITE_GOOGLE_CLIENT_ID`、`VITE_APPLE_CLIENT_ID`（后两个没配置时不显示对应按钮）

本地开发：

```sh
pnpm --filter @maollar/api dev:local   # 接口 + 示例商品 + 模拟付款页，http://localhost:8787
pnpm --filter @maollar/web dev         # http://localhost:5174
```

还没做：AI 授权管理（范围、预算、有效期）、Maocoin 账户、售后申请（见 docs/07）。

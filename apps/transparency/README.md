# 公开账本（透明度站）

公开、只读、不需要登录（docs/06 §13.6）。兑换在商城账户里完成，这里不做任何操作。

显示：平台利润（恒为 0）、基金拨备、经营预算、档位与 MAO 发行、Maocoin 奖励与兑换、兑换开关和上限、MAO 的 mint 和钱包地址、最近一次链上对账、最近的兑换（不含买家身份）、二级市场价格（开关 PRICE_ENABLED）、核对用的公开接口。

数据全部来自公开接口：`transparency.summary`、`exchange.public`、`rules.get`、`log.*`。

    pnpm --filter @maollar/transparency dev     # http://localhost:5176，接口默认 http://localhost:8787
    VITE_API_BASE=https://api.maollar.com pnpm --filter @maollar/transparency build

语言：英语、中文（泰语、阿拉伯语见 docs/07 B51）。

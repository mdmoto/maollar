import { query } from "../api";
import { useLoad, when } from "../util";

type Item = { phrase: string; lang: string; count: number; firstAt: string; lastAt: string };
const LANG: Record<string, string> = { en: "英语", th: "泰语", ar: "阿拉伯语", zh: "中文" };

/** 买家搜了但一件都没找到的词：补同义词（packages/domain/src/catalog.ts）或者找商家上这类货 */
export function SearchMisses() {
  const { data, error } = useLoad(() => query<{ items: Item[] }>("admin.searchMisses", { limit: 200 }), []);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>搜索无结果</h1>
          <p className="muted">买家搜了但一件都没找到的词，按次数排序。只记词和页面语言，不记是谁搜的。常见的可以加进同义词表，或者请商家上这类商品。</p>
        </div>
      </div>
      {error && <p className="error">{error}</p>}
      {data && !data.items.length && <p className="muted">还没有记录。</p>}
      {data && data.items.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>搜索词</th>
              <th>页面语言</th>
              <th className="num">次数</th>
              <th>第一次</th>
              <th>最近一次</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((x) => (
              <tr key={x.phrase}>
                <td>{x.phrase}</td>
                <td>{LANG[x.lang] ?? x.lang}</td>
                <td className="num">{x.count}</td>
                <td>{when(x.firstAt)}</td>
                <td>{when(x.lastAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

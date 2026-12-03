import { ApiError, command, query, upload } from "./api";

export type Step = { text: string; state: "todo" | "now" | "done" };

/** 把素材交给商品并让整理助手整理；没授权时先授权再整理 */
export async function sendMaterials(productId: string, files: File[], text: string, onStep: (i: number) => void) {
  onStep(0);
  for (const file of files) {
    const f = await upload(file);
    if (f.mime.startsWith("image/") || f.mime.startsWith("video/")) {
      await command("product.addMedia", { productId, role: f.mime.startsWith("image/") ? "image" : "video", sha256: f.sha256 });
    } else {
      await command("product.addSource", { productId, kind: "file", sha256: f.sha256 });
    }
  }
  if (text.trim()) await command("product.addSource", { productId, kind: "text", text: text.trim() });
  onStep(1);
  try {
    await command("intake.run", { productId });
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "MANDATE_REQUIRED") throw e;
    const a = await query<{ agentName: string; agentKey: string }>("intake.agent");
    await command("mandate.issue", { agentName: a.agentName, agentKey: a.agentKey, scopes: ["catalog.write"], expiresInDays: 365 });
    await command("intake.run", { productId });
  }
  onStep(2);
}

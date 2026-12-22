import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { imageSize } from "../src/files/image-size.js";

const asset = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`../scripts/dev-assets/${name}`, import.meta.url))));
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

describe("image size from the file header", () => {
  it("reads JPEG, PNG, WebP and GIF", () => {
    expect(imageSize(asset("apron.jpg"))).toEqual({ width: 800, height: 1150 });
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 44, 0, 0, 0, 200]);
    expect(imageSize(png)).toEqual({ width: 300, height: 200 });
    expect(imageSize(b64(WEBP))).toEqual({ width: 37, height: 21 });
    expect(imageSize(b64(GIF))).toEqual({ width: 37, height: 21 });
  });

  it("returns null for anything else", () => {
    expect(imageSize(new TextEncoder().encode("%PDF-1.7"))).toBeNull();
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull();
  });
});

const WEBP = "UklGRkwAAABXRUJQVlA4IEAAAABQAwCdASolABUAPm02l0ikIyIhJWgAgA2JZwB2AABYzxq0AAD+8iJf/+xZyw==";
const GIF = "R0lGODdhJQAVAIEAAMgKCg==";

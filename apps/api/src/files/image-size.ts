/**
 * 从文件头读图片宽高（只看文件开头，不解码像素）：JPEG、PNG、WebP、GIF。读不出返回 null。
 * JPEG 带 EXIF 方向 5–8（旋转 90°）时交换宽高，和浏览器显示的一致。
 */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  const u16 = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const u16le = (i: number) => b[i]! | (b[i + 1]! << 8);
  const u24le = (i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
  const u32 = (i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);

  if (b.length >= 24 && b[0] === 0x89 && ascii(1, 3) === "PNG") return ok(u32(16), u32(20));
  if (b.length >= 10 && ascii(0, 3) === "GIF") return ok(u16le(6), u16le(8));
  if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4);
    if (kind === "VP8 ") return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
    if (kind === "VP8L") {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (kind === "VP8X") return ok(u24le(24) + 1, u24le(27) + 1);
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    let rotated = false;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1]!;
      if (marker === 0xff) {
        i++;
        continue;
      }
      const len = u16(i + 2);
      // APP1 / EXIF：只找方向标签（0x0112）
      if (marker === 0xe1 && ascii(i + 4, 4) === "Exif") rotated = exifRotated(b.subarray(i + 10, i + 2 + len));
      // SOF0–SOF15（不含 DHT C4、JPG C8、DAC CC）
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const h = u16(i + 5);
        const w = u16(i + 7);
        return rotated ? ok(h, w) : ok(w, h);
      }
      i += 2 + len;
    }
  }
  return null;
}

function exifRotated(t: Uint8Array): boolean {
  if (t.length < 8) return false;
  const le = t[0] === 0x49;
  const r16 = (i: number) => (le ? t[i]! | (t[i + 1]! << 8) : (t[i]! << 8) | t[i + 1]!);
  const r32 = (i: number) => (le ? (t[i]! | (t[i + 1]! << 8) | (t[i + 2]! << 16) | (t[i + 3]! << 24)) >>> 0 : ((t[i]! << 24) | (t[i + 1]! << 16) | (t[i + 2]! << 8) | t[i + 3]!) >>> 0);
  const ifd = r32(4);
  if (ifd + 2 > t.length) return false;
  const n = r16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 10 > t.length) break;
    if (r16(e) === 0x0112) return r16(e + 8) >= 5 && r16(e + 8) <= 8;
  }
  return false;
}

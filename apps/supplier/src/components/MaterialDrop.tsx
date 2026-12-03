import { useEffect, useRef, useState } from "react";
import { acceptAttr, kindOf } from "../api";

/** 投放素材：照片、视频、PDF、表格都可以，手机上可直接拍照 */
export function MaterialDrop({ files, onChange, disabled }: { files: File[]; onChange(f: File[]): void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [urls, setUrls] = useState<string[]>([]);

  useEffect(() => {
    const u = files.map((f) => (f.type.startsWith("image/") ? URL.createObjectURL(f) : ""));
    setUrls(u);
    return () => u.forEach((x) => x && URL.revokeObjectURL(x));
  }, [files]);

  const add = (list: FileList | null) => {
    if (!list) return;
    onChange([...files, ...[...list].filter((f) => kindOf(f.type))]);
  };

  return (
    <div>
      <div
        className="drop"
        data-over={over}
        role="button"
        tabIndex={0}
        aria-disabled={disabled}
        onClick={() => !disabled && input.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !disabled && input.current?.click()}
        onDragOver={(e) => (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          if (!disabled) add(e.dataTransfer.files);
        }}
      >
        <strong>拍照或选文件</strong>
        <span className="muted small">商品照片、视频、检测报告、报价表都可以，一次选多个</span>
        <input ref={input} type="file" multiple accept={acceptAttr} hidden onChange={(e) => (add(e.target.files), (e.target.value = ""))} />
      </div>
      {files.length > 0 && (
        <div className="thumbs">
          {files.map((f, i) => (
            <figure key={`${f.name}-${i}`}>
              {urls[i] ? <img src={urls[i]} alt={f.name} /> : <span>{kindOf(f.type)}</span>}
              {!disabled && (
                <button type="button" aria-label={`移除 ${f.name}`} onClick={() => onChange(files.filter((_, j) => j !== i))}>
                  ✕
                </button>
              )}
            </figure>
          ))}
        </div>
      )}
    </div>
  );
}

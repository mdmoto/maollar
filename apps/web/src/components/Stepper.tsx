import { useEffect, useState } from "react";

/** 数量：减、输入、加；不低于起订量 */
export function Stepper({ id, value, min = 1, onChange }: { id?: string; value: number; min?: number; onChange(n: number): void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => {
    setText(String(value));
  }, [value]);
  const commit = (n: number) => onChange(Math.max(min, Math.min(100000, Number.isFinite(n) ? Math.round(n) : min)));
  return (
    <div className="stepper">
      <button type="button" aria-label="−" onClick={() => commit(value - 1)} disabled={value <= min}>
        −
      </button>
      <input
        id={id}
        inputMode="numeric"
        value={text}
        onChange={(e) => setText(e.target.value.replace(/[^\d]/g, ""))}
        onBlur={() => commit(Number(text))}
        onKeyDown={(e) => e.key === "Enter" && commit(Number(text))}
      />
      <button type="button" aria-label="+" onClick={() => commit(value + 1)}>
        +
      </button>
    </div>
  );
}

/** 公章：公司名称沿圆弧排列，中间一颗五角星，下方横排"商品确认章" */
export function Seal({ name, label = "确认属实", stamping = false }: { name: string; label?: string; stamping?: boolean }) {
  const text = name.length > 16 ? name.slice(0, 16) : name;
  return (
    <svg className={`seal${stamping ? " stamping" : ""}`} viewBox="0 0 200 200" role="img" aria-label={`${name} ${label}`}>
      <defs>
        <path id="seal-arc" d="M 38 112 A 64 64 0 1 1 162 112" />
      </defs>
      <circle cx="100" cy="100" r="92" fill="none" stroke="currentColor" strokeWidth="7" />
      <text fontSize={text.length > 12 ? 17 : 20} letterSpacing="2">
        <textPath href="#seal-arc" startOffset="50%" textAnchor="middle">
          {text}
        </textPath>
      </text>
      <path d="M100 74l7.6 15.4 17 2.5-12.3 12 2.9 16.9L100 112.8l-15.2 8 2.9-16.9-12.3-12 17-2.5z" fill="currentColor" />
      <text x="100" y="152" fontSize="16" textAnchor="middle" letterSpacing="3">
        {label}
      </text>
    </svg>
  );
}

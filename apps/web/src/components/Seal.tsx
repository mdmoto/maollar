/** 工厂盖章确认的小标记：和商家端盖下的章同一个样子 */
export function SealIcon({ size = 40 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" aria-hidden="true">
      <circle cx="20" cy="20" r="17.5" fill="none" stroke="currentColor" strokeWidth="2.2" />
      <circle cx="20" cy="20" r="14.2" fill="none" stroke="currentColor" strokeWidth="0.8" />
      <path d="M20 11.5l2.3 5.2 5.6.5-4.3 3.7 1.3 5.5L20 23.5l-4.9 2.9 1.3-5.5-4.3-3.7 5.6-.5z" fill="currentColor" />
    </svg>
  );
}

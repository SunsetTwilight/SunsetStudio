import { useLayoutEffect, useRef, useState } from 'react';

// 右クリックのメニュー。パネルの外にはみ出すなら、内側へずらす (下にはみ出せば上へ、右にはみ出せば左へ)
export function FloatingMenu({ x, y, className, children }: { x: number; y: number; className: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const el = ref.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return setPos({ left: x, top: y });
    const maxLeft = parent.clientWidth - el.offsetWidth - 4;
    const maxTop = parent.clientHeight - el.offsetHeight - 4;
    setPos({ left: Math.max(4, Math.min(x, maxLeft)), top: Math.max(4, Math.min(y, maxTop)) });
  }, [x, y]);
  return (
    <div ref={ref} className={className} style={pos} onClick={(e) => e.stopPropagation()}>
      {children}
    </div>
  );
}

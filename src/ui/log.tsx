import { cn } from "cn";
import { useEffect, useRef } from "react";
import { collapseCarriageReturns, parseAnsi, type AnsiSpan } from "./ansi";

const COLORED_SPANS = 1000;

/** New output re-renders the whole log, so older text becomes one plain node; it stays readable and selectable. */
function tailColored(spans: AnsiSpan[]): AnsiSpan[] {
  if (spans.length <= COLORED_SPANS) return spans;
  const older = spans.slice(0, -COLORED_SPANS);
  return [{ text: older.map((span) => span.text).join("") }, ...spans.slice(-COLORED_SPANS)];
}

/** Terminal output with ANSI colors; sticks to the bottom while new output arrives unless the user scrolled up. */
export function Log({
  text,
  className,
  empty = "No output yet.",
}: {
  text: string;
  className?: string;
  empty?: string;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);

  useEffect(() => {
    const el = ref.current;
    if (!el || !pinned.current || text.length === 0) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, [text]);

  const spans = tailColored(parseAnsi(collapseCarriageReturns(text)));
  return (
    <pre
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        // Only scrolling up unpins: fast output can outgrow our own scroll before its event arrives.
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 24) pinned.current = true;
        else if (el.scrollTop < lastTop.current) pinned.current = false;
        lastTop.current = el.scrollTop;
      }}
      className={cn(
        "overflow-auto rounded-md border border-line bg-log p-3 font-mono text-sm leading-[18px] whitespace-pre-wrap text-fg",
        className,
      )}
      data-selectable
    >
      {text ? (
        spans.map((span, i) =>
          span.className ? (
            <span key={i} className={span.className}>
              {span.text}
            </span>
          ) : (
            span.text
          ),
        )
      ) : (
        <span className="text-faint">{empty}</span>
      )}
    </pre>
  );
}

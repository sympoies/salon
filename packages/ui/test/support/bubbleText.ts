/** A message bubble's text without the action row under its reply. */
export function bubbleText(bubble: Element | null | undefined): string | undefined {
  if (!bubble) return undefined;
  const copy = bubble.cloneNode(true) as Element;
  copy.querySelectorAll(".message-actions").forEach(row => row.remove());
  return copy.textContent ?? "";
}

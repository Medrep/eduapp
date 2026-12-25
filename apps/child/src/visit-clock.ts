// Only monotonic observations within a continuous visible interval contribute.
export function visitClock(now: number, visible: boolean) {
  let total = 0;
  let previous = now;
  let running = visible;
  return (time: number, nextVisible: boolean) => {
    const elapsed = time - previous;
    if (running && elapsed > 0 && elapsed <= 45_000) total += elapsed;
    previous = time;
    running = nextVisible;
    return Math.min(Math.floor(total), 86_400_000);
  };
}

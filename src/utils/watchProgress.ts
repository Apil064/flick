export function isFinished(progressSeconds: number, durationSeconds: number): boolean {
  const progress = Number(progressSeconds) || 0;
  const duration = Number(durationSeconds) || 0;
  if (duration <= 0) return false;
  return (
    progress >= duration * 0.92 ||
    (duration >= 1200 && duration - progress <= 300)
  );
}

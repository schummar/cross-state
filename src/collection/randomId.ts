export function randomId(): string {
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
}

/**
 * YYYY-MM-DD as this device's calendar shows it.
 *
 * Use this, never `toISOString().split('T')[0]`, to turn a picked or computed
 * date into text: toISOString() is UTC, so from early evening in the US it
 * gives tomorrow's date.
 */
export function toDateString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

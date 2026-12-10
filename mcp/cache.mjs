import os from 'node:os';
import path from 'node:path';

export const CACHE_DIR = process.env.RAIL_PLANNER_CACHE
  ?? path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'rail-planner-mcp');

// Runs `task` over `items` with at most `width` running at once, keeping the input order.
export async function mapLimited(items, width, task) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({length: Math.min(width, items.length)}, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  }));
  return results;
}
